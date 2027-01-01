import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/auth-client";
import { twoFactorErrorMessage } from "@/lib/two-factor";
import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router";

/** Second sign-in step, shown after the password of an account with two-factor authentication. */
export function TwoFactorChallenge({
  onVerified,
  onCancel,
}: {
  onVerified: () => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useTranslation("auth");
  const location = useLocation();
  const [useBackupCode, setUseBackupCode] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  // Password managers recognize the field by a stable ID and name.
  const inputId = useBackupCode ? "backup-code" : "one-time-code";

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    setPending(true);
    try {
      const result = useBackupCode
        ? await authClient.twoFactor.verifyBackupCode({ code: code.trim() })
        : await authClient.twoFactor.verifyTotp({ code: code.replace(/\s/g, "") });
      if (result.error) {
        setError(twoFactorErrorMessage(t, result.error));
        setCode("");
        return;
      }
      await onVerified();
    } catch {
      setError(t("errors.loginFailed"));
    } finally {
      setPending(false);
    }
  };

  return (
    <form id="two-factor-form" method="post" onSubmit={submit} className="flex flex-col gap-4">
      {error && (
        <div
          role="alert"
          className="border-danger-border bg-danger-soft text-destructive rounded-lg border px-3 py-2 text-sm"
        >
          {error}
        </div>
      )}
      <div className="space-y-2">
        <label htmlFor={inputId} className="text-sm font-medium">
          {useBackupCode ? t("twoFactor.backupCodeLabel") : t("twoFactor.codeLabel")}
        </label>
        <Input
          id={inputId}
          name={inputId}
          aria-describedby={`${inputId}-hint`}
          key={inputId}
          value={code}
          onChange={(event) => setCode(event.target.value)}
          inputMode={useBackupCode ? "text" : "numeric"}
          autoComplete={useBackupCode ? "off" : "one-time-code"}
          autoCapitalize="none"
          spellCheck={false}
          autoFocus
          required
        />
        <p id={`${inputId}-hint`} className="text-muted-foreground text-xs">
          {useBackupCode ? t("twoFactor.backupCodeHint") : t("twoFactor.codeHint")}
        </p>
      </div>
      <Button type="submit" disabled={pending} aria-busy={pending}>
        {pending ? t("twoFactor.verifying") : t("twoFactor.verify")}
      </Button>
      {/* Password managers submit by clicking the button they find most likely, and "Back to sign-in"
          wins over "Verify". They skip links and reset buttons, which leaves only the submit button. */}
      <div className="flex flex-wrap justify-between gap-2">
        <Button
          type="reset"
          variant="ghost"
          size="sm"
          disabled={pending}
          onClick={() => {
            setUseBackupCode(!useBackupCode);
            setCode("");
            setError("");
          }}
        >
          {useBackupCode ? t("twoFactor.useAuthenticator") : t("twoFactor.useBackupCode")}
        </Button>
        <Link
          to={location}
          replace
          className="hover:bg-accent hover:text-accent-foreground focus-visible:ring-ring inline-flex min-h-11 items-center rounded-lg px-3.5 text-sm font-semibold focus-visible:ring-2 focus-visible:outline-none"
          onClick={onCancel}
        >
          {t("twoFactor.back")}
        </Link>
      </div>
    </form>
  );
}
