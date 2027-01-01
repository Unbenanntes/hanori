import { authClient } from "@/lib/auth-client";
import type { TFunction } from "i18next";
import { useEffect, useState } from "react";

/** False until the server confirms that the owner turned Google sign-in on. */
export function useGoogleSignIn(): boolean {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    void fetch("/api/authz/sign-in-methods")
      .then(async (response) => {
        if (!response.ok) return;
        const body = (await response.json()) as { data?: { google?: boolean } };
        setAvailable(body.data?.google === true);
      })
      .catch(() => undefined);
  }, []);
  return available;
}

/** Redirects to Google, or returns a message when the redirect could not start. */
export async function startGoogleSignIn(
  t: TFunction<"auth">,
  callbackURL: string,
): Promise<string | null> {
  try {
    const { error } = await authClient.signIn.social({ provider: "google", callbackURL });
    if (!error) return null;
    if (error.code === "PROVIDER_NOT_FOUND" || error.code === "GOOGLE_SIGN_IN_DISABLED") {
      return t("errors.googleUnavailable");
    }
    return error.status === 429 ? t("twoFactor.errors.tooFast") : t("errors.loginFailed");
  } catch {
    return t("errors.loginFailed");
  }
}
