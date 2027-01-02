import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "@cos-tool-bot/database";
import { sql } from "drizzle-orm";
import { readScopedHistory, readTopicHistory } from "./scoped-history.js";
import { readScheduledTaskHistory } from "./scheduled-task-history.js";

// Explicit isolated PostgreSQL only; no production schema or pgvector is required.
const databaseUrl = process.env.SCHEDULED_TASK_TEST_DATABASE_URL;
const botId = "11111111-1111-4111-8111-111111111111";
const otherBotId = "22222222-2222-4222-8222-222222222222";
const window = {
  since: new Date("2026-11-11T00:00:00Z"),
  until: new Date("2026-11-12T00:00:00Z"),
  limit: 100,
};

describe.runIf(Boolean(databaseUrl))("task history PostgreSQL isolation", () => {
  let connection: ReturnType<typeof createDb>;
  beforeAll(() => {
    const url = new URL(databaseUrl!);
    if (
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      !url.pathname.endsWith("_test")
    )
      throw new Error("History integration tests require a local _test database");
    connection = createDb(databaseUrl!);
  });
  afterAll(async () => {
    await connection?.client.end();
  });

  async function fixture<T>(run: (db: Pick<Database, "select" | "execute">) => Promise<T>) {
    return connection.db.transaction(async (db) => {
      // Temp tables shadow public tables only on this transaction's connection.
      await db.execute(sql`CREATE TEMP TABLE bots (id uuid, ai_config json) ON COMMIT DROP`);
      await db.execute(
        sql`CREATE TEMP TABLE conversation_messages (id serial, bot_id uuid, chat_id bigint, role text, content text, user_authored_content text, user_id bigint, user_name text, meta json, created_at timestamp) ON COMMIT DROP`,
      );
      await db.execute(
        sql`CREATE TEMP TABLE user_privacy_settings (bot_id uuid, user_id bigint, mode text) ON COMMIT DROP`,
      );
      await db.execute(
        sql`INSERT INTO user_privacy_settings VALUES (${botId},1,'normal'),(${botId},2,'isolated'),(${botId},3,'off'),(${otherBotId},2,'normal'),(${otherBotId},4,'off')`,
      );
      for (const userId of [1, 2, 3, 4]) {
        for (const [name, meta] of [
          ["unknown", {}],
          ["main", { threadId: null }],
          ["topic7", { threadId: 7 }],
          ["topic8", { threadId: 8 }],
        ] as const) {
          const text = `${userId}:${name}`;
          await db.execute(
            sql`INSERT INTO conversation_messages(bot_id,chat_id,role,content,user_authored_content,user_id,user_name,meta,created_at) VALUES (${botId},-1,'user','wrapped content',${text},${userId},'User',${JSON.stringify(meta)}::json,'2026-11-11 12:00:00')`,
          );
        }
      }
      await db.execute(sql`INSERT INTO conversation_messages(bot_id,chat_id,role,content,user_id,meta,created_at) VALUES
        (${otherBotId},-1,'user','wrong bot',1,'{"threadId":7}','2026-11-11 12:00:00'),
        (${botId},-2,'user','wrong chat',1,'{"threadId":7}','2026-11-11 12:00:00'),
        (${botId},-1,'user','before window',1,'{"threadId":7}','2026-11-10 12:00:00'),
        (${botId},-1,'user','after window',1,'{"threadId":7}','2026-11-13 12:00:00'),
        (${botId},-1,'assistant','derived content',1,'{"threadId":7}','2026-11-11 12:00:00'),
        (${botId},-1,'user','unknown author',null,'{"threadId":7}','2026-11-11 12:00:00'),
        (${botId},-1,'context','legacy unknown topic',1,null,'2026-11-11 12:00:00')`);
      return run(db);
    });
  }

  it.each([
    { threadId: null, label: "main" },
    { threadId: 7, label: "topic7" },
    { threadId: 8, label: "topic8" },
  ])("returns normal/default-normal only in known $label scope", async ({ threadId, label }) => {
    await fixture(async (db) => {
      const result = await readScheduledTaskHistory(db, { botId, chatId: -1, threadId }, window);
      expect(result.messages.map((message) => message.content)).toEqual([
        `1:${label}`,
        `4:${label}`,
      ]);
      expect(result.complete).toBe(true);
    });
  });
  it.each([2, 10])("reports available history complete at limit %s", async (limit) => {
    await fixture(async (db) => {
      const result = await readScheduledTaskHistory(
        db,
        { botId, chatId: -1, threadId: 7 },
        { ...window, limit },
      );
      expect(result.messages).toHaveLength(2);
      expect(result.complete).toBe(true);
    });
  });
  it("reports an empty authorized window complete", async () => {
    await fixture(async (db) => {
      const result = await readScheduledTaskHistory(
        db,
        { botId, chatId: -1, threadId: 7 },
        { ...window, until: new Date("2026-11-11T01:00:00Z") },
      );
      expect(result.messages).toEqual([]);
      expect(result.complete).toBe(true);
    });
  });
  it("applies limits after privacy filtering and returns chronological results", async () => {
    await fixture(async (db) => {
      const result = await readScheduledTaskHistory(
        db,
        { botId, chatId: -1, threadId: 7 },
        { ...window, limit: 1 },
      );
      expect(result.messages.map((message) => message.content)).toEqual(["4:topic7"]);
      expect(result.complete).toBe(false);
    });
  });
  it("retains only assistant rows with a same-scope, currently visible source", async () => {
    await fixture(async (db) => {
      await db.execute(sql`INSERT INTO conversation_messages(bot_id,chat_id,role,content,meta,created_at)
        SELECT ${botId},-1,'assistant','reply:' || id,json_build_object('threadId',7,'turnOrderId',id),'2026-11-11 13:00:00'
        FROM conversation_messages WHERE role = 'user'`);
      const result = await readScopedHistory(db, { botId, chatId: -1, threadId: 7 }, window, [
        "assistant",
      ]);
      // Source ids 3/15 are the normal/default-normal messages in topic 7.
      expect(result.messages.map((m) => m.content)).toEqual([
        "reply:3",
        "reply:15",
        "reply:19",
        "reply:20",
      ]);
      // Sources outside the requested time window may validate a reply's privacy without entering its summary.
      expect(result.coverage.complete).toBe(true);
      await db.execute(
        sql`UPDATE user_privacy_settings SET mode='off' WHERE bot_id=${botId} AND user_id=1`,
      );
      const after = await readScopedHistory(db, { botId, chatId: -1, threadId: 7 }, window, [
        "assistant",
      ]);
      expect(after.messages.map((m) => m.content)).toEqual(["reply:15"]);
    });
  });
  it("returns structured coverage without calling unknown retention a gap", async () => {
    await fixture(async (db) => {
      const result = await readScheduledTaskHistory(
        db,
        { botId, chatId: -1, threadId: 7 },
        { ...window, limit: 1 },
      );
      expect(result.coverage).toMatchObject({
        returnedCount: 1,
        complete: false,
        truncated: true,
        reason: "message_limit",
        collectionCoverage: "unknown",
        scope: { limit: 1, threadId: 7 },
      });
    });
  });
  it("keeps a delayed assistant reply beside its source turn, with actual timestamp bounds", async () => {
    await fixture(async (db) => {
      await db.execute(
        sql`INSERT INTO conversation_messages(bot_id,chat_id,role,content,meta,created_at) VALUES (${botId},-1,'assistant','delayed reply','{"threadId":7,"turnOrderId":3}','2026-11-11 13:00:00')`,
      );
      const result = await readScopedHistory(db, { botId, chatId: -1, threadId: 7 }, window, [
        "user",
        "assistant",
      ]);
      expect(result.messages.map((m) => m.content)).toEqual([
        "1:topic7",
        "delayed reply",
        "4:topic7",
      ]);
      expect(result.coverage).toMatchObject({
        firstMessageAt: "2026-11-11T12:00:00.000Z",
        lastMessageAt: "2026-11-11T13:00:00.000Z",
      });
    });
  });

  describe("several topics", () => {
    const chat = { botId, chatId: -1 };
    type Fixture = Pick<Database, "select" | "execute">;

    /** Messages are numbered per topic in the order they were sent, one second apart. */
    async function busy(db: Fixture, counts: Record<string, number>) {
      await db.execute(sql`DELETE FROM conversation_messages`);
      for (const [threadId, count] of Object.entries(counts))
        await db.execute(sql`INSERT INTO conversation_messages(bot_id,chat_id,role,content,user_id,user_name,meta,created_at)
          SELECT ${botId},-1,'user',${threadId} || ':' || n,1,'User',
            json_build_object('threadId', ${threadId === "1" ? null : Number(threadId)}::int),
            '2026-11-11 12:00:00'::timestamp + n * interval '1 second'
          FROM generate_series(1, ${count}::int) n`);
    }
    const ignore = (db: Fixture, ids: number[]) =>
      db.execute(
        sql`INSERT INTO bots VALUES (${botId}, ${JSON.stringify({ groupOverrides: { "-1": { ignoredTopicIds: ids } } })}::json)`,
      );
    const counts = (result: Awaited<ReturnType<typeof readTopicHistory>>) =>
      Object.fromEntries(
        result.topics.map((topic) => [topic.topicId, [topic.returnedCount, topic.truncated]]),
      );

    it("reads only the selected topics, grouped and with the privacy filter", async () => {
      await fixture(async (db) => {
        const result = await readTopicHistory(
          db,
          { ...chat, topics: [{ id: 8, name: "News" }, { id: 1 }] },
          window,
        );
        expect(
          result.topics.map((topic) => ({
            ...topic,
            messages: topic.messages.map((message) => message.content),
          })),
        ).toEqual([
          {
            topicId: 8,
            label: "News",
            returnedCount: 2,
            truncated: false,
            messages: ["1:topic8", "4:topic8"],
          },
          {
            topicId: 1,
            label: "话题 1",
            returnedCount: 2,
            truncated: false,
            messages: ["1:main", "4:main"],
          },
        ]);
        expect(result.coverage).toMatchObject({ returnedCount: 4, complete: true });
        expect(result.coverage.scope).not.toHaveProperty("threadId");
      });
    });

    it("reads every topic but never guesses where untagged messages belong", async () => {
      await fixture(async (db) => {
        const result = await readTopicHistory(db, { ...chat, topics: "all" }, window);
        expect(counts(result)).toEqual({ 1: [2, false], 7: [2, false], 8: [2, false] });
        expect(JSON.stringify(result.topics)).not.toContain("unknown");
      });
    });

    it("shares the limit so that a busy topic cannot displace the others", async () => {
      await fixture(async (db) => {
        await busy(db, { 7: 500, 8: 3, 9: 40 });
        const result = await readTopicHistory(
          db,
          { ...chat, topics: [{ id: 7 }, { id: 8 }, { id: 9 }] },
          { ...window, limit: 30 },
        );
        // 8 needs 3 of its 10; the 7 it leaves are split between the others.
        expect(result.coverage.returnedCount).toBe(30);
        expect(counts(result)[8]).toEqual([3, false]);
        expect([counts(result)[7]![0], counts(result)[9]![0]].sort()).toEqual([13, 14]);
        expect(counts(result)[7]![1]).toBe(true);
        // Newest messages, oldest first.
        const contents = result.topics[0]!.messages.map((message) => message.content);
        expect(contents.at(-1)).toBe("7:500");
        expect(contents[0]).toBe(`7:${501 - contents.length}`);
      });
    });

    it("leaves ignored topics out of names, counts and the limit", async () => {
      await fixture(async (db) => {
        await busy(db, { 7: 50, 8: 50, 9: 50 });
        await ignore(db, [7]);
        const result = await readTopicHistory(
          db,
          { ...chat, topics: "all" },
          { ...window, limit: 20 },
        );
        expect(counts(result)).toEqual({ 8: [10, true], 9: [10, true] });
        expect(JSON.stringify(result)).not.toContain("7:");
      });
    });

    it("reports topics without messages, and topics the limit left empty", async () => {
      await fixture(async (db) => {
        await busy(db, { 1: 1, 7: 2, 8: 2 });
        const selected = await readTopicHistory(
          db,
          { ...chat, topics: [{ id: 7 }, { id: 99, name: "Quiet" }] },
          window,
        );
        expect(counts(selected)).toEqual({ 7: [2, false], 99: [0, false] });
        const all = await readTopicHistory(db, { ...chat, topics: "all" }, { ...window, limit: 2 });
        expect(all.coverage.returnedCount).toBe(2);
        expect(Object.keys(counts(all))).toEqual(["1", "7", "8"]);
        expect(Object.values(counts(all))).toContainEqual([0, true]);
      });
    });

    it("returns nothing for an empty selection", async () => {
      await fixture(async (db) => {
        const result = await readTopicHistory(db, { ...chat, topics: [] }, window);
        expect(result.messages).toEqual([]);
      });
    });
  });
});
