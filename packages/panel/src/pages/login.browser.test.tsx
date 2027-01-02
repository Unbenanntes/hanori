import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { i18n } from "@/i18n";
import "@/style.css";

const authMocks = vi.hoisted(() => ({
  signInEmail: vi.fn(),
  signInSocial: vi.fn(),
  signOut: vi.fn(),
  verifyTotp: vi.fn(),
  verifyBackupCode: vi.fn(),
  authFetch: vi.fn(),
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    signIn: { email: authMocks.signInEmail, social: authMocks.signInSocial },
    signOut: authMocks.signOut,
    twoFactor: {
      verifyTotp: authMocks.verifyTotp,
      verifyBackupCode: authMocks.verifyBackupCode,
    },
  },
}));

vi.mock("@/lib/client", () => ({ authFetch: authMocks.authFetch }));

import { LoginPage } from "./login";

beforeEach(async () => {
  await i18n.changeLanguage("en");
  authMocks.signInEmail.mockResolvedValue({ data: {}, error: null });
  authMocks.authFetch.mockRejectedValue(new Error("network unavailable"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

test("recovers and shows an error when the post-login membership request fails", async () => {
  render(
    <MemoryRouter>
      <LoginPage />
    </MemoryRouter>,
  );

  await page.getByLabelText("Email").fill("owner@example.com");
  await page.getByLabelText("Password").fill("correct-password");
  await page.getByRole("button", { name: "Sign in" }).click();

  await expect.element(page.getByRole("alert")).toHaveTextContent("Sign-in failed");
  await expect.element(page.getByRole("button", { name: "Sign in" })).toBeEnabled();
});

test("returns to the requested generation detail after login", async () => {
  authMocks.authFetch.mockReset().mockResolvedValue({ ok: true });
  render(
    <MemoryRouter
      initialEntries={["/login?returnTo=%2Fbots%2Fbot-a%2Fgenerations%2Funified%2Fgeneration-a"]}
    >
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route
          path="/bots/:botId/generations/:source/:generationId"
          element={<div>Generation detail restored</div>}
        />
      </Routes>
    </MemoryRouter>,
  );

  await page.getByLabelText("Email").fill("owner@example.com");
  await page.getByLabelText("Password").fill("correct-password");
  await page.getByRole("button", { name: "Sign in" }).click();

  await expect.element(page.getByText("Generation detail restored")).toBeVisible();
});

test("exposes public documentation links before authentication", async () => {
  render(
    <MemoryRouter>
      <LoginPage />
    </MemoryRouter>,
  );

  await expect
    .element(page.getByRole("link", { name: "Documentation" }))
    .toHaveAttribute("href", "/docs/");
  await expect
    .element(page.getByRole("link", { name: "Changelog" }))
    .toHaveAttribute("href", "/docs/changelog/");
});

test("shows the deployed version before sign-in, also on a narrow screen", async () => {
  vi.spyOn(window, "fetch").mockImplementation(async (url) =>
    url === "/api/build-info"
      ? Response.json({
          ok: true,
          data: {
            release: "1.2.3",
            commitsSinceRelease: 15,
            commit: "0123456789abcdef0123456789abcdef01234567",
            builtAt: "2030-01-02T03:04:00Z",
          },
        })
      : new Response(null, { status: 404 }),
  );
  await page.viewport(320, 844);
  try {
    await render(
      <MemoryRouter>
        <LoginPage />
      </MemoryRouter>,
    );
    await expect
      .element(page.getByText("v1.2.3+15 · 0123456 · built Jan 2, 2030, 3:04 AM"))
      .toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  } finally {
    await page.viewport(1024, 768);
  }
});

test("switches the companion copy without losing credentials on a narrow screen", async () => {
  await page.viewport(320, 844);
  try {
    render(
      <MemoryRouter>
        <LoginPage />
      </MemoryRouter>,
    );
    await page.getByLabelText("Email").fill("owner@example.test");
    await page.getByLabelText("Password").fill("synthetic-password");
    await page.getByRole("combobox", { name: "Language" }).click();
    await page.getByRole("option", { name: "简体中文", exact: true }).click();
    await expect.element(page.getByRole("heading", { level: 1 })).toHaveTextContent("聊聊日常");
    await expect.element(page.getByLabelText("邮箱")).toHaveValue("owner@example.test");
    await expect.element(page.getByLabelText("密码")).toHaveValue("synthetic-password");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  } finally {
    await page.viewport(1024, 768);
  }
});

async function signInWithTwoFactor() {
  authMocks.signInEmail.mockResolvedValue({ data: { twoFactorRedirect: true }, error: null });
  authMocks.authFetch.mockReset().mockResolvedValue({ ok: true });
  render(
    <MemoryRouter initialEntries={["/login?returnTo=%2Fsettings"]}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/settings" element={<div>Settings restored</div>} />
      </Routes>
    </MemoryRouter>,
  );
  await page.getByLabelText("Email").fill("owner@example.com");
  await page.getByLabelText("Password").fill("correct-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect.element(page.getByLabelText("6-digit code")).toHaveFocus();
}

test("asks for the second factor before it enters the workspace", async () => {
  await signInWithTwoFactor();
  expect(authMocks.authFetch).not.toHaveBeenCalled();

  authMocks.verifyTotp.mockResolvedValueOnce({ data: null, error: { code: "INVALID_CODE" } });
  await page.getByLabelText("6-digit code").fill("000000");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect.element(page.getByRole("alert")).toHaveTextContent("That code isn't right");
  await expect.element(page.getByLabelText("6-digit code")).toHaveValue("");
  expect(authMocks.authFetch).not.toHaveBeenCalled();

  authMocks.verifyTotp.mockResolvedValueOnce({ data: {}, error: null });
  await page.getByLabelText("6-digit code").fill("123 456");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect.element(page.getByText("Settings restored")).toBeVisible();
  expect(authMocks.verifyTotp).toHaveBeenLastCalledWith({ code: "123456" });
});

test("accepts a backup code and can return to the password step", async () => {
  await signInWithTwoFactor();
  await page.getByRole("link", { name: "Back to sign-in" }).click();
  await expect.element(page.getByLabelText("Email")).toHaveValue("owner@example.com");
  await expect.element(page.getByLabelText("Password")).toHaveValue("");

  await page.getByLabelText("Password").fill("correct-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Use a backup code" }).click();
  authMocks.verifyBackupCode.mockResolvedValueOnce({ data: {}, error: null });
  await page.getByLabelText("Backup code").fill("aB3dE-fG7hI");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect.element(page.getByText("Settings restored")).toBeVisible();
  expect(authMocks.verifyBackupCode).toHaveBeenCalledWith({ code: "aB3dE-fG7hI" });
});

test("gives password managers stable fields in both steps", async () => {
  await signInWithTwoFactor();
  const code = page.getByLabelText("6-digit code");
  await expect.element(code).toHaveAttribute("id", "one-time-code");
  await expect.element(code).toHaveAttribute("name", "one-time-code");
  await expect.element(code).toHaveAttribute("autocomplete", "one-time-code");
  await expect.element(page.getByRole("button", { name: "Verify" })).toBeEnabled();

  await page.getByRole("link", { name: "Back to sign-in" }).click();
  await expect.element(page.getByLabelText("Email")).toHaveAttribute("name", "email");
  await expect.element(page.getByLabelText("Email")).toHaveAttribute("autocomplete", "username");
  await expect.element(page.getByLabelText("Password")).toHaveAttribute("name", "password");
});

test("leaves Verify as the only button a password manager can press by itself", async () => {
  await signInWithTwoFactor();
  const pressable = () =>
    [...document.querySelectorAll("form button:not([type=reset]), form [role=button]")].map(
      (element) => element.textContent,
    );
  expect(pressable()).toEqual(["Verify"]);
  await page.getByRole("button", { name: "Use a backup code" }).click();
  await expect.element(page.getByLabelText("Backup code")).toHaveFocus();
  expect(pressable()).toEqual(["Verify"]);
});

test("lines the sign-in card up with the artwork on wide screens", async () => {
  await page.viewport(1280, 900);
  try {
    await signInWithTwoFactor();
    const top = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().top;
    expect(Math.abs(top(".login-card") - top(".login-scene"))).toBeLessThan(1);
  } finally {
    await page.viewport(1024, 768);
  }
});

test("offers Google sign-in only when the server has it turned on", async () => {
  const methods = vi.spyOn(window, "fetch");
  const answer = (google: boolean) =>
    methods.mockImplementation(async (url) =>
      url === "/api/authz/sign-in-methods"
        ? Response.json({ ok: true, data: { google } })
        : new Response(null, { status: 404 }),
    );
  answer(false);
  const view = await render(
    <MemoryRouter>
      <LoginPage />
    </MemoryRouter>,
  );
  await vi.waitFor(() => expect(methods).toHaveBeenCalledWith("/api/authz/sign-in-methods"));
  await expect.element(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Google" })).not.toBeInTheDocument();
  await view.unmount();

  answer(true);
  authMocks.signInSocial.mockResolvedValueOnce({
    data: null,
    error: { code: "GOOGLE_SIGN_IN_DISABLED", status: 403 },
  });
  await render(
    <MemoryRouter>
      <LoginPage />
    </MemoryRouter>,
  );
  await page.getByRole("button", { name: "Google" }).click();
  await expect.element(page.getByRole("alert")).toHaveTextContent("isn't available on this server");
});
