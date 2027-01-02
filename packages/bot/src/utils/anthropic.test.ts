import type { ModelEntry } from "@cos-tool-bot/shared";
import { APICallError, generateText, stepCountIs, streamText, tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createCachedAnthropic } from "./anthropic.js";
import { cacheMarkers, createOfflineAnthropic } from "./anthropic-test-helpers.js";
import { extractCacheTokenUsage } from "./cache-usage.js";
import { buildModelProviderOptions } from "./model-options.js";

const BASE_URL = "https://api.anthropic.com/v1/";
const BEDROCK_URL = "https://bedrock-runtime.eu-central-1.amazonaws.com/anthropic/v1";
const SONNET = "claude-sonnet-5-6";
const HAIKU = "claude-haiku-5-5";
const ok = { content: [{ type: "text" as const, text: "ok" }] };

const tools = {
  lookup: tool({
    description: "Look something up",
    inputSchema: z.object({ q: z.string() }),
    execute: async ({ q }) => `result for ${q}`,
  }),
  search: tool({
    description: "Search",
    inputSchema: z.object({ q: z.string() }),
    execute: async ({ q }) => `found ${q}`,
  }),
};

function model(fetch: typeof globalThis.fetch, modelId = SONNET, baseURL = BASE_URL) {
  return createCachedAnthropic({ baseURL, apiKey: "offline-key", fetch })(modelId);
}

describe("native Anthropic requests", () => {
  it("authenticates with x-api-key and caches only the last tool and the first system prompt", async () => {
    const { fetch, requests } = createOfflineAnthropic([ok]);
    const result = await generateText({
      model: model(fetch),
      tools,
      messages: [
        { role: "system", content: "static prompt" },
        { role: "user", content: "history" },
        { role: "assistant", content: "earlier reply" },
        { role: "user", content: "now" },
      ],
    });

    expect(result.text).toBe("ok");
    const [request] = requests;
    expect(request!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(request!.headers.get("x-api-key")).toBe("offline-key");
    expect(request!.headers.get("authorization")).toBeNull();
    expect(request!.body.tools!.map((item) => item["name"])).toEqual(["lookup", "search"]);
    expect(request!.body.tools![1]!["cache_control"]).toEqual({ type: "ephemeral" });
    expect(request!.body.system![0]!["cache_control"]).toEqual({ type: "ephemeral" });
    expect(cacheMarkers(request!.body).sort()).toEqual(["system.0", "tools.1"]);
  });

  it("does not ask for eager tool input streaming", async () => {
    const { fetch, requests } = createOfflineAnthropic([ok]);
    const result = streamText({ model: model(fetch), tools, system: "static", prompt: "hi" });
    expect(await result.text).toBe("ok");
    expect(requests[0]!.body.stream).toBe(true);
    expect(requests[0]!.body.tools).toHaveLength(2);
    expect(JSON.stringify(requests[0]!.body)).not.toContain("eager_input_streaming");
  });

  it("works without tools or a system prompt", async () => {
    const { fetch, requests } = createOfflineAnthropic([ok]);
    expect((await generateText({ model: model(fetch), prompt: "hi" })).text).toBe("ok");
    expect(requests[0]!.body.tools).toBeUndefined();
    expect(requests[0]!.body.system).toBeUndefined();
    expect(cacheMarkers(requests[0]!.body)).toEqual([]);
  });

  it("caps output at 16384 tokens unless a limit is set", async () => {
    const { fetch, requests } = createOfflineAnthropic([ok, ok]);
    await generateText({ model: model(fetch), prompt: "hi" });
    await generateText({ model: model(fetch), prompt: "hi", maxOutputTokens: 900 });
    expect(requests.map((request) => request.body.max_tokens)).toEqual([16_384, 900]);
  });

  it("sends images as data", async () => {
    const { fetch, requests } = createOfflineAnthropic([ok]);
    await generateText({
      model: model(fetch),
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this" },
            { type: "image", image: Buffer.from("pixels"), mediaType: "image/png" },
          ],
        },
      ],
    });
    expect(requests[0]!.body.messages[0]!.content[1]).toEqual({
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: Buffer.from("pixels").toString("base64"),
      },
    });
  });

  it("replaces tool call ID characters that Anthropic rejects, on both sides of the pair", async () => {
    const { fetch, requests } = createOfflineAnthropic([ok]);
    await generateText({
      model: model(fetch),
      tools,
      messages: [
        { role: "user", content: "look" },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "functions.lookup:0",
              toolName: "lookup",
              input: { q: "a" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "functions.lookup:0",
              toolName: "lookup",
              output: { type: "text", value: "done" },
            },
          ],
        },
      ],
    });
    const { messages } = requests[0]!.body;
    expect(messages[1]!.content[0]!["id"]).toBe("functions_lookup_0");
    expect(messages[2]!.content[0]!["tool_use_id"]).toBe("functions_lookup_0");
  });

  it("does not put the key into a failed request's error", async () => {
    const { fetch } = createOfflineAnthropic([
      Response.json(
        { type: "error", error: { type: "invalid_request_error", message: "bad request" } },
        { status: 400 },
      ),
    ]);
    const error = await generateText({ model: model(fetch), prompt: "hi", maxRetries: 0 }).catch(
      (reason: unknown) => reason,
    );
    expect(APICallError.isInstance(error)).toBe(true);
    const failure = error as APICallError;
    expect(
      JSON.stringify([{ ...failure }, failure.message, failure.stack, failure.responseHeaders]),
    ).not.toContain("offline-key");
  });

  it("removes a key that the service repeats in its error", async () => {
    const { fetch } = createOfflineAnthropic([
      Response.json(
        {
          type: "error",
          error: { type: "authentication_error", message: "invalid x-api-key: offline-key" },
        },
        { status: 401, headers: { "request-id": "req_1" } },
      ),
    ]);
    const error = await generateText({ model: model(fetch), prompt: "hi", maxRetries: 0 }).catch(
      (reason: unknown) => reason,
    );
    const failure = error as APICallError;
    expect(failure.statusCode).toBe(401);
    expect(failure.message).toBe("invalid x-api-key: [REDACTED]");
    expect(failure.responseHeaders?.["request-id"]).toBe("req_1");
    expect(JSON.stringify([{ ...failure }, failure.stack])).not.toContain("offline-key");
  });

  it("does not quote a key that cannot be sent", async () => {
    const { fetch, requests } = createOfflineAnthropic([ok]);
    const broken = createCachedAnthropic({
      baseURL: BEDROCK_URL,
      apiKey: "offline-key\nsecond-line",
      fetch,
    })(HAIKU);
    const error = await generateText({ model: broken, prompt: "hi" }).catch(
      (reason: unknown) => reason,
    );
    expect(String(error)).toContain("invalid character");
    expect(`${String(error)}${(error as Error).stack}`).not.toContain("offline-key");
    expect(requests).toHaveLength(0);
  });

  it.each([
    "global.anthropic.claude-sonnet-4-6",
    "global.anthropic.claude-haiku-4-5-20251001-v1:0",
    "eu.anthropic.claude-haiku-5-5",
    "global.anthropic.claude-haiku-5-5",
    "global.anthropic.claude-sonnet-5-6",
  ])("calls Amazon Bedrock's Messages endpoint with %s", async (modelId) => {
    const { fetch, requests } = createOfflineAnthropic([ok]);
    const result = streamText({
      model: model(fetch, modelId, BEDROCK_URL),
      tools,
      system: "static",
      prompt: "hi",
    });
    expect(await result.text).toBe("ok");
    const [request] = requests;
    expect(request!.url).toBe(
      "https://bedrock-runtime.eu-central-1.amazonaws.com/anthropic/v1/messages",
    );
    expect(request!.headers.get("x-api-key")).toBe("offline-key");
    expect(request!.body.model).toBe(modelId);
    expect(cacheMarkers(request!.body)).toHaveLength(2);
    expect(JSON.stringify(request!.body)).not.toContain("eager_input_streaming");
    expect(request!.body.max_tokens).toBe(16_384);
  });
});

describe("thinking and temperature by model generation", () => {
  const adaptive = { type: "adaptive" };
  const bound = {
    type: "adaptive",
    // The SDK's default for this model: drop unusable thinking instead of failing the request.
    block_binding: { prefix_mismatch_behavior: "drop_block" },
  };
  const disabled = { type: "disabled" };
  const budget = (budget_tokens: number) => ({ type: "enabled", budget_tokens });

  const fixedBudget = { unset: undefined, on: budget(4_096), budget: budget(2_048), off: disabled };
  const either = { unset: undefined, on: adaptive, budget: budget(2_048), off: disabled };
  const adaptiveOnly = { unset: undefined, on: adaptive, budget: adaptive, off: disabled };
  const alwaysOn = { unset: bound, on: bound, budget: bound, off: bound };

  const settings = {
    unset: {},
    on: { thinking: "enabled" },
    budget: { thinking: "enabled", thinkingBudget: 2_048 },
    off: { thinking: "disabled" },
  } as const;

  async function send(id: string, entry: Partial<ModelEntry>, temperature?: number) {
    const { fetch, requests } = createOfflineAnthropic([ok]);
    await generateText({
      model: model(fetch, id),
      prompt: "hi",
      temperature,
      providerOptions: buildModelProviderOptions({ id, ...entry }, "anthropic"),
    });
    return requests[0]!.body;
  }

  it.each([
    ["claude-3-7-sonnet-20250219", fixedBudget],
    ["claude-sonnet-4-20250514", fixedBudget],
    ["claude-opus-4-5-20251101", fixedBudget],
    ["claude-haiku-4-5", fixedBudget],
    ["claude-haiku-4-5-20251001", fixedBudget],
    ["global.anthropic.claude-haiku-4-5-20251001-v1:0", fixedBudget],
    ["claude-sonnet-4-6", either],
    ["global.anthropic.claude-sonnet-4-6", either],
    ["eu.anthropic.claude-opus-4-6-v1", either],
    ["claude-opus-4-7", adaptiveOnly],
    ["global.anthropic.claude-opus-4-8", adaptiveOnly],
    ["claude-sonnet-5", adaptiveOnly],
    ["claude-opus-5", adaptiveOnly],
    ["claude-haiku-5-5", adaptiveOnly],
    ["eu.anthropic.claude-haiku-5-5", adaptiveOnly],
    ["claude-sonnet-5-6", alwaysOn],
    ["global.anthropic.claude-sonnet-5-6", alwaysOn],
  ])("sends %s only thinking settings it accepts", async (id, expected) => {
    for (const name of ["unset", "on", "budget", "off"] as const) {
      expect((await send(id, settings[name])).thinking, name).toEqual(expected[name]);
    }
  });

  it("adds a fixed budget to the output limit", async () => {
    const body = await send("claude-haiku-4-5", settings.on);
    expect(body.max_tokens).toBe(16_384 + 4_096);
  });

  it.each([
    ["claude-sonnet-4-6", 0.3],
    ["global.anthropic.claude-sonnet-4-6", 0.3],
    ["claude-haiku-4-5", 0.3],
    ["global.anthropic.claude-haiku-4-5-20251001-v1:0", 0.3],
    ["claude-haiku-5-5", undefined],
    ["global.anthropic.claude-sonnet-5-6", undefined],
  ])("sends %s the configured temperature only if it takes one", async (id, expected) => {
    expect((await send(id, {}, 0.3)).temperature).toBe(expected);
    expect((await send(id, settings.off, 0.3)).temperature).toBe(expected);
    expect(await send(id, {})).not.toHaveProperty("temperature");
    // With thinking, every Claude model only accepts the default.
    expect((await send(id, settings.on, 0.3)).temperature).toBeUndefined();
  });
});

describe("Anthropic cache usage", () => {
  it("counts a first write, later hits and totals without adding cached tokens twice", async () => {
    const { fetch } = createOfflineAnthropic([
      {
        content: [{ type: "tool_use", id: "toolu_1", name: "lookup", input: { q: "a" } }],
        usage: { input_tokens: 100, cache_creation_input_tokens: 28_000 },
      },
      { ...ok, usage: { input_tokens: 150, cache_read_input_tokens: 28_000 } },
    ]);
    const result = streamText({
      model: model(fetch),
      tools,
      system: "static",
      prompt: "hi",
      stopWhen: stepCountIs(3),
      onError: vi.fn(),
    });
    await result.consumeStream();
    const steps = await result.steps;
    expect(steps.map((step) => extractCacheTokenUsage(step.usage))).toEqual([
      { cacheReadTokens: 0, cacheWriteTokens: 28_000 },
      { cacheReadTokens: 28_000, cacheWriteTokens: 0 },
    ]);
    expect(steps.map((step) => step.usage.inputTokens)).toEqual([28_100, 28_150]);
    const total = await result.totalUsage;
    expect(total.inputTokens).toBe(56_250);
    expect(
      extractCacheTokenUsage(
        total,
        steps.map((step) => step.usage),
      ),
    ).toEqual({ cacheReadTokens: 28_000, cacheWriteTokens: 28_000 });
  });
});
