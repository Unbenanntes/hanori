import { randomUUID } from "node:crypto";
import { createDb, type Database } from "@cos-tool-bot/database";
import type { AiGroupOverride } from "@cos-tool-bot/shared";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationStore } from "./conversation-store.js";
import { backfillMissingEmbeddings } from "./embedding-backfill.js";
import { IgnoredTopicCleanup, TopicNotIgnoredError } from "./ignored-topic-cleanup.js";
import { lockConsolidationInputs, MemoryConsolidator } from "./memory-consolidator.js";
import { QuoteSourceStore } from "./quote-source-store.js";
import { readScopedHistory } from "./scoped-history.js";
import { UserPrivacyService } from "./user-privacy-service.js";

/** A migrated local database, e.g. postgresql://postgres@127.0.0.1:5432/hanori_topics_test. */
const url = process.env.IGNORED_TOPICS_TEST_DATABASE_URL;
const chatId = -1001;
const otherChatId = -1002;
const userId = 42;
const IGNORED = 20;
const OPEN = 30;

describe.runIf(Boolean(url))("ignored forum topics on PostgreSQL", () => {
  let connection: ReturnType<typeof createDb>;
  let db: Database;
  let store: ConversationStore;
  let botId: string;

  beforeAll(() => {
    const parsed = new URL(url!);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
      !parsed.pathname.endsWith("_test")
    )
      throw new Error("Requires local test database");
    connection = createDb(url!);
    db = connection.db;
    store = new ConversationStore(db);
  });
  afterAll(async () => {
    await connection?.client.end();
  });

  /** Drizzle replaces the client's JSON serializer with a pass-through. */
  const json = (value: unknown) => connection.client.json(JSON.stringify(value) as never);

  async function ignore(ids: number[] | undefined, chat = chatId) {
    const override: AiGroupOverride = {
      chatId: chat,
      whitelisted: true,
      ...(ids ? { ignoredTopicIds: ids } : {}),
    };
    await connection.client`update bots set ai_config = ${json({
      groupOverrides: { [String(chat)]: override },
    })} where id = ${botId}`;
  }

  async function message(
    content: string,
    meta: Record<string, unknown>,
    options: { role?: string; chat?: number; user?: number | null; telegramId?: number } = {},
  ): Promise<number> {
    const telegramId = options.telegramId;
    const [row] = await connection.client`
      insert into conversation_messages
        (bot_id, chat_id, role, content, user_authored_content, user_id, user_name, source_key, meta, created_at)
      values (${botId}, ${options.chat ?? chatId}, ${options.role ?? "user"}, ${content}, ${content},
        ${options.user === undefined ? userId : options.user}, 'Fixture',
        ${telegramId === undefined ? null : `telegram:${telegramId}:user`},
        ${json({ turnState: "complete", ...meta, ...(telegramId ? { tgMessageId: telegramId } : {}) })},
        now() - interval '1 hour')
      returning id`;
    return Number(row!.id);
  }

  /** One row per topic state; texts share the word "fixture" so that every search matches them. */
  async function seed() {
    const ignored = await message("fixture ignored", { threadId: IGNORED }, { telegramId: 101 });
    const open = await message("fixture open", { threadId: OPEN }, { telegramId: 102 });
    const general = await message("fixture general", { threadId: null }, { telegramId: 103 });
    const untagged = await message("fixture untagged", {}, { telegramId: 104 });
    const ignoredTool = await message(
      "fixture ignored tool",
      { turnOrderId: ignored },
      { role: "tool_result", user: null },
    );
    const openTool = await message(
      "fixture open tool",
      { turnOrderId: open },
      { role: "tool_result", user: null },
    );
    const elsewhere = await message(
      "fixture other group",
      { threadId: IGNORED },
      { chat: otherChatId, telegramId: 101 },
    );
    return { ignored, open, general, untagged, ignoredTool, openTool, elsewhere };
  }

  beforeEach(async () => {
    botId = randomUUID();
    await connection.client`insert into bots (id, name, encrypted_token) values (${botId}, 'Fixture', 'x')`;
  });

  const texts = (rows: readonly { content: string }[]) => rows.map((row) => row.content).sort();

  it("changes nothing while no topic is ignored", async () => {
    await seed();
    for (const value of [undefined, []]) {
      await ignore(value);
      const found = await store.searchMessages(botId, { query: "fixture" });
      expect(found).toHaveLength(7);
    }
  });

  it.each([undefined, 12_000])("keeps ignored rows out of context (budget %s)", async (budget) => {
    await seed();
    await ignore([IGNORED]);
    const whole = await store.getHistory(botId, chatId, 50, budget);
    expect(texts(whole.messages)).toEqual(["fixture general", "fixture open"]);
    const topic = await store.getHistory(botId, chatId, 50, budget, { threadId: IGNORED });
    expect(topic.messages).toEqual([]);
  });

  it("does not carry ignored messages into the user's other chats", async () => {
    await seed();
    await ignore([IGNORED]);
    const rows = await store.getRecentUserMessagesAcrossChats(botId, userId, 42, 50);
    expect(texts(rows)).toEqual(["fixture general", "fixture open", "fixture other group"]);
  });

  it("filters search by turn for rows without their own topic", async () => {
    await seed();
    await ignore([IGNORED]);
    const expected = [
      "fixture general",
      "fixture open",
      "fixture open tool",
      "fixture other group",
    ];
    expect(texts(await store.searchMessages(botId, { query: "fixture" }))).toEqual(expected);
    await connection.client`update conversation_messages
      set embedding = (select array_agg(0.1)::halfvec from generate_series(1, (
        select atttypmod from pg_attribute where attrelid = 'conversation_messages'::regclass and attname = 'embedding')))
      where bot_id = ${botId}`;
    const [size] = await connection.client`select atttypmod as n from pg_attribute
      where attrelid = 'conversation_messages'::regclass and attname = 'embedding'`;
    const queryEmbedding = Array.from({ length: Number(size!.n) }, () => 0.1);
    expect(texts(await store.searchMessages(botId, { query: "fixture", queryEmbedding }))).toEqual(
      expected,
    );
  });

  it("treats General as topic 1 only when it is listed", async () => {
    await seed();
    await ignore([1]);
    const rows = await store.searchMessages(botId, { query: "fixture", chatId });
    expect(texts(rows)).toEqual([
      "fixture ignored",
      "fixture ignored tool",
      "fixture open",
      "fixture open tool",
    ]);
  });

  it("hides ignored rows from the panel list and message page", async () => {
    await seed();
    await ignore([IGNORED]);
    const page = await store.getConversationMessages(botId, chatId, 1, 50);
    expect(texts(page.data)).toEqual(["fixture general", "fixture open", "fixture open tool"]);
    expect(page.total).toBe(3);
    const list = await store.getConversationList(botId, 1, 10);
    expect(list.data.find((chat) => chat.chatId === chatId)).toMatchObject({
      messageCount: 3,
      lastMessage: { content: "fixture open tool" },
    });
  });

  it("leaves ignored rows out of compaction and rejects a batch read before the change", async () => {
    const ids = await seed();
    await ignore(undefined);
    const stale = (await store.getCompactionCandidate(botId, chatId, 0))!;
    expect(stale.sourceMessageIds).toContain(ids.ignored);
    await ignore([IGNORED]);
    const commit = (candidate: typeof stale) =>
      store.commitCompaction({
        botId,
        chatId,
        expectedActiveSummaryId: candidate.activeSummaryId,
        oldCursorId: candidate.oldCursorId,
        newCursorId: candidate.newCursorId,
        summaryText: "summary",
        messageCount: candidate.messages.length,
        sourceMessageIds: candidate.sourceMessageIds,
      });
    expect(await commit(stale)).toBe(false);
    const fresh = (await store.getCompactionCandidate(botId, chatId, 0))!;
    expect(fresh.sourceMessageIds).toEqual([ids.open, ids.general, ids.openTool]);
    expect(await commit(fresh)).toBe(true);
    expect(await store.getUncompactedMessageCount(botId, chatId)).toBe(0);
  });

  it("returns nothing for summaries of an ignored topic", async () => {
    await seed();
    await ignore([IGNORED]);
    const window = { since: new Date(Date.now() - 86_400_000), until: new Date(), limit: 50 };
    const read = (threadId: number | null) =>
      readScopedHistory(db, { botId, chatId, threadId }, window);
    expect((await read(IGNORED)).messages).toEqual([]);
    expect(texts((await read(OPEN)).messages)).toEqual(["fixture open"]);
    expect(texts((await read(null)).messages)).toEqual(["fixture general"]);
  });

  it("keeps ignored rows away from memory consolidation, also between read and write", async () => {
    const ids = await seed();
    await ignore([IGNORED]);
    const consolidator = new MemoryConsolidator(
      db,
      { info: vi.fn() } as never,
      "",
      {} as never,
      {} as never,
    );
    const preview = await consolidator.previewHistoricalBatches(botId, { limit: 5 });
    const seen = preview.data.flatMap((batch) => batch.messageIds);
    expect(seen).toContain(ids.open);
    expect(seen).not.toContain(ids.ignored);
    expect(seen).not.toContain(ids.untagged);
    await db.transaction(async (tx) => {
      const { current } = await lockConsolidationInputs(
        tx,
        botId,
        [userId],
        [ids.ignored, ids.open],
      );
      expect(current.map((row) => row.id)).toEqual([ids.open]);
    });
  });

  it("sends no ignored text to the embedding service", async () => {
    await seed();
    await ignore([IGNORED]);
    const sent: string[] = [];
    await backfillMissingEmbeddings(db, botId, "messages", {
      generateEmbeddings: async (contents: string[]) => {
        sent.push(...contents);
        return contents.map(() => null);
      },
    } as never);
    expect(sent.sort()).toEqual(["fixture general", "fixture open", "fixture other group"]);
  });

  it("offers no quotes and no reply targets from an ignored topic", async () => {
    const source = (messageId: number, threadId: number) => ({
      version: 1,
      messageId,
      threadId,
      text: "quoted",
      entities: [],
      author: { key: "user:42", name: "Fixture" },
      privacyUserIds: [userId],
      capturedAt: Date.now(),
      date: 1_700_000_000,
    });
    for (const [messageId, threadId] of [
      [201, IGNORED],
      [202, OPEN],
    ] as const)
      await message(
        "quoted",
        { threadId, replyToTgMessageId: 1, quoteSource: source(messageId, threadId) },
        { telegramId: messageId },
      );
    const quotes = new QuoteSourceStore(db).forBot(botId);
    expect(await quotes.getQuoteReplyTargets!(chatId, IGNORED, [201])).toEqual({ 201: 1 });
    await ignore([IGNORED]);
    expect(await quotes.getQuoteReplyTargets!(chatId, IGNORED, [201])).toEqual({});
    expect(await quotes.getQuoteReplyTargets!(chatId, OPEN, [202])).toEqual({ 202: 1 });
    expect(await quotes.getQuoteSources(chatId, IGNORED, { ids: [201] })).toEqual([]);
  });

  it("names the topic of a stored message only when a row proves it", async () => {
    await seed();
    await ignore([IGNORED]);
    expect(await store.findMessageTopic(botId, chatId, 101)).toBe(IGNORED);
    expect(await store.findMessageTopic(botId, chatId, 103)).toBe(1);
    expect(await store.findMessageTopic(botId, chatId, 104)).toBeUndefined();
    expect(await store.findMessageTopic(botId, chatId, 999)).toBeUndefined();
  });

  it.each(["20", ["20"], { 0: 20 }])("hides a group whose list is damaged: %j", async (value) => {
    await seed();
    await ignore(value as never);
    expect(await store.searchMessages(botId, { query: "fixture", chatId })).toEqual([]);
  });

  it("still lets users delete their own messages in an ignored topic", async () => {
    await seed();
    await ignore([IGNORED]);
    const result = await new UserPrivacyService(db).forget(botId, userId);
    expect(result.conversationMessages).toBe(5);
    const left = await connection.client`select content from conversation_messages
      where bot_id = ${botId} and user_id = ${userId}`;
    expect(left).toHaveLength(0);
  });

  describe("cleanup", () => {
    const policy = { mode: "active" };
    async function sample(messageId: number, context: number[]) {
      const [row] = await connection.client`insert into engagement_samples
        (bot_id, chat_id, message_id, source, mode, style, engagement, reason_code, model,
         config_version, config_snapshot, latency_ms, input_price_usd_per_million, pricing_source,
         pricing_source_url, pricing_observed_at, context, context_expires_at)
        values (${botId}, ${chatId}, ${messageId}, 'local', 'active', 'natural', 'silent', 'x', 'm', 'v',
          ${json(policy)}, 1, 0, 's', 'u', now(),
          ${json(context.map((id) => ({ messageId: id, userId, text: "t", timestamp: 1 })))},
          now() + interval '1 day') returning id`;
      return Number(row!.id);
    }
    const memory = async (content: string, source: number | null) => {
      const [row] = await connection.client`insert into bot_memories
        (bot_id, content, scope_chat_id, source_chat_id, source_message_id)
        values (${botId}, ${content}, ${chatId}, ${chatId}, ${source}) returning id`;
      return Number(row!.id);
    };

    async function seedDerived() {
      const ids = await seed();
      await sample(101, [101]);
      await sample(102, [102, 101]);
      await sample(103, [103]);
      await sample(900, [900]);
      await memory("from ignored", 101);
      await memory("from open", 102);
      await memory("unknown source", null);
      const mixed = await memory("consolidated from both", 102);
      await connection.client`insert into memory_consolidation_evidence
        (bot_id, chat_id, action, memory_id, source_message_ids, participant_ids)
        values (${botId}, ${chatId}, 'add', ${mixed}, ${[ids.open, ids.ignored]}, ${[userId]})`;
      const [affinity] = await connection.client`insert into user_affinities (bot_id, telegram_id)
        values (${botId}, ${userId}) returning id`;
      for (const [source, text] of [
        [ids.ignored, "ignored note"],
        [ids.open, "open note"],
      ] as const) {
        await connection.client`insert into affinity_anchors
          (affinity_id, bot_id, telegram_id, kind, content, origin, source_chat_id, source_message_ids)
          values (${affinity!.id}, ${botId}, ${userId}, 'impression', ${text}, 'consolidator', ${chatId}, ${json([source])})`;
        await connection.client`insert into affinity_events
          (affinity_id, bot_id, telegram_id, origin, delta, score_before, score_after, reason, source_chat_id, source_message_ids)
          values (${affinity!.id}, ${botId}, ${userId}, 'consolidator', 1, 0, 1, ${text}, ${chatId}, ${json([source])})`;
      }
      for (const meta of [
        { chatId, messageId: 101 },
        { chatId, threadId: IGNORED, messageId: 555 },
        { chatId, messageId: 102 },
        { chatId: otherChatId, messageId: 101 },
      ])
        await connection.client`insert into bot_logs (bot_id, level, message, meta)
          values (${botId}, 'info', 'log', ${json(meta)})`;
      for (const [thread, status] of [
        [IGNORED, "completed"],
        [IGNORED, "transcribing"],
        [OPEN, "completed"],
      ] as const)
        await connection.client`insert into media_transcription_jobs
          (bot_id, chat_id, user_id, thread_id, config_revision, installation_revision, source_url, bvid, part,
           title, duration_seconds, provider_model, estimated_cost, status, expires_at)
          values (${botId}, ${chatId}, ${userId}, ${thread}, 1, 1, 'https://example.com', 'x', 1, 't', 1, 'm', 0,
            ${status}, now() + interval '1 day')`;
      await connection.client`insert into conversation_summaries
        (bot_id, chat_id, content, summarized_up_to_id, message_count)
        values (${botId}, ${chatId}, 'mixed summary', ${ids.openTool}, 1)`;
      return ids;
    }

    const expected = {
      counts: {
        messages: 2,
        summaries: 1,
        engagementSamples: 1,
        engagementContexts: 1,
        memories: 2,
        affinityNotes: 2,
        videoJobs: 1,
        logs: 2,
      },
      undetermined: { messages: 1, engagementSamples: 1, memories: 1 },
      activeVideoJobs: 1,
    };

    it("previews and removes exactly the chosen topic", async () => {
      await seedDerived();
      await ignore([IGNORED]);
      const cleanup = new IgnoredTopicCleanup(db);
      const scope = { botId, chatId, topicId: IGNORED };
      expect(await cleanup.preview(scope)).toEqual(expected);
      expect(await cleanup.run(scope)).toEqual(expected);

      const left = async (query: Promise<readonly Record<string, unknown>[]>) =>
        (await query).map((row) => Object.values(row)[0]).sort();
      const sqlc = connection.client;
      expect(
        await left(sqlc`select content from conversation_messages where bot_id = ${botId}`),
      ).toEqual([
        "fixture general",
        "fixture open",
        "fixture open tool",
        "fixture other group",
        "fixture untagged",
      ]);
      expect(await left(sqlc`select content from bot_memories where bot_id = ${botId}`)).toEqual([
        "from open",
        "unknown source",
      ]);
      expect(
        await sqlc`select message_id::int as id, context is null as empty from engagement_samples
          where bot_id = ${botId} order by message_id`,
      ).toEqual([
        { id: 102, empty: true },
        { id: 103, empty: false },
        { id: 900, empty: false },
      ]);
      expect(
        await left(sqlc`select content from affinity_anchors where bot_id = ${botId}`),
      ).toEqual(["open note"]);
      expect(
        await left(sqlc`select reason from affinity_events where bot_id = ${botId}`),
      ).not.toContain("ignored note");
      expect(await left(sqlc`select id from bot_logs where bot_id = ${botId}`)).toHaveLength(2);

      const again = await cleanup.run(scope);
      expect(Object.values(again.counts)).toEqual(Object.values(again.counts).map(() => 0));
    });

    it("refuses a topic that is not in the saved list", async () => {
      await seedDerived();
      await ignore([OPEN]);
      const cleanup = new IgnoredTopicCleanup(db);
      await expect(cleanup.run({ botId, chatId, topicId: IGNORED })).rejects.toBeInstanceOf(
        TopicNotIgnoredError,
      );
      const [row] = await db.execute<{ n: number }>(
        sql`select count(*)::int as n from conversation_messages where bot_id = ${botId}`,
      );
      expect(row!.n).toBe(7);
    });
  });
});
