import type { Database } from "@cos-tool-bot/database";
import type { Logger } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OutboundRequestError } from "@cos-tool-bot/shared/outbound-http";
import { fetchRssFeed } from "./rss-feed-fetch.js";
import { RssFeedService } from "./rss-feed-service.js";

vi.mock("./rss-feed-fetch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rss-feed-fetch.js")>()),
  fetchRssFeed: vi.fn(),
}));

/** The query that reads the Bot's trusted private hosts. */
const trustedHosts = (hosts?: string[]) => ({
  select: () => ({
    from: () => ({
      innerJoin: () => ({
        where: () => ({
          limit: async () => [
            { aiConfig: hosts ? { webToolsConfig: { trustedPrivateHosts: hosts } } : null },
          ],
        }),
      }),
    }),
  }),
});

afterEach(() => vi.restoreAllMocks());

const COLLECTION = {
  id: 7,
  botId: "00000000-0000-4000-8000-000000000001",
  chatId: -1001,
  name: "News",
  description: null,
  digestPrompt: null,
  isActive: true,
  digestHour: 9,
  digestMinute: 0,
  maxDigestItems: 30,
  lastDigestAt: null,
  createdAt: new Date("2026-07-28T00:00:00.000Z"),
  updatedAt: new Date("2026-07-28T00:00:00.000Z"),
};

const ITEM = {
  id: 11,
  title: "Item",
  link: "https://example.com/item",
  summary: "Summary",
  publishedAt: new Date("2026-07-28T00:00:00.000Z"),
  feedId: 3,
  feedTitle: "Feed",
  feedUrl: "https://example.com/feed.xml",
  feedMaxDigestItems: null,
};

function database() {
  let selectCall = 0;
  const updates: Array<Record<string, unknown>> = [];
  const db = {
    select: () => {
      selectCall += 1;
      return selectCall === 1
        ? { from: () => ({ where: async () => [COLLECTION] }) }
        : {
            from: () => ({
              innerJoin: () => ({
                where: () => ({ orderBy: async () => [ITEM] }),
              }),
            }),
          };
    },
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          updates.push(values);
        },
      }),
    }),
  } as unknown as Database;
  return { db, updates };
}

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;

describe("RssFeedService Bot lifecycle", () => {
  it("does not consume a due digest when the Bot runtime cannot accept it", async () => {
    const { db, updates } = database();
    const service = new RssFeedService(db, logger);
    service.setDigestTrigger(() => false);

    await expect(service.triggerDigest(COLLECTION.id)).resolves.toBe(false);
    expect(updates).toEqual([]);
  });

  it("records completion only after a running Bot accepts the digest", async () => {
    const { db, updates } = database();
    const service = new RssFeedService(db, logger);
    service.setDigestTrigger(() => true);

    await expect(service.triggerDigest(COLLECTION.id)).resolves.toBe(true);
    expect(updates).toEqual([{ lastDigestAt: expect.any(Date) }, { digestedAt: expect.any(Date) }]);
  });

  it("does not advance checkpoints when asynchronous delivery fails", async () => {
    const { db, updates } = database();
    const service = new RssFeedService(db, logger);
    service.setDigestTrigger(async () => false);

    await expect(service.triggerDigest(COLLECTION.id)).resolves.toBe(false);
    expect(updates).toEqual([]);
  });

  it("does not insert a feed when cancellation arrives during URL parsing", async () => {
    const insert = vi.fn();
    const db = { ...trustedHosts(), insert } as unknown as Database;
    const service = new RssFeedService(db, logger);
    let releaseParse!: (value: { title: string; items: [] }) => void;
    const parseResult = new Promise<{ title: string; items: [] }>((resolve) => {
      releaseParse = resolve;
    });
    let parsingStarted!: () => void;
    const didStartParsing = new Promise<void>((resolve) => {
      parsingStarted = resolve;
    });
    vi.mocked(fetchRssFeed).mockImplementation((() => {
      parsingStarted();
      return parseResult;
    }) as never);
    const controller = new AbortController();

    const add = service.addFeed(
      COLLECTION.id,
      "https://example.com/feed.xml",
      undefined,
      undefined,
      controller.signal,
    );
    const addResult = expect(add).rejects.toThrow("RSS add cancelled");
    await didStartParsing;
    controller.abort(new Error("RSS add cancelled"));
    releaseParse({ title: "Example feed", items: [] });

    await addResult;
    expect(insert).not.toHaveBeenCalled();
  });

  it("passes the Bot's trusted private hosts and does not save a blocked feed", async () => {
    const insert = vi.fn();
    const db = { ...trustedHosts(["rss.home.arpa"]), insert } as unknown as Database;
    const service = new RssFeedService(db, logger);
    vi.mocked(fetchRssFeed).mockRejectedValue(new OutboundRequestError("blocked"));
    await expect(service.addFeed(COLLECTION.id, "http://10.1.2.3/feed")).rejects.toThrow(
      "not allowed",
    );
    expect(fetchRssFeed).toHaveBeenCalledWith("http://10.1.2.3/feed", {
      trustedPrivateHosts: ["rss.home.arpa"],
    });
    // A custom title skips the fetch, but not the check.
    await expect(
      service.addFeed(COLLECTION.id, "http://10.1.2.3/feed", "Custom title"),
    ).rejects.toThrow("not allowed");
    expect(insert).not.toHaveBeenCalled();
  });

  it("still adds a feed that is only temporarily unreachable", async () => {
    const values = vi.fn((row: Record<string, unknown>) => ({
      returning: async () => [{ id: 1, ...row, lastFetchAt: null, createdAt: new Date() }],
    }));
    const db = { ...trustedHosts(), insert: () => ({ values }) } as unknown as Database;
    vi.mocked(fetchRssFeed).mockRejectedValue(new OutboundRequestError("failed"));
    await expect(
      new RssFeedService(db, logger).addFeed(COLLECTION.id, "https://feeds.example/rss"),
    ).resolves.toMatchObject({ title: "https://feeds.example/rss" });
  });
});

it("waits for an accepted digest and both checkpoints during close", async () => {
  const { db, updates } = database();
  const service = new RssFeedService(db, logger);
  let accept!: (accepted: boolean) => void;
  const trigger = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        accept = resolve;
      }),
  );
  service.setDigestTrigger(trigger);
  const digest = service.triggerDigest(COLLECTION.id);
  await vi.waitFor(() => expect(trigger).toHaveBeenCalledOnce());
  let closed = false;
  const close = service.close();
  expect(service.close()).toBe(close);
  void close.then(() => {
    closed = true;
  });
  await Promise.resolve();
  expect(closed).toBe(false);
  accept(true);
  await expect(digest).resolves.toBe(true);
  await close;
  expect(updates).toEqual([{ lastDigestAt: expect.any(Date) }, { digestedAt: expect.any(Date) }]);
  await expect(service.triggerDigest(COLLECTION.id)).rejects.toThrow("RSS service is closing");
  expect(trigger).toHaveBeenCalledOnce();
});

it("drains a failed digest without consuming its checkpoints", async () => {
  const { db, updates } = database();
  const service = new RssFeedService(db, logger);
  let fail!: (error: Error) => void;
  const trigger = vi.fn(
    () =>
      new Promise<boolean>((_resolve, reject) => {
        fail = reject;
      }),
  );
  service.setDigestTrigger(trigger);
  const digest = service.triggerDigest(COLLECTION.id);
  const rejected = expect(digest).rejects.toThrow("delivery admission failed");
  await vi.waitFor(() => expect(trigger).toHaveBeenCalledOnce());
  const close = service.close();
  fail(new Error("delivery admission failed"));
  await rejected;
  await expect(close).resolves.toBeUndefined();
  expect(updates).toEqual([]);
});
