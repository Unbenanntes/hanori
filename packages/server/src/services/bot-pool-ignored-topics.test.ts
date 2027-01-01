import type { Database } from "@cos-tool-bot/database";
import { IgnoredForumTopics, type ScheduledTaskPlan } from "@cos-tool-bot/shared";
import { describe, expect, it, vi } from "vitest";
import { encrypt } from "../utils/crypto.js";
import { BotManager } from "./bot-manager.js";
import { BotPool } from "./bot-pool.js";

vi.mock("../env.js", () => ({ env: { ENCRYPTION_KEY: "test-key" } }));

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
