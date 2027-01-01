import { TwoFactorChallenge } from "@/components/two-factor-challenge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/auth-client";
import { startGoogleSignIn, useGoogleSignIn } from "@/lib/google-sign-in";
import { isTwoFactorRedirect } from "@/lib/two-factor";
import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useSearchParams } from "react-router";

async function acceptInvitation(
  invitationId: string,
  fallbackMessage: string,
): Promise<string | null> {
  const response = await fetch("/api/auth/organization/accept-invitation", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invitationId }),
  });
  if (response.ok) return null;
  try {
    const body = (await response.json()) as { message?: string; error?: string };
    return body.message || body.error || fallbackMessage;
  } catch {
    return fallbackMessage;
  }
}

export function AcceptInvitationPage() {
  const { t } = useTranslation("auth");
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const invitationId = params.get("id") || "";
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [needsTwoFactor, setNeedsTwoFactor] = useState(false);
  const googleSignIn = useGoogleSignIn();

  useEffect(() => {
    if (!invitationId) return;
    void (async () => {
      const result = await authClient.getSession();
      if (!("data" in result) || !result.data?.user) return;
      setLoading(true);
      const message = await acceptInvitation(invitationId, t("errors.invitationAcceptFailed"));
      if (message) setError(message);
      else navigate("/", { replace: true });
      setLoading(false);
    })();
  }, [invitationId, navigate]);

  const signUp = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    setLoading(true);
    const result = await authClient.signUp.email({ name, email, password });
    if ("error" in result && result.error) {
      setError(result.error.message || t("errors.signUpFailed"));
      setLoading(false);
      return;
    }
    const message = await acceptInvitation(invitationId, t("errors.invitationAcceptFailed"));
    if (message) setError(message);
    else navigate("/", { replace: true });
    setLoading(false);
  };

  const signIn = async () => {
    setError("");
    setLoading(true);
    const result = await authClient.signIn.email({ email, password });
    if ("error" in result && result.error) {
      setError(result.error.message || t("errors.loginFailed"));
      setLoading(false);
      return;
    }
    if (isTwoFactorRedirect(result.data)) {
      setNeedsTwoFactor(true);
      setLoading(false);
      return;
    }
    await joinWorkspace();
    setLoading(false);
  };

  const joinWorkspace = async () => {
    const message = await acceptInvitation(invitationId, t("errors.invitationAcceptFailed"));
    if (!message) return navigate("/", { replace: true });
    setNeedsTwoFactor(false);
    setError(message);
  };

  if (!invitationId)
    return (
      <div className="flex min-h-screen items-center justify-center p-5">
        <p className="text-destructive max-w-md text-center text-sm">{t("invitation.missingId")}</p>
      </div>
    );

  if (needsTwoFactor)
    return (
      <div className="flex min-h-screen items-center justify-center p-5">
        <Card className="w-full max-w-[440px]">
          <CardHeader>
            <CardTitle>{t("twoFactor.title")}</CardTitle>
            <CardDescription>{t("twoFactor.challengeDescription")}</CardDescription>
          </CardHeader>
          <CardContent>
            <TwoFactorChallenge
              onVerified={joinWorkspace}
              onCancel={() => setNeedsTwoFactor(false)}
            />
          </CardContent>
        </Card>
      </div>
    );

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden p-5">
      <Card className="relative w-full max-w-[440px]">
        <CardHeader>
          <CardTitle>{t("invitation.title")}</CardTitle>
          <CardDescription>{t("invitation.description")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {error && (
            <div className="bg-danger-soft text-destructive rounded-lg px-3 py-2 text-sm">
              {error}
            </div>
          )}
          <form id="invitation-form" method="post" onSubmit={signUp} className="grid gap-3">
            <Input
              id="name"
              name="name"
              autoComplete="name"
              placeholder={t("invitation.namePlaceholder")}
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
            <Input
              id="email"
              name="email"
              type="email"
              placeholder={t("invitation.emailPlaceholder")}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="username"
              required
            />
            <Input
              id="password"
              name="password"
              type="password"
              placeholder={t("invitation.passwordPlaceholder")}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              minLength={8}
              autoComplete="new-password"
              required
            />
            <Button type="submit" disabled={loading}>
              {t("invitation.signUpAndJoin")}
            </Button>
          </form>
          <Button
            type="button"
            variant="outline"
            className="w-full"
            onClick={() => void signIn()}
            disabled={loading || !email || !password}
          >
            {t("invitation.signInAndJoin")}
          </Button>
          {googleSignIn && (
            <Button
              type="button"
              variant="outline"
              className="w-full"
              onClick={async () => {
                setError("");
                const message = await startGoogleSignIn(t, window.location.href);
                if (message) setError(message);
              }}
              disabled={loading}
            >
              {t("invitation.googleSignInAndJoin")}
            </Button>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
