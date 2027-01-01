import { Switch } from "@/components/ui/switch";
import { authFetch } from "@/lib/client";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

interface GoogleSignIn {
  configured: boolean;
  enabled: boolean;
}

export function GoogleSignInSettings() {
  const { t } = useTranslation("auth");
  const [state, setState] = useState<GoogleSignIn | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const request = async (options?: RequestInit) => {
    setPending(true);
    setError("");
    try {
      const response = await authFetch("/api/authz/google-sign-in", options);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setState(((await response.json()) as { data: GoogleSignIn }).data);
    } catch {
      setError(t("errors.operationFailed"));
    } finally {
      setPending(false);
    }
  };

  useEffect(() => {
    void request();
  }, []);

  return (
    <div className="settings-organization settings-google-sign-in">
      <div>
        <h3 id="google-sign-in-title">{t("settings.googleSignIn")}</h3>
        <p id="google-sign-in-description">
          {state && !state.configured
            ? t("settings.googleSignInNotConfigured")
            : t("settings.googleSignInDescription")}
        </p>
        {error && (
          <p role="alert" className="settings-google-sign-in-error">
            {error}
          </p>
        )}
      </div>
      <Switch
        aria-labelledby="google-sign-in-title"
        aria-describedby="google-sign-in-description"
        checked={Boolean(state?.configured && state.enabled)}
        disabled={pending || !state?.configured}
        onCheckedChange={(enabled) =>
          void request({
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled }),
          })
        }
      />
    </div>
  );
}
