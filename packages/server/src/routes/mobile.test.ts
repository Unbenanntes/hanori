import { isAndroidReleaseTag, parseAndroidReleaseVersion } from "@cos-tool-bot/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGitHubAndroidReleaseFeed,
  mobilePublicRoutes,
  selectLatestAndroidRelease,
} from "./mobile.js";

describe("Android release tag namespace helpers", () => {
  it("parses valid android-v* tags and rejects server v* tags", () => {
    expect(parseAndroidReleaseVersion("android-v0.1.0")).toBe("0.1.0");
    expect(parseAndroidReleaseVersion("android-v1.2.3-rc.1")).toBe("1.2.3-rc.1");
    expect(parseAndroidReleaseVersion("v0.33.7")).toBeNull();
    expect(parseAndroidReleaseVersion("android-v")).toBeNull();
    expect(isAndroidReleaseTag("android-v0.2.0")).toBe(true);
    expect(isAndroidReleaseTag("v0.33.7")).toBe(false);
  });
});

describe("selectLatestAndroidRelease", () => {
  it("ignores server releases, drafts, and prereleases while filtering apk/ydp assets", () => {
    const selected = selectLatestAndroidRelease([
      {
        tag_name: "v0.33.7",
        name: "v0.33.7",
        draft: false,
        prerelease: false,
        assets: [],
      },
      {
        tag_name: "android-v0.2.0-beta.1",
        name: "Beta",
        draft: false,
        prerelease: true,
        assets: [],
      },
      {
        tag_name: "android-v0.1.2",
        name: "Hanori Android 0.1.2",
        body: "Delta patch ready",
        draft: false,
        prerelease: false,
        published_at: "2026-12-13T05:00:00Z",
        html_url: "https://github.com/yusixian/hanori/releases/tag/android-v0.1.2",
        assets: [
          {
            name: "hanori-android-v0.1.2-arm64-v8a-release.apk",
            size: 12_345_678,
            browser_download_url:
              "https://github.com/yusixian/hanori/releases/download/android-v0.1.2/hanori-android-v0.1.2-arm64-v8a-release.apk",
            content_type: "application/vnd.android.package-archive",
          },
          {
            name: "hanori-android-v0.1.2-from-v0.1.1-base-deadbeef-arm64-v8a.ydp",
            size: 1_234_567,
            browser_download_url:
              "https://github.com/yusixian/hanori/releases/download/android-v0.1.2/hanori-android-v0.1.2-from-v0.1.1-base-deadbeef-arm64-v8a.ydp",
            content_type: "application/octet-stream",
          },
          {
            name: "checksums.txt",
            size: 100,
            browser_download_url: "https://github.com/yusixian/hanori/releases/download/x/c.txt",
          },
        ],
      },
    ]);

    expect(selected).not.toBeNull();
    expect(selected?.tagName).toBe("android-v0.1.2");
    expect(selected?.versionName).toBe("0.1.2");
    expect(selected?.assets.map((asset) => asset.name)).toEqual([
      "hanori-android-v0.1.2-arm64-v8a-release.apk",
      "hanori-android-v0.1.2-from-v0.1.1-base-deadbeef-arm64-v8a.ydp",
    ]);
  });
});

describe("mobilePublicRoutes", () => {
  it("serves bootstrap capabilities and cached release metadata", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            tag_name: "v0.33.7",
            draft: false,
            prerelease: false,
            assets: [],
          },
          {
            tag_name: "android-v0.1.0",
            name: "Hanori Android 0.1.0",
            body: "Initial release",
            draft: false,
            prerelease: false,
            published_at: "2026-12-13T06:00:00Z",
            html_url: "https://github.com/yusixian/hanori/releases/tag/android-v0.1.0",
            assets: [
              {
                name: "hanori-android-v0.1.0-arm64-v8a-release.apk",
                size: 10_000_000,
                browser_download_url:
                  "https://github.com/yusixian/hanori/releases/download/android-v0.1.0/hanori-android-v0.1.0-arm64-v8a-release.apk",
              },
            ],
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const feed = createGitHubAndroidReleaseFeed({
      repoSlug: "yusixian/hanori",
      fetchImpl: fetchMock,
      cacheTtlMs: 60_000,
    });
    const app = mobilePublicRoutes({
      runtimeHealth: {
        snapshot: () => ({ status: "ready", version: "08f8c71deadbeef", startedAt: "" }),
      } as never,
      releaseFeed: feed,
    });

    const bootstrapRes = await app.request("/bootstrap");
    expect(bootstrapRes.status).toBe(200);
    const bootstrapBody = (await bootstrapRes.json()) as Record<string, unknown>;
    expect(bootstrapBody.ok).toBe(true);
    expect(bootstrapBody.apiVersion).toBe(1);
    expect(bootstrapBody.serverVersion).toBe("08f8c71deadbeef");
    expect(bootstrapBody.androidTagPrefix).toBe("android-v");

    const releaseRes = await app.request("/releases/latest");
    expect(releaseRes.status).toBe(200);
    const releaseBody = (await releaseRes.json()) as {
      ok: boolean;
      release: { tagName: string } | null;
    };
    expect(releaseBody.ok).toBe(true);
    expect(releaseBody.release?.tagName).toBe("android-v0.1.0");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("exchanges a valid 6-digit pairing code for a signed Better Auth session cookie", async () => {
    const expiresAt = new Date(Date.now() + 600_000);
    const sessionExpires = new Date(Date.now() + 7 * 24 * 3600_000);
    const fakeAuth = {
      $context: Promise.resolve({
        secret: "test-secret-for-pairing",
        baseURL: "https://hanori.example.com",
        authCookies: { sessionToken: { name: "__Secure-better-auth.session_token" } },
        internalAdapter: {
          consumeVerificationValue: vi.fn().mockResolvedValue({
            value: "user-123",
            expiresAt,
          }),
          createSession: vi.fn().mockResolvedValue({
            token: "session-token-xyz",
            expiresAt: sessionExpires,
          }),
        },
      }),
    };

    const app = mobilePublicRoutes({
      runtimeHealth: {
        snapshot: () => ({ status: "ready", version: "08f8c71", startedAt: "" }),
      } as never,
      auth: fakeAuth as never,
      releaseFeed: { getLatestRelease: async () => null },
    });

    const res = await app.request("/pairing-codes/exchange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "482917", deviceName: "Pixel Fold" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; sessionCookie: string };
    expect(body.ok).toBe(true);
    expect(body.sessionCookie).toContain("__Secure-better-auth.session_token=session-token-xyz");
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");
    expect(res.headers.get("set-cookie")).toContain("Secure");
  });

  describe("pairing code exchange rate limit", () => {
    afterEach(() => vi.useRealTimers());

    function createExchange() {
      const app = mobilePublicRoutes({
        runtimeHealth: {
          snapshot: () => ({ status: "ready", version: "08f8c71", startedAt: "" }),
        } as never,
        auth: {
          $context: Promise.resolve({
            internalAdapter: { consumeVerificationValue: vi.fn().mockResolvedValue(null) },
          }),
        } as never,
        releaseFeed: { getLatestRelease: async () => null },
      });
      return async (forwardedFor: string) => {
        const res = await app.request("/pairing-codes/exchange", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Forwarded-For": forwardedFor },
          body: JSON.stringify({ code: "000000" }),
        });
        return res.status;
      };
    }

    it("limits repeated attempts from one address", async () => {
      const exchange = createExchange();
      for (let i = 0; i < 10; i++) expect(await exchange("203.0.113.42")).toBe(401);
      expect(await exchange("203.0.113.42")).toBe(429);
      expect(await exchange("203.0.113.43")).toBe(401);
    });

    it("identifies the client by the address the proxy appended", async () => {
      const exchange = createExchange();
      for (let i = 0; i < 10; i++) {
        expect(await exchange(`198.51.100.${i}, 203.0.113.42`)).toBe(401);
      }
      expect(await exchange("198.51.100.99, 203.0.113.42")).toBe(429);
    });

    it("limits attempts across all addresses until the window passes", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const exchange = createExchange();
      for (let i = 0; i < 100; i++) expect(await exchange(`203.0.113.${i}`)).toBe(401);
      expect(await exchange("192.0.2.1")).toBe(429);

      vi.advanceTimersByTime(10 * 60 * 1000);
      expect(await exchange("192.0.2.1")).toBe(401);
    });
  });
});
