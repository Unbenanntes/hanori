import type {
  ScheduledTaskActor,
  ScheduledTaskPlan,
  ScheduledTaskPort,
  ScheduledTaskTopics,
} from "@cos-tool-bot/shared";
import type { Api } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { createScheduledTaskTools } from "./scheduled-tasks.js";

const actor: ScheduledTaskActor = {
  botId: "bot",
  chatId: -1001234567890,
  threadId: 7,
  userId: 2,
  isAdmin: false,
};
const plan = {
  name: "Digest",
  instructions: "Summarize",
  dataScope: { kind: "chat" as const },
  destination: { chatId: actor.chatId },
  schedule: { kind: "once" as const, at: "2030-01-01T00:00:00Z", timezone: "UTC" },
  agent: {},
};

function setup(options: { username?: string; previous?: ScheduledTaskTopics } = {}) {
  const propose = vi.fn(async (_actor: unknown, saved: ScheduledTaskPlan, _taskId?: string) => ({
    id: "task",
    chatId: actor.chatId,
    threadId: 7,
    pendingPlan: saved,
    pendingVersion: 1,
  }));
  const api = {
    getChat: vi.fn(async () => ({ type: "supergroup", username: options.username })),
    sendMessage: vi.fn(async () => ({ message_id: 9 })),
  };
  const port = {
    propose,
    bindConfirmation: vi.fn(),
    get: vi.fn(async () => ({
      pendingPlan: null,
      activePlan: { ...plan, dataScope: { kind: "chat", topics: options.previous } },
    })),
  };
  const tool = createScheduledTaskTools({
    api: api as unknown as Api,
    port: port as unknown as ScheduledTaskPort,
    getActor: () => actor,
  }).propose_scheduled_task;
  const run = async (topics?: unknown, extra: object = {}) => {
    const schema = tool.inputSchema as unknown as {
      validate(input: unknown): Promise<{ success: boolean; value?: unknown; error?: Error }>;
    };
    const parsed = await schema.validate({
      ...plan,
      dataScope: { ...plan.dataScope, ...(topics ? { topics } : {}) },
      ...extra,
    });
    if (!parsed.success) throw parsed.error;
    await tool.execute!(parsed.value as never, { toolCallId: "call", messages: [] });
    return propose.mock.calls[0]![1].dataScope;
  };
  return { run, api, propose };
}
const selected = (...items: object[]) => ({ mode: "selected", items });

describe("propose_scheduled_task topics", () => {
  it("adds nothing to a plan for the current topic", async () => {
    expect(await setup().run()).toEqual({ kind: "chat" });
    expect(await setup().run({ mode: "source" })).toEqual({ kind: "chat" });
  });

  it("accepts IDs, plain numbers and links, and keeps only names a person gave", async () => {
    const { run, api } = setup();
    const scope = await run(
      selected(
        { id: "30", name: " News " },
        { id: 31 },
        { id: "https://t.me/c/1234567890/32/900" },
        { id: "30" },
      ),
    );
    expect(scope.topics).toEqual(selected({ id: 30, name: "News" }, { id: 31 }, { id: 32 }));
    expect(api.getChat).not.toHaveBeenCalled();
  });

  it("stores a request for all topics", async () => {
    expect((await setup().run({ mode: "all" })).topics).toEqual({ mode: "all" });
  });

  it("checks public links against the username of this group", async () => {
    const link = { id: "https://t.me/example_group/30/5" };
    const scope = await setup({ username: "Example_Group" }).run(selected(link));
    expect(scope.topics).toEqual(selected({ id: 30 }));
    await expect(setup({ username: "another_group" }).run(selected(link))).rejects.toThrow(
      "不属于当前群",
    );
    await expect(setup().run(selected(link))).rejects.toThrow("不属于当前群");
  });

  it.each([
    ["another group's link", "https://t.me/c/999/30/5", "不属于当前群"],
    ["a topic name", "News", "无法识别"],
    ["a link that may be a message", "https://t.me/c/1234567890/30", "无法区分"],
  ])("rejects %s without creating a proposal", async (_name, id, message) => {
    const { run, propose } = setup();
    await expect(run(selected({ id }))).rejects.toThrow(message);
    expect(propose).not.toHaveBeenCalled();
  });

  it("needs at least one selected topic", async () => {
    await expect(setup().run({ mode: "selected" })).rejects.toThrow("至少");
  });

  describe("when editing", () => {
    const previous: ScheduledTaskTopics = { mode: "selected", items: [{ id: 30, name: "News" }] };
    const edit = { task_id: "task" };

    it("keeps the approved topics when the edit does not mention them", async () => {
      expect((await setup({ previous }).run(undefined, edit)).topics).toEqual(previous);
    });
    it("keeps known names and changes the scope when asked to", async () => {
      const scope = await setup({ previous }).run(selected({ id: "30" }, { id: "31" }), edit);
      expect(scope.topics).toEqual(selected({ id: 30, name: "News" }, { id: 31 }));
      expect(await setup({ previous }).run({ mode: "source" }, edit)).toEqual({ kind: "chat" });
    });
    it("drops topics from a plan that no longer reads history", async () => {
      const scope = await setup({ previous }).run(undefined, {
        ...edit,
        dataScope: { kind: "none" },
      });
      expect(scope).toEqual({ kind: "none" });
    });
  });
});
