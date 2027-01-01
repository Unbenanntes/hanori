import { createHmac, randomUUID } from "node:crypto";
import { authMembers, createDb, runMigrations } from "@cos-tool-bot/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuth, ensureAuthBootstrap, type AppAuth } from "./auth.js";
import { authzRoutes } from "./routes/authz.js";

const url = process.env.AUTH_TEST_DATABASE_URL;
const BASE_URL = "http://localhost:43100";
const PASSWORD = "synthetic-password";

/** RFC 6238 with the defaults of authenticator apps, independent of the library under test. */
function totp(totpURI: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...new URL(totpURI).searchParams.get("secret")!.replaceAll("=", "")]
    .map((char) => alphabet.indexOf(char).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac("sha1", key).update(counter).digest();
  const value = digest.readUInt32BE(digest.at(-1)! & 15) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, "0");
}

// Explicit opt-in; never use the application's DATABASE_URL.
describe.skipIf(!url)("authentication with PostgreSQL", () => {
  let connection: ReturnType<typeof createDb>;
  let auth: AppAuth;
  let routes: ReturnType<typeof authzRoutes>;
  const ownerEmail = `owner-${randomUUID()}@example.test`;

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (
      !["127.0.0.1", "localhost"].includes(parsed.hostname) ||
      !parsed.pathname.endsWith("_test")
    ) {
      throw new Error("Auth integration requires a local *_test database");
    }
    await runMigrations(url!);
    connection = createDb(url!);
    auth = createAuth(connection.db, {
      baseURL: BASE_URL,
      secret: "test-secret".repeat(3),
      ownerEmail,
    });
    await ensureAuthBootstrap(auth, ownerEmail, PASSWORD);
    routes = authzRoutes(auth, connection.db, BASE_URL);
  }, 60_000);

  afterAll(async () => {
    await connection?.client.end();
  });

  /** A browser with its own cookies. */
  function createBrowser() {
    const jar = new Map<string, string>();
    const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const call = async (
      send: (request: Request) => Response | Promise<Response>,
      path: string,
      body?: unknown,
    ) => {
      const response = await send(
        new Request(`${BASE_URL}${path}`, {
          headers: {
            "Content-Type": "application/json",
            Origin: BASE_URL,
            Cookie: cookie(),
          },
          ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        }),
      );
      for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(";");
        const [name, value] = [pair!.slice(0, pair!.indexOf("=")), pair!.split("=").slice(1)];
        if (/max-age=0/i.test(cookie)) jar.delete(name);
        else jar.set(name, value.join("="));
      }
      // Without the error handler of the app, a rejected request answers in plain text.
      const isJson = response.headers.get("Content-Type")?.includes("application/json");
      // oxlint-disable-next-line no-explicit-any -- the assertions check the shape
      const json: any = isJson ? await response.json() : null;
      return { status: response.status, body: json };
    };
    return {
      cookie,
      auth: (path: string, body?: unknown) => call(auth.handler, `/api/auth${path}`, body),
      authz: (path: string, body?: unknown) => call((request) => routes.fetch(request), path, body),
      signIn: (email: string) =>
        call(auth.handler, "/api/auth/sign-in/email", { email, password: PASSWORD }),
    };
  }

  /** Joins the workspace through an invitation, as a real member does. */
  async function createMember() {
    const owner = createBrowser();
    await owner.signIn(ownerEmail);
    const email = `member-${randomUUID()}@example.test`;
    const invitation = await owner.authz("/invitations", { email, role: "editor" });
    const browser = createBrowser();
    await browser.auth("/sign-up/email", { name: "Member", email, password: PASSWORD });
    const accepted = await browser.auth("/organization/accept-invitation", {
      invitationId: invitation.body.data.invitation.id,
    });
    expect(accepted.status).toBe(200);
    return { owner, browser, email };
  }

  async function enroll(browser: ReturnType<typeof createBrowser>) {
    const { status, body } = await browser.auth("/two-factor/enable", { password: PASSWORD });
    expect(status).toBe(200);
    expect(
      (await browser.auth("/two-factor/verify-totp", { code: totp(body.totpURI) })).status,
    ).toBe(200);
    return body as { totpURI: string; backupCodes: string[] };
  }

  it("stays off until the first code is confirmed", async () => {
    const { browser, email } = await createMember();
    await browser.auth("/two-factor/enable", { password: PASSWORD });

    const other = createBrowser();
    expect((await other.signIn(email)).body.twoFactorRedirect).toBeUndefined();
    expect((await other.authz("/me")).status).toBe(200);
  });

  it("gives no access before the second step", async () => {
    const { browser, email } = await createMember();
    const { totpURI } = await enroll(browser);
    expect((await browser.authz("/me")).body.data.user.twoFactorEnabled).toBe(true);

    const other = createBrowser();
    expect((await other.signIn(email)).body).toMatchObject({ twoFactorRedirect: true });
    expect((await other.authz("/me")).status).toBe(401);
    expect((await other.auth("/two-factor/verify-totp", { code: "abcdef" })).body.code).toBe(
      "INVALID_CODE",
    );
    expect((await other.authz("/me")).status).toBe(401);
    expect((await other.auth("/two-factor/verify-totp", { code: totp(totpURI) })).status).toBe(200);
    expect((await other.authz("/me")).status).toBe(200);
  });

  it("accepts each backup code once", async () => {
    const { browser, email } = await createMember();
    const { backupCodes } = await enroll(browser);
    const code = backupCodes[0];

    const first = createBrowser();
    await first.signIn(email);
    expect((await first.auth("/two-factor/verify-backup-code", { code })).status).toBe(200);
    expect((await first.authz("/me")).status).toBe(200);

    const second = createBrowser();
    await second.signIn(email);
    expect((await second.auth("/two-factor/verify-backup-code", { code })).status).toBe(401);
    expect((await second.authz("/me")).status).toBe(401);
  });

  it("does not replace the secret of an enrolled account", async () => {
    const { browser, email } = await createMember();
    const { totpURI } = await enroll(browser);

    const repeated = await browser.auth("/two-factor/enable", { password: PASSWORD });
    expect(repeated.status).toBe(400);
    expect(repeated.body.code).toBe("TWO_FACTOR_ALREADY_ENABLED");

    const other = createBrowser();
    await other.signIn(email);
    expect((await other.auth("/two-factor/verify-totp", { code: totp(totpURI) })).status).toBe(200);
  });

  it("lets the owner, but nobody else, reset a member", async () => {
    const { owner, browser, email } = await createMember();
    await enroll(browser);
    const list = await owner.authz("/members");
    const member = list.body.data.find((row: { email: string }) => row.email === email);
    expect(member.twoFactorEnabled).toBe(true);
    const path = `/members/${member.id}/reset-two-factor`;

    for (const role of ["editor", "admin"]) {
      await connection.db.update(authMembers).set({ role }).where(eq(authMembers.id, member.id));
      const ownerMember = list.body.data.find((row: { role: string }) => row.role === "owner");
      expect((await browser.authz(path, {})).status).toBe(403);
      expect((await browser.authz(`/members/${ownerMember.id}/reset-two-factor`, {})).status).toBe(
        403,
      );
    }

    expect((await owner.authz(path, {})).status).toBe(200);
    expect((await browser.authz("/me")).status).toBe(401);
    const signedIn = await browser.signIn(email);
    expect(signedIn.body.twoFactorRedirect).toBeUndefined();
    expect((await browser.authz("/me")).body.data.user.twoFactorEnabled).toBe(false);
    // The old secret is gone, so the member can enroll again.
    await enroll(browser);
  });

  it("makes the owner use the password to turn off their own second factor", async () => {
    const { owner } = await createMember();
    const list = await owner.authz("/members");
    const self = list.body.data.find((row: { email: string }) => row.email === ownerEmail);
    expect((await owner.authz(`/members/${self.id}/reset-two-factor`, {})).status).toBe(400);
  });

  it("keeps Google sign-in off until the owner turns it on", async () => {
    const google = createAuth(connection.db, {
      baseURL: BASE_URL,
      secret: "test-secret".repeat(3),
      ownerEmail,
      googleClientId: "synthetic-id",
      googleClientSecret: "synthetic-secret",
    });
    const googleRoutes = authzRoutes(google, connection.db, BASE_URL);
    const start = (path = "/sign-in/social") =>
      google.handler(
        new Request(`${BASE_URL}/api/auth${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: BASE_URL },
          body: JSON.stringify({ provider: "google", callbackURL: "/" }),
        }),
      );
    // oxlint-disable-next-line no-explicit-any -- the assertions check the shape
    const json = async (response: Response): Promise<any> => response.json();
    const offered = async (target = googleRoutes) =>
      (await json(await target.request("/sign-in-methods"))).data.google;
    const { owner, browser } = await createMember();
    const toggle = (enabled: boolean, by = owner, target = googleRoutes) =>
      target.request("/google-sign-in", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Cookie: by.cookie() },
        body: JSON.stringify({ enabled }),
      });

    expect(await offered()).toBe(false);
    for (const response of [
      await start(),
      await start("/link-social"),
      await google.handler(new Request(`${BASE_URL}/api/auth/callback/google?code=a&state=b`)),
    ]) {
      expect(response.status).toBe(403);
      expect((await json(response)).code).toBe("GOOGLE_SIGN_IN_DISABLED");
    }

    expect((await toggle(true, browser)).status).toBe(403);
    // Without credentials there is nothing to turn on.
    expect((await toggle(true, owner, routes)).status).toBe(400);
    expect((await toggle(true)).status).toBe(200);
    expect(await offered()).toBe(true);
    expect(await offered(routes)).toBe(false);
    const started = await start();
    expect(started.status).toBe(200);
    expect((await json(started)).url).toContain("accounts.google.com");

    expect((await toggle(false)).status).toBe(200);
    expect(await offered()).toBe(false);
    expect((await start()).status).toBe(403);
  });
});
