import type { Database } from "@cos-tool-bot/database";
import {
  IgnoredForumTopics,
  type ScheduledTaskPlan,
  type ScheduledTaskTopicRead,
  type ScheduledTaskTopics,
} from "@cos-tool-bot/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encrypt } from "../utils/crypto.js";
import { BotManager } from "./bot-manager.js";
import { BotPool } from "./bot-pool.js";

vi.mock("../env.js", () => ({ env: { ENCRYPTION_KEY: "test-key" } }));
const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  runtime: vi.fn(),
  readTopics: vi.fn(),
  readSource: vi.fn(),
}));
vi.mock("@cos-tool-bot/bot", async (original) => ({
  ...(await original<typeof import("@cos-tool-bot/bot")>()),
  executeScheduledTaskWithBotConfig: mocks.execute,
}));
vi.mock("./ai-config-runtime.js", async (original) => ({
  ...(await original<typeof import("./ai-config-runtime.js")>()),
  toAiConfigRuntime: mocks.runtime,
}));
vi.mock("./bot-runtime/ai-reply.js", async (original) => ({
  ...(await original<typeof import("./bot-runtime/ai-reply.js")>()),
  assembleAiReply: async () => ({ aiReply: {} }),
}));
vi.mock("./scoped-history.js", () => ({
  readTopicHistory: mocks.readTopics,
  readScopedHistory: mocks.readSource,
}));

const BOT = "00000000-0000-4000-8000-000000000001";
const CHAT = -1001;

function setup(ids: number[]) {
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [
            { id: BOT, encryptedToken: encrypt("token", "test-key"), aiConfig: null },
          ],
        }),
      }),
    }),
  } as unknown as Database;
  const pool = new BotPool(
    db,
    { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    { listActive: () => [] } as never,
  );
  const ignoredTopics = new IgnoredForumTopics({ [CHAT]: { ignoredTopicIds: ids } });
  const manager = Object.create(BotManager.prototype, {
    botConfig: { value: { ignoredTopics } },
    status: { value: "running" },
  }) as BotManager;
  const fireTimer = vi.fn(async () => true);
  const internals = pool as unknown as {
    managers: Map<string, unknown>;
    botTimerHandlers: Map<string, unknown>;
    fireRssDigest(botId: string, chatId: number, text: string): Promise<boolean>;
  };
  internals.managers.set(BOT, manager);
  internals.botTimerHandlers.set(BOT, { fireTimer, cancelPendingTimer: vi.fn() });
  return { pool, internals, ignoredTopics, fireTimer };
}

describe("BotPool with ignored topics", () => {
  const plan = (threadId: number | undefined, kind: "chat" | "none"): ScheduledTaskPlan => ({
    name: "Summary",
    instructions: "Summarize",
    dataScope: { kind },
    destination: { chatId: CHAT, ...(threadId ? { threadId } : {}) },
    schedule: { kind: "once", at: "2026-11-12T00:00:00Z", timezone: "UTC" },
    agent: {},
  });
  const run = (ids: number[], source: number | null, value: ScheduledTaskPlan) =>
    setup(ids).pool.runScheduledTask(
      { botId: BOT, chatId: CHAT, threadId: source, approvedByUserId: 42 } as never,
      value,
      {} as never,
    );

  it.each([
    ["its destination", [20], 30, plan(20, "none")],
    ["its source", [20], 20, plan(30, "chat")],
    ["General as its destination", [1], 30, plan(undefined, "none")],
    ["General as its source", [1], null, plan(30, "chat")],
  ] as const)("does not run a task with an ignored topic as %s", async (_name, ids, source, p) => {
    await expect(run([...ids], source, p)).rejects.toThrow("话题已在群组设置中忽略");
  });

  it("gets past the check when only unrelated topics are ignored", async () => {
    await expect(run([40], 20, plan(30, "chat"))).rejects.toThrow("AI configuration");
    // Without a history scope the source topic is not read.
    await expect(run([20], 20, plan(30, "none"))).rejects.toThrow("AI configuration");
  });

  describe("a task that reads several topics", () => {
    beforeEach(() => {
      vi.clearAllMocks();
      mocks.runtime.mockReturnValue({ config: {}, providers: [] });
      mocks.execute.mockResolvedValue({ output: "done", agent: {} });
      mocks.readTopics.mockImplementation(async (_db, { topics }) => {
        const read = topics === "all" ? [{ id: 30 }] : topics;
        const coverage = read.map(({ id }: { id: number }) => ({
          topicId: id,
          label: `话题 ${id}`,
          returnedCount: 2,
          truncated: false,
        }));
        return { topics: coverage, messages: [], coverage: { complete: true, topics: coverage } };
      });
    });
    const multi = (topics: ScheduledTaskTopics): ScheduledTaskPlan => {
      const value = plan(40, "chat");
      return { ...value, dataScope: { ...value.dataScope, topics } };
    };
    const items = [{ id: 20, name: "News" }, { id: 30 }];
    async function start(
      ids: number[],
      topics: ScheduledTaskTopics,
      summarize?: ReturnType<typeof vi.fn>,
    ) {
      const { pool, ignoredTopics } = setup(ids);
      if (summarize)
        (pool as unknown as { services: Record<string, unknown> }).services.summaryService = {
          summarize,
        };
      const onTopicReads = vi.fn<(reads: ScheduledTaskTopicRead[]) => void>();
      const running = pool.runScheduledTask(
        { botId: BOT, chatId: CHAT, threadId: 20, approvedByUserId: 42 } as never,
        multi(topics),
        { onTopicReads } as never,
      );
      return { running, onTopicReads, ignoredTopics };
    }

    it("skips a topic ignored after approval and records it", async () => {
      // The ignored topic is also where the task was created, which must not stop it.
      const { running, onTopicReads } = await start([20], { mode: "selected", items });
      await running;
      const input = mocks.execute.mock.calls[0]![0];
      expect(input.plan.dataScope.topics).toEqual({ mode: "selected", items: [{ id: 30 }] });
      expect(onTopicReads).toHaveBeenLastCalledWith([
        { id: 20, name: "News", ignored: true },
        { id: 30 },
      ]);
      await input.readTaskHistory();
      expect(mocks.readTopics.mock.calls[0]![1]).toEqual({
        botId: BOT,
        chatId: CHAT,
        topics: [{ id: 30 }],
      });
      expect(onTopicReads).toHaveBeenLastCalledWith([
        { id: 30, returnedCount: 2, truncated: false },
        { id: 20, name: "News", ignored: true },
      ]);
    });

    it("applies settings saved while the task is already running", async () => {
      const { running, ignoredTopics } = await start([], { mode: "selected", items });
      await running;
      ignoredTopics.setGroup(CHAT, [30]);
      await mocks.execute.mock.calls[0]![0].readTaskHistory();
      expect(mocks.readTopics.mock.calls[0]![1].topics).toEqual([items[0]]);
    });

    it("never mentions an ignored topic for a task that reads all topics", async () => {
      const { running, onTopicReads } = await start([20], { mode: "all" });
      await running;
      const input = mocks.execute.mock.calls[0]![0];
      expect(input.plan.dataScope.topics).toEqual({ mode: "all" });
      await input.readTaskHistory();
      expect(mocks.readTopics.mock.calls[0]![1].topics).toBe("all");
      expect(onTopicReads.mock.calls).toEqual([
        [[]],
        [[{ id: 30, returnedCount: 2, truncated: false }]],
      ]);
    });

    it("gives the summary the same topics and records its counts", async () => {
      const summarize = vi.fn(async () => ({
        ok: true,
        coverage: {
          topics: [{ topicId: 30, label: "话题 30", returnedCount: 9, truncated: true }],
        },
      }));
      const { running, onTopicReads } = await start([20], { mode: "selected", items }, summarize);
      await running;
      await mocks.execute.mock.calls[0]![0].summarizeTaskHistory();
      expect(summarize).toHaveBeenCalledWith(
        expect.objectContaining({ approvedTopics: [{ id: 30 }] }),
      );
      expect(onTopicReads.mock.calls.at(-1)![0][0]).toEqual({
        id: 30,
        returnedCount: 9,
        truncated: true,
      });
    });

    it("does not run when every selected topic is ignored", async () => {
      const { running } = await start([20, 30], { mode: "selected", items });
      await expect(running).rejects.toThrow("话题都已在群组设置中忽略");
      expect(mocks.execute).not.toHaveBeenCalled();
    });

    it.each<ScheduledTaskTopics>([{ mode: "all" }, { mode: "selected", items }])(
      "does not run with settings it cannot read ($mode)",
      async (topics) => {
        const { running } = await start(["broken"] as never, topics);
        // The destination check already stops it; nothing may be read either way.
        await expect(running).rejects.toThrow("忽略");
        expect(mocks.execute).not.toHaveBeenCalled();
      },
    );

    it("keeps reading only the source topic without a topic scope", async () => {
      await run([], 20, plan(30, "chat"));
      await mocks.execute.mock.calls[0]![0].readTaskHistory();
      expect(mocks.readTopics).not.toHaveBeenCalled();
      expect(mocks.readSource.mock.calls[0]![1]).toMatchObject({ chatId: CHAT, threadId: 20 });
    });
  });

  it("holds back digests and timers that could only land in an ignored General topic", async () => {
    const { pool, internals, fireTimer } = setup([1]);
    expect(await internals.fireRssDigest(BOT, CHAT, "news")).toBe(false);
    await pool.fireRecoveredTimer("timer", BOT, CHAT, { reason: "x", userId: 42 });
    expect(fireTimer).not.toHaveBeenCalled();
    expect(await internals.fireRssDigest(BOT, -2002, "news")).toBe(true);
    await pool.fireRecoveredTimer("timer", BOT, 42, { reason: "x", userId: 42 });
    expect(fireTimer).toHaveBeenCalledTimes(2);
  });

  it("applies a saved list to the running Bot", () => {
    const { pool, ignoredTopics } = setup([]);
    pool.applyIgnoredTopics(BOT, {
      [CHAT]: { chatId: CHAT, whitelisted: true, ignoredTopicIds: [20] },
    });
    expect(ignoredTopics.ignores(CHAT, 20)).toBe(true);
  });
});
