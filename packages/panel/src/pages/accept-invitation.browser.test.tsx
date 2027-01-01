import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { i18n } from "@/i18n";
import "@/style.css";

const mocks = vi.hoisted(() => ({ signInEmail: vi.fn(), verifyTotp: vi.fn() }));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    getSession: async () => ({ data: null, error: null }),
    signIn: { email: mocks.signInEmail },
    twoFactor: { verifyTotp: mocks.verifyTotp },
  },
}));

import { AcceptInvitationPage } from "./accept-invitation";

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  vi.restoreAllMocks();
});

test("accepts the invitation only after the second factor", async () => {
  const request = vi.spyOn(window, "fetch").mockImplementation(async () => new Response("{}"));
  mocks.signInEmail.mockResolvedValue({ data: { twoFactorRedirect: true }, error: null });
  mocks.verifyTotp.mockResolvedValue({ data: {}, error: null });
  render(
    <MemoryRouter initialEntries={["/accept-invitation?id=invitation-1"]}>
      <Routes>
        <Route path="/accept-invitation" element={<AcceptInvitationPage />} />
        <Route path="/" element={<div>Workspace</div>} />
      </Routes>
    </MemoryRouter>,
  );

  await page.getByPlaceholder("Invited email address").fill("member@example.test");
  await page.getByPlaceholder("Set a password").fill("synthetic-password");
  await page.getByRole("button", { name: "Already registered? Sign in and join" }).click();
  await expect.element(page.getByLabelText("6-digit code")).toBeVisible();
  expect(request).not.toHaveBeenCalledWith(
    "/api/auth/organization/accept-invitation",
    expect.anything(),
  );

  await page.getByLabelText("6-digit code").fill("123456");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect.element(page.getByText("Workspace", { exact: true })).toBeVisible();
  expect(request).toHaveBeenCalledWith(
    "/api/auth/organization/accept-invitation",
    expect.objectContaining({ body: JSON.stringify({ invitationId: "invitation-1" }) }),
  );
});
