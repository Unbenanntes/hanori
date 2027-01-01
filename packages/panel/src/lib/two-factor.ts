import type { TFunction } from "i18next";

interface AuthClientError {
  code?: string;
  status?: number;
}

/** Better Auth answers in English only, so its error codes are mapped to our own copy. */
export function twoFactorErrorMessage(t: TFunction<"auth">, error: AuthClientError): string {
  switch (error.code) {
    case "INVALID_CODE":
    case "INVALID_BACKUP_CODE":
      return t("twoFactor.errors.invalidCode");
    case "INVALID_PASSWORD":
      return t("twoFactor.errors.invalidPassword");
    case "ACCOUNT_TEMPORARILY_LOCKED":
      return t("twoFactor.errors.locked");
    case "INVALID_TWO_FACTOR_COOKIE":
    case "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE":
      return t("twoFactor.errors.signInAgain");
    default:
      return error.status === 429 ? t("twoFactor.errors.tooFast") : t("errors.operationFailed");
  }
}

/** The server asks for a second step instead of creating a session. */
export function isTwoFactorRedirect(data: unknown): boolean {
  return typeof data === "object" && data !== null && "twoFactorRedirect" in data;
}
