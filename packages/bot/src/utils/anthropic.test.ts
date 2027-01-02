import { APICallError, generateText, stepCountIs, streamText, tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createCachedAnthropic } from "./anthropic.js";
import { cacheMarkers, createOfflineAnthropic } from "./anthropic-test-helpers.js";
import { extractCacheTokenUsage } from "./cache-usage.js";
import { buildModelProviderOptions } from "./model-options.js";

const BASE_URL = "https://api.anthropic.com/v1/";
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

  it.each([
    "eu.anthropic.claude-haiku-5-5",
    "global.anthropic.claude-haiku-5-5",
    "global.anthropic.claude-sonnet-5-6",
  ])("calls Amazon Bedrock's Messages endpoint with %s", async (modelId) => {
    const { fetch, requests } = createOfflineAnthropic([ok]);
    await generateText({
      model: model(
        fetch,
        modelId,
        "https://bedrock-runtime.eu-central-1.amazonaws.com/anthropic/v1",
      ),
      tools,
      system: "static",
      prompt: "hi",
    });
    const [request] = requests;
    expect(request!.url).toBe(
      "https://bedrock-runtime.eu-central-1.amazonaws.com/anthropic/v1/messages",
    );
    expect(request!.headers.get("x-api-key")).toBe("offline-key");
    expect(request!.body.model).toBe(modelId);
    expect(cacheMarkers(request!.body)).toHaveLength(2);
  });
});

describe("thinking settings", () => {
  const adaptiveOnly = {
    type: "adaptive",
    // The SDK's default for this model: drop unusable thinking instead of failing the request.
    block_binding: { prefix_mismatch_behavior: "drop_block" },
  };
  it.each([
    { name: "unset", entry: {}, sonnet: adaptiveOnly, haiku: undefined },
    {
      name: "enabled with a budget",
      entry: { thinking: "enabled" as const, thinkingBudget: 2_048 },
      sonnet: adaptiveOnly,
      haiku: { type: "adaptive" },
    },
    {
      name: "enabled without a budget",
      entry: { thinking: "enabled" as const },
      sonnet: adaptiveOnly,
      haiku: { type: "adaptive" },
    },
    {
      name: "disabled",
      entry: { thinking: "disabled" as const },
      sonnet: adaptiveOnly,
      haiku: { type: "disabled" },
    },
  ])("sends a value both models accept when $name", async ({ entry, sonnet, haiku }) => {
    const { fetch, requests } = createOfflineAnthropic([ok, ok]);
    for (const id of [SONNET, HAIKU]) {
      await generateText({
        model: model(fetch, id),
        prompt: "hi",
        providerOptions: buildModelProviderOptions({ id, ...entry }, "anthropic"),
      });
    }
    expect(requests.map((request) => request.body.thinking)).toEqual([sonnet, haiku]);
  });

  it("keeps a budget for a model that takes one", async () => {
    const { fetch, requests } = createOfflineAnthropic([ok]);
    const id = "claude-haiku-4-5";
    await generateText({
      model: model(fetch, id),
      prompt: "hi",
      providerOptions: buildModelProviderOptions(
        { id, thinking: "enabled", thinkingBudget: 2_048 },
        "anthropic",
      ),
    });
    expect(requests[0]!.body.thinking).toEqual({ type: "enabled", budget_tokens: 2_048 });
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
