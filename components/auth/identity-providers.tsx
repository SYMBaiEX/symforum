"use client";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { WalletSignIn } from "./wallet-signin";
import { identityClient } from "@symbaiex/auth/identity-client";

export function IdentityProviders({
  purpose = "login",
  onComplete,
  returnTo = "/",
}: {
  purpose?: "login" | "link";
  onComplete: () => void;
  returnTo?: string;
}) {
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  async function attempt(task: () => Promise<void>) {
    setError("");
    setPending(true);
    try {
      await task();
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : "Verification did not complete.",
      );
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Button
          variant="outline"
          disabled={pending}
          onClick={() =>
            void attempt(async () => {
              const result =
                purpose === "link"
                  ? await identityClient.linkSocial({
                      provider: "google",
                      callbackURL: window.location.href,
                    })
                  : await identityClient.signIn.social({
                      provider: "google",
                      callbackURL: window.location.origin + returnTo,
                    });
              if (result.error)
                throw new Error("Google sign-in could not be started.");
            })
          }
        >
          {purpose === "link" ? "Link Google" : "Continue with Google"}
        </Button>
        <WalletSignIn
          purpose={purpose}
          disabled={pending}
          onBusyChange={setPending}
          onComplete={onComplete}
        />
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        Wallet sign-in requests a message signature, never a transaction or
        spending approval.
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
