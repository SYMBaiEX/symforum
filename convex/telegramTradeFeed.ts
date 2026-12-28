import { installationBinding, installationMatches } from "./installation";
import { MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import { env, internalMutation, internalQuery } from "./_generated/server";
import schema from "./schema";
import { feedBuy } from "./telegramTradeSchema";
import { SYMF_FEED_TOPIC, SYMF_MINT, renderFeedBuys } from "../lib/telegram-trade-feed";
import {
  telegramBotRegistry,
  TELEGRAM_COMMUNITY_ID,
} from "../lib/telegram-agent-policy";

const limiter = new RateLimiter(components.rateLimiter, {
  symfPoll: { kind: "token bucket", rate: 1, period: MINUTE, capacity: 1 },
});
export function tradeFeedEnabled() {
  return (
    Boolean(TELEGRAM_COMMUNITY_ID) && Boolean(SYMF_MINT) && SYMF_FEED_TOPIC > 0 &&
    env.TELEGRAM_TRADE_FEED_ENABLED === "true" &&
    env.TELEGRAM_TRADE_FEED_TOPIC_ID === String(SYMF_FEED_TOPIC) &&
    env.TELEGRAM_AGENTS_ENABLED === "true" &&
    telegramBotRegistry(env.TELEGRAM_AGENT_BOTS).has("suki")
  );
}

export const begin = internalMutation({
  args: {},
  returns: v.union(v.object({
    since: v.number(),
    pools: v.optional(v.array(v.string())),
  }), v.null()),
  handler: async (ctx) => {
    const current = await ctx.db
      .query("telegramTradeState")
      .withIndex("by_key", (q) => q.eq("key", "symf"))
      .unique();
    if (current && !installationMatches(current)) return null;
    if (current?.retryAfterAt && current.retryAfterAt > Date.now()) return null;
    if (
      !tradeFeedEnabled() ||
      !(await limiter.limit(ctx, "symfPoll", { key: TELEGRAM_COMMUNITY_ID })).ok
    )
      return null;
    let state = current;
    if (!state) {
      const id = await ctx.db.insert("telegramTradeState", {
      installationBinding,
        key: "symf",
        startedAt: Date.now() - 5 * MINUTE,
        coverageWarning: false,
      });
      state = (await ctx.db.get("telegramTradeState", id))!;
    }
    const cached = state.discovery;
    return {
      since: state.startedAt,
      pools: cached && Date.now() - cached.checkedAt < 3 * MINUTE
        ? cached.pools : undefined,
    };
  },
});
export const record = internalMutation({
  args: {
    pool: v.string(),
    ids: v.array(v.string()),
    buys: v.array(feedBuy),
    oldestAt: v.union(v.number(), v.null()),
    headId: v.union(v.string(), v.null()),
    headAt: v.union(v.number(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (!tradeFeedEnabled()) return null;
    if (args.ids.length > 300 || args.buys.length > 300)
      throw Error("provider_window_exceeded");
    const state = await ctx.db
      .query("telegramTradeState")
      .withIndex("by_key", (q) => q.eq("key", "symf"))
      .unique();
    if (!state || !installationMatches(state)) return null;
    const prior = await ctx.db
      .query("telegramTradePools")
      .withIndex("by_pool", (q) => q.eq("pool", args.pool))
      .unique();
    if (prior && !installationMatches(prior)) return null;
    const gap =
      prior?.gap === true ||
      (!prior &&
        args.oldestAt !== null &&
        args.ids.length === 300 &&
        args.oldestAt > state.startedAt) ||
      !!(
        prior?.headId &&
        prior.headAt &&
        args.oldestAt &&
        args.oldestAt > prior.headAt &&
        !args.ids.includes(prior.headId)
      );
    const pool = {
      pool: args.pool,
      headId: args.headId,
      headAt: args.headAt,
      gap,
      updatedAt: Date.now(),
    };
    if (prior) await ctx.db.patch("telegramTradePools", prior._id, { ...pool, installationBinding });
    else await ctx.db.insert("telegramTradePools", { ...pool, installationBinding });
    if (gap && (!state.coverageWarning || state.reason !== "provider_history_gap"))
      await ctx.db.patch("telegramTradeState", state._id, {
        coverageWarning: true,
        reason: "provider_history_gap",
      });
    for (const buy of args.buys) {
      if (
        buy.pool !== args.pool ||
        buy.occurredAt < state.startedAt ||
        buy.occurredAt > Date.now() + MINUTE
      )
        continue;
      if (
        !(await ctx.db
          .query("telegramTradeEvents")
          .withIndex("by_key", (q) => q.eq("key", buy.key))
          .unique())
      )
        await ctx.db.insert("telegramTradeEvents", {
      installationBinding,
          ...buy,
          status: "queued",
          createdAt: Date.now(),
        });
    }
    return null;
  },
});
export const health = internalMutation({
  args: {
    reason: v.optional(v.string()),
    truncated: v.optional(v.boolean()),
    discoveredPools: v.optional(v.array(v.string())),
    retryAfterAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const state = await ctx.db
      .query("telegramTradeState")
      .withIndex("by_key", (q) => q.eq("key", "symf"))
      .unique();
    if (state && installationMatches(state))
      await ctx.db.patch("telegramTradeState", state._id, {
        // Only reuse a complete, successful discovery. Never extend the TTL
        // during a hit. A sticky historical trade gap is independent of current
        // pool discovery. Keep the warning and still read every pool each tick.
        discovery: args.reason || args.truncated
          ? undefined
          : args.discoveredPools?.length && args.discoveredPools.length <= 6
            ? { pools: args.discoveredPools, checkedAt: Date.now() }
            : state.discovery,
        lastPollAt: Date.now(),
        retryAfterAt: args.retryAfterAt,
        ...(args.truncated
          ? { coverageWarning: true, reason: "pool_discovery_limit" }
          : args.reason
            ? { reason: args.reason }
            : !state.coverageWarning
              ? { reason: undefined }
              : {}),
      });
    return null;
  },
});
export const claim = internalMutation({
  args: {},
  returns: v.union(
    v.null(),
    v.object({ batchId: v.id("telegramTradeBatches"), text: v.string() }),
  ),
  handler: async (ctx) => {
    if (!tradeFeedEnabled()) return null;
    const rows = await ctx.db
      .query("telegramTradeEvents")
      .withIndex("by_status_and_occurredAt", (q) => q.eq("status", "queued"))
      .take(8);
    if (!rows.length || rows.some(row => !installationMatches(row))) return null;
    const state = await ctx.db
      .query("telegramTradeState")
      .withIndex("by_key", (q) => q.eq("key", "symf"))
      .unique();
    const text =
      renderFeedBuys(rows) +
      (state?.coverageWarning
        ? "\n⚠️ Provider coverage gap detected; some earlier trades may be missing."
        : "");
    if (text.length > 3900) throw Error("feed_batch_too_long");
    for (const row of rows)
      await ctx.db.patch("telegramTradeEvents", row._id, { status: "sending" });
    const batchId = await ctx.db.insert("telegramTradeBatches", {
      installationBinding,
      eventIds: rows.map((r) => r._id),
      text,
      status: "sending",
      createdAt: Date.now(),
    });
    await ctx.scheduler.runAfter(
      3 * MINUTE,
      internal.telegramTradeFeed.expire,
      { batchId },
    );
    return { batchId, text };
  },
});
const batchArgs = { batchId: v.id("telegramTradeBatches") };
export const finish = internalMutation({
  args: { ...batchArgs, messageId: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { batchId, messageId }) => {
    const batch = await ctx.db.get("telegramTradeBatches", batchId);
    if (batch?.status !== "sending") return null;
    const status = messageId ? ("sent" as const) : ("held" as const);
    await ctx.db.patch("telegramTradeBatches", batchId, {
      status,
      ...(messageId ? { messageId } : {}),
    });
    for (const eventId of batch.eventIds)
      await ctx.db.patch("telegramTradeEvents", eventId, { status });
    return null;
  },
});
export const expire = internalMutation({
  args: batchArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    const batch = await ctx.db.get("telegramTradeBatches", args.batchId);
    if (
      batch?.status === "sending" &&
      Date.now() - batch.createdAt >= 3 * MINUTE
    )
      await ctx.runMutation(internal.telegramTradeFeed.finish, args);
    return null;
  },
});
export const inspect = internalQuery({
  args: {},
  returns: v.object({
    state: v.union(v.null(), schema.doc("telegramTradeState")),
    pools: v.array(schema.doc("telegramTradePools")),
    batches: v.array(schema.doc("telegramTradeBatches")),
    pending: v.number(),
  }),
  handler: async (ctx) => ({
    state: await ctx.db
      .query("telegramTradeState")
      .withIndex("by_key", (q) => q.eq("key", "symf"))
      .unique(),
    pools: await ctx.db
      .query("telegramTradePools")
      .withIndex("by_pool")
      .take(20),
    batches: await ctx.db
      .query("telegramTradeBatches")
      .withIndex("by_createdAt")
      .order("desc")
      .take(6),
    pending: (
      await ctx.db
        .query("telegramTradeEvents")
        .withIndex("by_status_and_occurredAt", (q) => q.eq("status", "queued"))
        .take(301)
    ).length,
  }),
});

/** Expire confirmed receipts after seven days; uncertain deliveries remain held. */
export const cleanup = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const cutoff = Date.now() - 7 * 24 * 60 * MINUTE;
    const rows = await ctx.db
      .query("telegramTradeEvents")
      .withIndex("by_status_and_occurredAt", (q) =>
        q.eq("status", "sent").lt("occurredAt", cutoff),
      )
      .take(100);
    for (const row of rows) await ctx.db.delete("telegramTradeEvents", row._id);
    const batches = await ctx.db
      .query("telegramTradeBatches")
      .withIndex("by_status_and_createdAt", (q) =>
        q.eq("status", "sent").lt("createdAt", cutoff),
      )
      .take(100);
    for (const batch of batches)
      await ctx.db.delete("telegramTradeBatches", batch._id);
    return null;
  },
});
