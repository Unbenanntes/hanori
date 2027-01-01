import {
  DEFAULT_CONVERSATION_CONFIG,
  DEFAULT_ENGAGEMENT_POLICY,
  IgnoredForumTopics,
} from "@cos-tool-bot/shared";
import { Api } from "grammy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const telegramApi = vi.hoisted(() => {
  const requests: Array<{ method: string; body?: Record<string, unknown> }> = [];
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const method = new URL(input).pathname.split("/").pop()!;
    // Publishing the command menu belongs to the start of the Bot, not to a message.
    if (method !== "setMyCommands")
      requests.push({
        method,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
    const result = method.startsWith("send")
      ? { message_id: 1, date: 1_700_000_000, chat: { id: -100, type: "supergroup" }, text: "ok" }
      : true;
    return { json: async () => ({ ok: true, result }) };
  });
  return { fetch, requests };
});

vi.mock("grammy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("grammy")>();
  return {
    ...actual,
    Bot: class extends actual.Bot {
      constructor(token: string, options: Record<string, unknown> = {}) {
        super(token, { ...options, client: { fetch: telegramApi.fetch } });
      }
    },
  };
});

import { createBot, disposeBot } from "../index.js";
import {
  inheritIgnoredTopicSendGuard,
  installIgnoredTopicSendGuard,
  isIgnoredTopicUpdate,
} from "./ignored-topics.js";

const CHAT = -100;
const OWNER = 42;
const BOT_ID = 999;
const IGNORED = { is_topic_message: true, message_thread_id: 20 };
const OPEN = { is_topic_message: true, message_thread_id: 30 };

let updateId = 1;
function rawMessage(content: Record<string, unknown>): Record<string, unknown> {
  return {
    message_id: 5000 + updateId,
    date: Math.floor(Date.now() / 1000),
    chat: { id: CHAT, type: "supergroup", title: "Group", is_forum: true },
    from: { id: OWNER, is_bot: false, first_name: "User" },
    ...content,
  };
}
const update = (content: Record<string, unknown>, kind = "message") =>
  ({ update_id: updateId++, [kind]: rawMessage(content) }) as never;

const command = (text: string) => ({
  text,
  entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }],
});
const file = { file_id: "f", file_unique_id: "u" };

function setup(ids: number[], lookupMessageTopic = vi.fn(async () => undefined as never)) {
  const ignoredTopics = new IgnoredForumTopics({ [CHAT]: { ignoredTopicIds: ids } });
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const port = {
    observed: vi.fn(),
    onLog: vi.fn(),
    startTrace: vi.fn(() => "trace"),
    record: vi.fn(),
    getHistory: vi.fn(async () => ({ summary: null, messages: [] })),
    addMessage: vi.fn(async () => undefined),
    addMessages: vi.fn(async () => undefined),
    onEngagementSample: vi.fn(),
    onTokenUsage: vi.fn(),
    touchProfile: vi.fn(async () => ({ created: false, profileId: 1 })),
  };
  const conversation = {
    getHistory: port.getHistory,
    addMessage: port.addMessage,
    addMessages: port.addMessages,
    triggerCompression: vi.fn(),
    clearHistory: vi.fn(),
  };
  const bot = createBot({
    token: "test-token",
    botId: "bot-1",
    adminChatIds: [OWNER],
    logger: logger as never,
    ignoredTopics,
    lookupMessageTopic,
    onLog: port.onLog,
    onTokenUsage: port.onTokenUsage,
    runtimeDiagnostics: {
      startTrace: port.startTrace,
      record: port.record,
      bindRuntime: vi.fn(),
      query: vi.fn(),
    },
    telegramObservation: { onChatObserved: port.observed, onChatMigrationObserved: port.observed },
    conversation,
    aiReply: {
      conversation,
      conversationConfig: { ...DEFAULT_CONVERSATION_CONFIG, enabled: true },
      botId: "bot-1",
      apiKey: "test-key",
      baseURL: "https://model.example.test/v1",
      model: "model-a",
      systemPrompt: "test",
      triggerConfig: {
        replyToBot: true,
        mentionBot: true,
        triggerWords: ["hanori"],
        randomReplyPercent: 0,
        randomReplyCooldown: 0,
      },
      engagement: { ...DEFAULT_ENGAGEMENT_POLICY, mode: "active", apiKey: "jev-key" },
      onEngagementSample: port.onEngagementSample,
      groupOverrides: { [CHAT]: { chatId: CHAT, whitelisted: true } },
      memoryConfig: {
        enabled: true,
        maxSteps: 1,
        autoReadProfile: false,
        autoUpdateLastSeen: true,
        toolChoice: "auto",
      },
      memory: { touchProfile: port.touchProfile } as never,
    },
  });
  bot.botInfo = {
    id: BOT_ID,
    is_bot: true,
    first_name: "Hanori",
    username: "hanori_bot",
    can_join_groups: true,
    can_read_all_group_messages: true,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as never;
  const touched = () => [
    ...Object.entries({ ...port, ...logger }).flatMap(([name, spy]) =>
      spy.mock.calls.length ? [name] : [],
    ),
    ...telegramApi.requests.map((request) => request.method),
    ...(vi.mocked(globalThis.fetch).mock.calls.length ? ["network"] : []),
  ];
  return { bot, ignoredTopics, port, touched, lookupMessageTopic };
}

beforeEach(() => {
  telegramApi.requests.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 400 })),
  );
});
afterEach(() => vi.unstubAllGlobals());

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

describe("messages from an ignored topic", () => {
  const cases: Array<[string, Record<string, unknown>, string?]> = [
    ["text", { text: "private words" }],
    ["photo", { photo: [{ ...file, width: 1, height: 1 }], caption: "private words" }],
    ["voice", { voice: { ...file, duration: 1 } }],
    ["sticker", { sticker: { ...file, type: "regular", width: 1, height: 1 } }],
    ["command", command("/help")],
    ["mention", { text: "@hanori_bot hi", entities: [{ type: "mention", offset: 0, length: 11 }] }],
    ["trigger word", { text: "hanori, hello" }],
    [
      "reply to the Bot",
      { text: "why?", reply_to_message: rawMessage({ from: { id: BOT_ID, is_bot: true } }) },
    ],
    ["edit", { text: "private words", edit_date: 1_700_000_001 }, "edited_message"],
  ];

  it.each(cases)("drops %s without a trace", async (_name, content, kind) => {
    const { bot, touched } = setup([20]);
    await bot.handleUpdate(update({ ...content, ...IGNORED }, kind));
    await settle();
    expect(touched()).toEqual([]);
    await disposeBot(bot);
  });

  // The same updates elsewhere prove that the spies above would have noticed them.
  it.each(cases)("still handles %s in another topic", async (_name, content, kind) => {
    const { bot, touched } = setup([20]);
    await bot.handleUpdate(update({ ...content, ...OPEN }, kind));
    await vi.waitFor(() => expect(touched()).toContain("observed"));
    if (kind !== "edited_message") expect(touched()).toContain("startTrace");
    await disposeBot(bot);
  });

  it("reaches the storage and the outside services only from the open topic", async () => {
    const { bot, touched } = setup([20]);
    await bot.handleUpdate(update({ text: "hanori, hello", ...IGNORED }));
    await settle();
    expect(touched()).toEqual([]);
    await bot.handleUpdate(update({ text: "hanori, hello", ...OPEN }));
    await vi.waitFor(() => {
      expect(touched()).toEqual(
        expect.arrayContaining(["addMessage", "onEngagementSample", "network", "sendMessage"]),
      );
    });
    await disposeBot(bot);
  });

  it("drops a button press", async () => {
    const { bot, touched } = setup([20]);
    const press = (message: Record<string, unknown>) =>
      ({
        update_id: updateId++,
        callback_query: {
          id: "1",
          chat_instance: "1",
          data: "cos:c:unknown:0",
          from: { id: OWNER, is_bot: false, first_name: "User" },
          message,
        },
      }) as never;
    await bot.handleUpdate(press(rawMessage({ text: "card", ...IGNORED })));
    // Telegram reports an old message with date 0 and without its topic.
    await bot.handleUpdate(press({ chat: rawMessage({}).chat, message_id: 1, date: 0 }));
    expect(touched()).toEqual([]);
    await bot.handleUpdate(press(rawMessage({ text: "card", ...OPEN })));
    expect(touched()).toEqual(["onLog", "answerCallbackQuery"]);
    await disposeBot(bot);
  });

  it("applies a changed list without a restart", async () => {
    const { bot, ignoredTopics, touched } = setup([]);
    ignoredTopics.setGroup(CHAT, [20]);
    await bot.handleUpdate(update({ text: "hanori, hello", ...IGNORED }));
    await settle();
    expect(touched()).toEqual([]);
    await disposeBot(bot);
  });
});

describe("isIgnoredTopicUpdate", () => {
  const ignored = (ids: unknown, content: Record<string, unknown>) =>
    isIgnoredTopicUpdate(
      update(content),
      new IgnoredForumTopics({ [CHAT]: { ignoredTopicIds: ids } }),
    );

  it("recognises General by the missing topic marker", () => {
    expect(ignored([1], { text: "general" })).toBe(true);
    expect(ignored([20], { text: "general" })).toBe(false);
    expect(ignored([1], { text: "topic", ...OPEN })).toBe(false);
  });

  it("does not take a reply chain for a topic", () => {
    const reply = { text: "reply", message_thread_id: 20 };
    expect(ignored([20], reply)).toBe(false);
    // In a forum an unmarked message is in General, whatever thread its reply chain names.
    expect(ignored([1], reply)).toBe(true);
    const plainGroup = { id: CHAT, type: "supergroup", title: "Group" };
    expect(ignored([1, 20], { ...reply, chat: plainGroup })).toBe(false);
  });

  it("lets a group upgrade through, so that the settings can follow it", () => {
    expect(ignored([1], { migrate_to_chat_id: -200 })).toBe(false);
  });

  it("blocks the group when its list cannot be read", () => {
    expect(ignored("20", { text: "topic", ...OPEN })).toBe(true);
    expect(ignored("20", { text: "general" })).toBe(true);
  });
});

describe("quotes from another topic", () => {
  const quoting = (messageId: number | undefined) =>
    rawMessage({
      text: "look at this",
      ...OPEN,
      quote: { text: "quoted words", position: 0 },
      external_reply: {
        origin: { type: "user", date: 1, sender_user: { id: 7, is_bot: false, first_name: "A" } },
        chat: { id: CHAT, type: "supergroup", title: "Group" },
        ...(messageId === undefined ? {} : { message_id: messageId }),
      },
    });

  it.each([
    ["ignored", [20], 20, false],
    ["unknown", [20], undefined, false],
    ["readable", [20], 30, true],
    ["any, when the group ignores nothing", [], undefined, true],
  ] as const)("source topic %s", async (_name, ids, source, kept) => {
    const { bot, port } = setup(
      [...ids],
      vi.fn(async () => source as never),
    );
    const message = quoting(77);
    await bot.handleUpdate({ update_id: updateId++, message } as never);
    expect(Boolean(message["quote"])).toBe(kept);
    expect(Boolean(message["external_reply"])).toBe(kept);
    // The message itself belongs to a topic the Bot reads.
    expect(port.observed).toHaveBeenCalled();
    await disposeBot(bot);
  });

  it("drops the quote when the lookup fails or Telegram names no message", async () => {
    for (const messageId of [77, undefined]) {
      const { bot } = setup([20], vi.fn().mockRejectedValue(new Error("offline")));
      const message = quoting(messageId);
      await bot.handleUpdate({ update_id: updateId++, message } as never);
      expect(message["quote"]).toBeUndefined();
      await disposeBot(bot);
    }
  });
});

describe("sending into an ignored topic", () => {
  const api = () => new Api("test-token", { fetch: telegramApi.fetch as never });
  const topics = (ids: unknown) => new IgnoredForumTopics({ [CHAT]: { ignoredTopicIds: ids } });

  it("refuses messages, media, copies and forwards, and leaves other targets alone", async () => {
    const guarded = api();
    installIgnoredTopicSendGuard(guarded, topics([20]));
    const into = { message_thread_id: 20 };
    for (const send of [
      () => guarded.sendMessage(CHAT, "x", into),
      () => guarded.sendMessage(String(CHAT), "x", into),
      () => guarded.sendPhoto(CHAT, "file", into),
      () => guarded.sendMediaGroup(CHAT, [], into),
      () => guarded.copyMessage(CHAT, 1, 2, into),
      () => guarded.forwardMessage(CHAT, 1, 2, into),
    ])
      await expect(send()).rejects.toMatchObject({ error_code: 403 });
    await expect(guarded.sendChatAction(CHAT, "typing", into)).resolves.toBe(true);
    expect(telegramApi.requests).toEqual([]);

    await guarded.sendMessage(CHAT, "x", { message_thread_id: 30 });
    await guarded.sendMessage(CHAT, "x");
    await guarded.sendMessage(-200, "x", into);
    expect(telegramApi.requests).toHaveLength(3);
  });

  it("treats a message without a topic as General", async () => {
    const guarded = api();
    installIgnoredTopicSendGuard(guarded, topics([1]));
    await expect(guarded.sendMessage(CHAT, "x")).rejects.toMatchObject({ error_code: 403 });
    await guarded.sendMessage(CHAT, "x", { message_thread_id: 30 });
    expect(telegramApi.requests).toHaveLength(1);
  });

  it("sends nothing to a group whose list cannot be read", async () => {
    const guarded = api();
    installIgnoredTopicSendGuard(guarded, topics("20"));
    await expect(
      guarded.sendMessage(CHAT, "x", { reply_parameters: { message_id: 1 } }),
    ).rejects.toMatchObject({ error_code: 403 });
  });

  it("covers one-shot clients and the Bot's own client", async () => {
    const { bot } = setup([20]);
    const oneShot = api();
    inheritIgnoredTopicSendGuard(bot.api, oneShot);
    for (const client of [bot.api, oneShot])
      await expect(client.sendMessage(CHAT, "x", { message_thread_id: 20 })).rejects.toMatchObject({
        error_code: 403,
      });
    expect(telegramApi.requests).toEqual([]);
    await disposeBot(bot);
  });
});
