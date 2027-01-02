import type { Message } from "grammy/types";
import type { BotLogEntry, ConversationCallbacks } from "@cos-tool-bot/shared";
import type { Api } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotContext } from "../context.js";
import { createOfflineAnthropic, cacheMarkers } from "../utils/anthropic-test-helpers.js";
import { createAiReplyHandler, type AiReplyConfig } from "./ai-reply.js";

const API_KEY = "offline-secret-key";

function message(messageId: number, text: string) {
  return {
    message_id: messageId,
    date: 0,
    chat: { id: 123, type: "private" },
    text,
  } as Message.TextMessage;
}

function createContext() {
  const sent: string[] = [];
  const record = (id: number) => async (text: string) => {
    sent.push(text);
    return message(id, text);
  };
  const ctx = {
    update: { update_id: 1 },
    message: { message_id: 7, text: "hello" },
    chat: { id: 123, type: "private" },
    from: { id: 123, is_bot: false, first_name: "Tester" },
    me: { id: 999, is_bot: true, first_name: "Test Bot", username: "test_bot" },
    api: {
      sendChatAction: vi.fn().mockResolvedValue(true),
      sendRichMessageDraft: vi.fn(async (...args: unknown[]) => {
        sent.push(JSON.stringify(args));
        return true;
      }),
      sendMessage: vi.fn(async (_chat: number, text: string) => record(33)(text)),
      getChat: vi.fn().mockResolvedValue({ id: 123, type: "private", first_name: "Tester" }),
      getChatMemberCount: vi.fn().mockResolvedValue(2),
    } as unknown as Api,
    replyWithChatAction: vi.fn().mockResolvedValue(true),
    wait: vi.fn(record(23)),
    replyWithMarkdownStream: vi.fn(async (stream: AsyncIterable<string>) => {
      let text = "";
      for await (const chunk of stream) text += chunk;
      return record(20)(text);
    }),
    deleteWaiting: vi.fn(async () => undefined),
    resolveWait: vi.fn(record(21)),
    directlyReply: vi.fn(record(22)),
  } as unknown as BotContext;
  return { ctx, sent };
}

const BEDROCK_URL = "https://bedrock-runtime.eu-central-1.amazonaws.com/anthropic/v1";

function createHandler(replyMode: "stream" | "segment") {
  const logs: BotLogEntry[] = [];
  const addMessages = vi.fn().mockResolvedValue([]);
  const onTokenUsage = vi.fn();
  const config: AiReplyConfig = {
    botId: "bot-1",
    apiKey: API_KEY,
    baseURL: BEDROCK_URL,
    providerFormat: "anthropic",
    model: "eu.anthropic.claude-haiku-5-5",
    systemPrompt: "You are helpful.",
    triggerConfig: {
      replyToBot: true,
      mentionBot: true,
      triggerWords: [],
      randomReplyPercent: 0,
      randomReplyCooldown: 60,
    },
    groupOverrides: {},
    adminChatIds: [123],
    messageConfig: {
      replyMode,
      richMessageEnabled: false,
      autoSplitThreshold: 0,
      splitDelayMs: 0,
    },
    token: "test-token",
    onLog: (entry) => void logs.push(entry),
    onTokenUsage,
    conversation: {
      getHistory: vi.fn().mockResolvedValue({ summary: null, messages: [] }),
      addMessage: vi.fn(),
      addMessages,
      triggerCompression: vi.fn(),
      clearHistory: vi.fn(),
    } as unknown as ConversationCallbacks,
  };
  return { runtime: createAiReplyHandler(config), logs, addMessages, onTokenUsage };
}

afterEach(() => vi.unstubAllGlobals());

describe("replies from a native Anthropic provider", () => {
  it.each(["stream", "segment"] as const)(
    "keeps thinking out of the %s reply, the logs and the saved history",
    async (replyMode) => {
      const { fetch, requests } = createOfflineAnthropic([
        {
          content: [
            { type: "thinking", thinking: "hidden-thought-1", signature: "sig-1" },
            { type: "tool_use", id: "toolu_1", name: "get_chat_info", input: {} },
          ],
          usage: { input_tokens: 10, cache_creation_input_tokens: 2_000 },
        },
        {
          content: [
            { type: "thinking", thinking: "hidden-thought-2", signature: "sig-2" },
            { type: "text", text: "Visible answer" },
          ],
          usage: { input_tokens: 20, cache_read_input_tokens: 2_000 },
        },
      ]);
      vi.stubGlobal("fetch", fetch);
      const { ctx, sent } = createContext();
      const { runtime, logs, addMessages, onTokenUsage } = createHandler(replyMode);
      try {
        await runtime.handler(ctx, vi.fn());
        await vi.waitFor(() => expect(addMessages).toHaveBeenCalled());
      } finally {
        await runtime.destroy();
      }

      expect(sent.join("\n")).toContain("Visible answer");
      const visible = JSON.stringify([sent, logs, addMessages.mock.calls]);
      expect(visible).not.toMatch(/hidden-thought|sig-[12]/);
      expect(visible).not.toContain(API_KEY);

      expect(requests.map((request) => request.url)).toEqual([
        `${BEDROCK_URL}/messages`,
        `${BEDROCK_URL}/messages`,
      ]);
      const [first, second] = requests.map((request) => request.body);
      expect(second!.tools).toEqual(first!.tools);
      expect(second!.system).toEqual(first!.system);
      expect(cacheMarkers(second)).toHaveLength(2);
      expect(JSON.stringify(second!.messages)).toContain("sig-1");
      expect(onTokenUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          promptTokens: 4_030,
          cacheReadTokens: 2_000,
          cacheWriteTokens: 2_000,
        }),
      );
    },
  );

  it("does not log or show the key when the provider rejects the request", async () => {
    const { fetch } = createOfflineAnthropic([
      Response.json(
        {
          type: "error",
          error: { type: "authentication_error", message: `invalid x-api-key: ${API_KEY}` },
        },
        { status: 401 },
      ),
    ]);
    vi.stubGlobal("fetch", fetch);
    const { ctx, sent } = createContext();
    const { runtime, logs } = createHandler("segment");
    try {
      await Promise.resolve(runtime.handler(ctx, vi.fn())).catch(() => undefined);
      await vi.waitFor(() => expect(sent.join()).toContain("AI 回复时出错"));
    } finally {
      await runtime.destroy();
    }
    expect(sent.join("\n")).not.toContain(API_KEY);
    expect(
      JSON.stringify(logs, (_key, value: unknown) =>
        value instanceof Error ? { ...value, message: value.message, stack: value.stack } : value,
      ),
    ).not.toContain(API_KEY);
  });
});
