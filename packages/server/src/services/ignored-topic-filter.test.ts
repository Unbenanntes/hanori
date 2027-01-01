import type { Database } from "@cos-tool-bot/database";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it, vi } from "vitest";
import { ConversationStore } from "./conversation-store.js";
import { backfillMissingEmbeddings } from "./embedding-backfill.js";
import { lockConsolidationInputs, MemoryConsolidator } from "./memory-consolidator.js";
import { QuoteSourceStore } from "./quote-source-store.js";
import { readScopedHistory, readTopicHistory } from "./scoped-history.js";

const BOT = "00000000-0000-4000-8000-000000000001";
const window = { since: new Date(0), until: new Date(1), limit: 10 };
type Run = (db: Database) => Promise<unknown>;
const store = (db: Database) => new ConversationStore(db);

/** The behaviour is covered on PostgreSQL; this keeps CI from losing the filter on any reader. */
describe("queries that read history", () => {
  const readers: Array<[string, Run]> = [
    ["context", (db) => store(db).getHistory(BOT, -100, 10)],
    ["context with a token budget", (db) => store(db).getHistory(BOT, -100, 10, 1000)],
    ["cross-chat context", (db) => store(db).getRecentUserMessagesAcrossChats(BOT, 1, 1, 10)],
    ["keyword search", (db) => store(db).searchMessages(BOT, { query: "x" })],
    [
      "semantic search",
      (db) => store(db).searchMessages(BOT, { query: "x", queryEmbedding: [0.1] }),
    ],
    ["panel message page", (db) => store(db).getConversationMessages(BOT, -100, 1, 10)],
    ["panel conversation list", (db) => store(db).getConversationList(BOT, 1, 10)],
    ["compaction batch", (db) => store(db).getCompactionCandidate(BOT, -100, 0)],
    ["compaction trigger", (db) => store(db).getUncompactedMessageCount(BOT, -100)],
    [
      "summaries",
      (db) => readScopedHistory(db, { botId: BOT, chatId: -100, threadId: 20 }, window),
    ],
    [
      "task history of several topics",
      (db) => readTopicHistory(db, { botId: BOT, chatId: -100, topics: "all" }, window),
    ],
    [
      "memory consolidation",
      (db) =>
        new MemoryConsolidator(
          db,
          { info: vi.fn() } as never,
          "",
          {} as never,
          {} as never,
        ).previewHistoricalBatches(BOT),
    ],
    [
      "memory consolidation before its write",
      (db) => lockConsolidationInputs(db as never, BOT, [1], [1]),
    ],
    [
      "embedding backfill",
      (db) =>
        backfillMissingEmbeddings(db, BOT, "messages", { generateEmbeddings: vi.fn() } as never),
    ],
    [
      "quotes",
      (db) => new QuoteSourceStore(db).forBot(BOT).getQuoteSources(-100, 20, { ids: [1] }),
    ],
    [
      "quote reply targets",
      (db) => new QuoteSourceStore(db).forBot(BOT).getQuoteReplyTargets!(-100, 20, [1]),
    ],
  ];

  it.each(readers)("%s leaves ignored topics out", async (_name, run) => {
    const queries: string[] = [];
    const db = drizzle(async (query) => {
      queries.push(query);
      return { rows: [] };
    });
    // The proxy returns no rows, so a reader may stop early; its queries are what counts here.
    await run(db as unknown as Database).catch(() => undefined);
    // Compaction also looks up the ID of the oldest unfinished turn, which reads no content.
    const reads = queries.filter(
      (query) => query.includes('from "conversation_messages"') && !query.includes("= 'pending')"),
    );
    expect(reads.length).toBeGreaterThan(0);
    for (const query of reads) expect(query).toContain("ignoredTopicIds");
  });
});
