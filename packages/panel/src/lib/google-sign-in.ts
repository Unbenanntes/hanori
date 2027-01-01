import { authClient } from "@/lib/auth-client";
import type { TFunction } from "i18next";

/** Redirects to Google, or returns a message when the redirect could not start. */
export async function startGoogleSignIn(
  t: TFunction<"auth">,
  callbackURL: string,
): Promise<string | null> {
  try {
    const { error } = await authClient.signIn.social({ provider: "google", callbackURL });
    if (!error) return null;
    if (error.code === "PROVIDER_NOT_FOUND") return t("errors.googleNotConfigured");
    return error.status === 429 ? t("twoFactor.errors.tooFast") : t("errors.loginFailed");
  } catch {
    return t("errors.loginFailed");
  }
}
