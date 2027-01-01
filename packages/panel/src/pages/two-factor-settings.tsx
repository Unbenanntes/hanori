import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/auth-client";
import { twoFactorErrorMessage } from "@/lib/two-factor";
import { Copy, Loader2 } from "lucide-react";
import QRCode from "qrcode";
import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

type Action = "enable" | "disable" | "regenerate";
type Step =
  | { name: "idle" }
  | { name: "password"; action: Action }
  | { name: "setup"; qr: string; secret: string; backupCodes: string[] }
  | { name: "codes"; backupCodes: string[] };

export function TwoFactorSettings({
  enabled,
  onChanged,
}: {
  enabled: boolean;
  onChanged: () => Promise<void>;
}) {
  const { t } = useTranslation("auth");
  const [hasPassword, setHasPassword] = useState(true);
  const [step, setStep] = useState<Step>({ name: "idle" });
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  // Accounts that only sign in with Google have no password step to protect.
  useEffect(() => {
    void authClient
      .listAccounts()
      .then(({ data }) => {
        if (data) setHasPassword(data.some((account) => account.providerId === "credential"));
      })
      .catch(() => undefined);
  }, []);

  const goTo = (next: Step) => {
    setStep(next);
    setPassword("");
    setCode("");
    setCopied(false);
    setError("");
  };

  const run = async (event: FormEvent, task: () => Promise<void>) => {
    event.preventDefault();
    setError("");
    setPending(true);
    try {
      await task();
    } catch {
      setError(t("errors.operationFailed"));
    } finally {
      setPending(false);
    }
  };

  const confirmPassword = async (action: Action) => {
    if (action === "enable") {
      const { data, error: failure } = await authClient.twoFactor.enable({ password });
      if (failure) return setError(twoFactorErrorMessage(t, failure));
      if (data.method !== "totp") return setError(t("errors.operationFailed"));
      const qr = await QRCode.toDataURL(data.totpURI, { width: 200, margin: 2 });
      const secret = new URL(data.totpURI).searchParams.get("secret") ?? "";
      return goTo({ name: "setup", qr, secret, backupCodes: data.backupCodes });
    }
    if (action === "regenerate") {
      const { data, error: failure } = await authClient.twoFactor.generateBackupCodes({ password });
      if (failure) return setError(twoFactorErrorMessage(t, failure));
      return goTo({ name: "codes", backupCodes: data.backupCodes });
    }
    const { error: failure } = await authClient.twoFactor.disable({ password });
    if (failure) return setError(twoFactorErrorMessage(t, failure));
    goTo({ name: "idle" });
    await onChanged();
  };

  const confirmSetup = async (backupCodes: string[]) => {
    const { error: failure } = await authClient.twoFactor.verifyTotp({
      code: code.replace(/\s/g, ""),
    });
    if (failure) return setError(twoFactorErrorMessage(t, failure));
    goTo({ name: "codes", backupCodes });
    await onChanged();
  };

  const copyCodes = async (backupCodes: string[]) => {
    try {
      await navigator.clipboard.writeText(backupCodes.join("\n"));
      setCopied(true);
    } catch {
      // The codes stay on screen and can be selected by hand.
    }
  };

  const spinner = pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />;
  const cancel = (
    <Button type="button" variant="ghost" disabled={pending} onClick={() => goTo({ name: "idle" })}>
      {t("twoFactor.cancel")}
    </Button>
  );

  return (
    <section className="settings-two-factor" aria-labelledby="two-factor-title">
      <div className="settings-list-heading">
        <h3 id="two-factor-title">{t("twoFactor.title")}</h3>
        <Badge variant={enabled ? "success" : "muted"}>
          {enabled ? t("twoFactor.on") : t("twoFactor.off")}
        </Badge>
      </div>
      {error && (
        <p role="alert" className="settings-two-factor-error">
          {error}
        </p>
      )}

      {step.name === "idle" && (
        <>
          <p>
            {hasPassword || enabled ? t("twoFactor.description") : t("twoFactor.passwordRequired")}
          </p>
          <div className="settings-two-factor-actions">
            {enabled ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => goTo({ name: "password", action: "regenerate" })}
                >
                  {t("twoFactor.regenerate")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => goTo({ name: "password", action: "disable" })}
                >
                  {t("twoFactor.disable")}
                </Button>
              </>
            ) : (
              hasPassword && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => goTo({ name: "password", action: "enable" })}
                >
                  {t("twoFactor.enable")}
                </Button>
              )
            )}
          </div>
        </>
      )}

      {step.name === "password" && (
        <form
          id="two-factor-password-form"
          method="post"
          onSubmit={(event) => void run(event, () => confirmPassword(step.action))}
          className="settings-two-factor-form"
        >
          <label className="settings-field">
            <span>{t(`twoFactor.passwordFor.${step.action}`)}</span>
            <Input
              id="two-factor-password"
              name="password"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              autoFocus
              required
            />
          </label>
          <div className="settings-two-factor-actions">
            <Button type="submit" disabled={pending} aria-busy={pending}>
              {spinner}
              {t("twoFactor.continue")}
            </Button>
            {cancel}
          </div>
        </form>
      )}

      {step.name === "setup" && (
        <form
          id="two-factor-setup-form"
          method="post"
          onSubmit={(event) => void run(event, () => confirmSetup(step.backupCodes))}
          className="settings-two-factor-form"
        >
          <p>{t("twoFactor.scan")}</p>
          <div className="settings-two-factor-key">
            <img src={step.qr} alt={t("twoFactor.qrAlt")} width={200} height={200} />
            <div>
              <span>{t("twoFactor.manualKey")}</span>
              <code>{step.secret}</code>
            </div>
          </div>
          <label className="settings-field">
            <span>{t("twoFactor.codeLabel")}</span>
            <Input
              id="one-time-code"
              name="one-time-code"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              required
            />
          </label>
          <div className="settings-two-factor-actions">
            <Button type="submit" disabled={pending} aria-busy={pending}>
              {spinner}
              {t("twoFactor.confirm")}
            </Button>
            {cancel}
          </div>
        </form>
      )}

      {step.name === "codes" && (
        <div className="settings-two-factor-form">
          <p>{t("twoFactor.saveCodes")}</p>
          <ul className="settings-backup-codes" aria-label={t("twoFactor.backupCodes")}>
            {step.backupCodes.map((backupCode) => (
              <li key={backupCode}>
                <code>{backupCode}</code>
              </li>
            ))}
          </ul>
          <div className="settings-two-factor-actions">
            <Button
              type="button"
              variant="outline"
              onClick={() => void copyCodes(step.backupCodes)}
            >
              <Copy size={14} aria-hidden="true" />
              {copied ? t("twoFactor.copied") : t("twoFactor.copyCodes")}
            </Button>
            <Button type="button" onClick={() => goTo({ name: "idle" })}>
              {t("twoFactor.codesSaved")}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
