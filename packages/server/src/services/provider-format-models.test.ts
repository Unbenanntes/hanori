import type { Database } from "@cos-tool-bot/database";
import {
  DEFAULT_CONVERSATION_CONFIG,
  type AiConfigStored,
  type AiProviderFormat,
  type UsageGovernancePort,
} from "@cos-tool-bot/shared";
import type { Logger } from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrSummarizer } from "../harness/summary.js";
import { encrypt } from "../utils/crypto.js";
import { AffinityAiService } from "./affinity-ai-service.js";
import { AffinityCgService } from "./affinity-cg-service.js";
import type { AffinityStore } from "./affinity-store.js";
import { toAiConfigRuntime, type AiConfigRuntime } from "./ai-config-runtime.js";
import { compressConversation } from "./conversation-compressor.js";
import type { ConversationStore } from "./conversation-store.js";
import { MemoryConsolidator } from "./memory-consolidator.js";
import { SummaryRunner } from "./summary-runner.js";

const KEY = "test-encryption-key";
const API_KEY = "offline-key";
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as Logger;

vi.mock("./scoped-history.js", () => ({
  readScopedHistory: async () => ({
    messages: Array.from({ length: 10 }, (_, index) => ({
      userName: "User",
      content: `message ${index}`,
      meta: null,
    })),
    coverage: { scope: { since: "a", until: "b", threadId: null, limit: 10 }, returnedCount: 10 },
  }),
  readTopicHistory: vi.fn(),
}));

const FORMATS = {
  openai: {
    baseURL: "https://openai.invalid/v1",
    url: "https://openai.invalid/v1/chat/completions",
    header: ["authorization", `Bearer ${API_KEY}`],
    reply: {
      id: "offline",
      created: 1,
      model: "offline",
      choices: [{ index: 0, message: { role: "assistant", content: "{}" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    },
  },
  gemini: {
    baseURL: "https://gemini.invalid/v1beta",
    url: "https://gemini.invalid/v1beta/models/offline-model:generateContent",
    header: ["x-goog-api-key", API_KEY],
    reply: {
      candidates: [{ content: { role: "model", parts: [{ text: "{}" }] }, finishReason: "STOP" }],
    },
  },
  anthropic: {
    baseURL: "https://anthropic.invalid/v1",
    url: "https://anthropic.invalid/v1/messages",
    header: ["x-api-key", API_KEY],
    reply: {
      id: "msg_offline",
      type: "message",
      role: "assistant",
      model: "offline",
      content: [
        { type: "thinking", thinking: "private thoughts", signature: "sig" },
        { type: "text", text: "{}" },
      ],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  },
} as const satisfies Record<AiProviderFormat, unknown>;

function stored(providerFormat: AiProviderFormat): AiConfigStored {
  const { baseURL } = FORMATS[providerFormat];
  return {
    enabled: true,
    encryptedApiKey: null,
    baseURL,
    model: "offline-model",
    activeProviderId: "provider",
    activeModelId: "offline-model",
    providers: [
      {
        id: "provider",
        label: "Provider",
        encryptedApiKey: encrypt(API_KEY, KEY),
        baseURL,
        providerFormat,
        defaultModel: "offline-model",
      },
    ],
    systemPrompt: "",
    triggerConfig: {
      replyToBot: true,
      mentionBot: true,
      triggerWords: [],
      randomReplyPercent: 0,
      randomReplyCooldown: 60,
    },
    groupOverrides: {},
    affinityConfig: { enabled: true },
  } as unknown as AiConfigStored;
}

const user = { botId: "bot", telegramId: 1, chatId: 1 };

const CALLERS: Record<
  string,
  (format: AiProviderFormat, runtime: AiConfigRuntime) => Promise<unknown>
> = {
  "harness PR summary": (format) =>
    createPrSummarizer(async () => ({
      apiKey: API_KEY,
      baseURL: FORMATS[format].baseURL,
      defaultModel: "offline-model",
      providerFormat: format,
    }))({ title: "Title", body: null }),
  "affinity text": (_format, aiRuntime) =>
    new AffinityAiService({
      getRecord: async () => ({ transientState: "sulking", sulkingReason: null }),
    } as unknown as AffinityStore).maybeSootheSulking({ ...user, aiRuntime, messageText: "sorry" }),
  "affinity illustration": (_format, aiRuntime) => {
    const rows = { from: () => rows, where: () => rows, limit: async () => [] };
    return new AffinityCgService(
      { select: () => rows } as unknown as Database,
      {
        syncAndListCgs: async () => ({
          record: { anchors: [] },
          cgs: [{ id: 1, milestoneKey: "stage_close", status: "pending" }],
        }),
        claimCgForGeneration: async () => true,
        failCgGeneration: async () => undefined,
      } as unknown as AffinityStore,
      "/nonexistent",
      logger,
      { renderInternalImage: async () => Promise.reject(new Error("no renderer")) },
    )
      .generateForUser({
        ...user,
        aiRuntime,
        displayName: "User",
        isPrivate: true,
        milestoneKey: "stage_close",
        allowWhenDisabled: true,
      })
      .catch(() => undefined);
  },
  "conversation compression": (format) =>
    compressConversation({
      botId: "bot",
      chatId: 1,
      store: {
        getUncompactedMessageCount: async () => 99,
        getCompactionCandidate: async () => ({
          activeSummaryId: null,
          oldCursorId: 0,
          existingSummary: null,
          messages: [{ id: 1, role: "user", content: "hello", userName: "User" }],
          sourceMessageIds: [1],
          newCursorId: 1,
        }),
        commitCompaction: async () => true,
      } as unknown as ConversationStore,
      conversationConfig: { ...DEFAULT_CONVERSATION_CONFIG, summarizeThreshold: 1 },
      apiKey: API_KEY,
      baseURL: FORMATS[format].baseURL,
      model: "offline-model",
      providerFormat: format,
      logger,
      force: true,
    }),
  "memory consolidation": (format) =>
    (
      MemoryConsolidator as unknown as {
        generate: (
          config: AiConfigStored,
          prompt: string,
          key: string,
          signal: AbortSignal,
        ) => Promise<unknown>;
      }
    ).generate(stored(format), "prompt", KEY, new AbortController().signal),
  "chat summary": (format) => {
    const rows = {
      values: () => rows,
      returning: async () => [{ id: 1 }],
    };
    return new SummaryRunner(
      { insert: () => rows } as unknown as Database,
      logger,
      KEY,
      async () => stored(format),
      {
        reserve: async () => ({ allowed: true }),
        settle: async () => undefined,
        refund: async () => undefined,
      } as unknown as UsageGovernancePort,
    ).run({ botId: "bot", chatId: 1, mode: { kind: "default" }, trigger: "manual" } as never);
  },
};

const fetchMock = vi.fn<typeof globalThis.fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe.each(Object.keys(CALLERS))("%s", (name) => {
  it.each(Object.keys(FORMATS) as AiProviderFormat[])("speaks the %s format", async (format) => {
    const expected = FORMATS[format];
    fetchMock.mockImplementation(async () => Response.json(expected.reply));
    const output = await CALLERS[name]!(format, toAiConfigRuntime(stored(format), KEY)!);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(expected.url);
    const headers = new Headers(init?.headers);
    expect(headers.get(expected.header[0])).toBe(expected.header[1]);
    expect(JSON.stringify(output) ?? "").not.toContain("private thoughts");
  });
});
