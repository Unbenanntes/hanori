import { createAnthropic } from "@ai-sdk/anthropic";
import { wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import { createModelFetch } from "./model-fetch.js";

type CallOptions = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"];

/**
 * Adaptive thinking counts toward this cap; the SDK adds a fixed thinking budget on top.
 * Without the cap the SDK requests the model's maximum (up to 128K).
 */
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;

function withCache<T extends { providerOptions?: CallOptions["providerOptions"] }>(item: T): T {
  return {
    ...item,
    providerOptions: {
      ...item.providerOptions,
      anthropic: { ...item.providerOptions?.["anthropic"], cacheControl: { type: "ephemeral" } },
    },
  };
}

/** Anthropic only accepts letters, digits, `_` and `-`; a fallback may inherit another format's IDs. */
function withValidToolCallIds(prompt: CallOptions["prompt"]): CallOptions["prompt"] {
  const fix = <P extends { type: string }>(part: P): P =>
    "toolCallId" in part && typeof part.toolCallId === "string"
      ? { ...part, toolCallId: part.toolCallId.replace(/[^a-zA-Z0-9_-]/g, "_") }
      : part;
  return prompt.map((message) => {
    if (message.role === "assistant") return { ...message, content: message.content.map(fix) };
    if (message.role === "tool") return { ...message, content: message.content.map(fix) };
    return message;
  });
}

/**
 * Callers log and store model errors as they are. Remove the key from a rejected request's
 * body before the SDK copies it into the error.
 */
function createKeySafeFetch(
  apiKey: string,
  fetchImpl?: typeof globalThis.fetch,
): typeof globalThis.fetch {
  const modelFetch = createModelFetch(fetchImpl);
  return async (input, init) => {
    const response = await modelFetch(input, init);
    if (response.ok || !apiKey) return response;
    const { status, statusText, headers } = response;
    const body = (await response.text()).replaceAll(apiKey, "[REDACTED]");
    return new Response(body, { status, statusText, headers });
  };
}

/** Cache the two stable prefix levels: tool definitions, then the leading system prompt. */
const promptCacheMiddleware: LanguageModelMiddleware = {
  specificationVersion: "v3",
  transformParams: async ({ params }) => {
    const tools = params.tools ? [...params.tools] : undefined;
    const lastTool = tools?.at(-1);
    if (tools && lastTool?.type === "function") tools[tools.length - 1] = withCache(lastTool);
    const [first, ...rest] = withValidToolCallIds(params.prompt);
    return {
      ...params,
      tools,
      prompt: first ? [first.role === "system" ? withCache(first) : first, ...rest] : [],
      maxOutputTokens: params.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      providerOptions: {
        ...params.providerOptions,
        // Some Claude models on Bedrock reject the per-tool eager_input_streaming field.
        anthropic: { ...params.providerOptions?.["anthropic"], toolStreaming: false },
      },
    };
  },
};

/** The only place that builds Claude models for Anthropic's Messages API, Bedrock's included. */
export function createCachedAnthropic(settings: {
  baseURL?: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
}): (modelId: string) => ReturnType<typeof wrapLanguageModel> {
  const anthropic = createAnthropic({
    ...settings,
    fetch: createKeySafeFetch(settings.apiKey, settings.fetch),
  });
  const keyCheck: LanguageModelMiddleware = {
    specificationVersion: "v3",
    transformParams: async ({ params }) => {
      // The runtime's own error for an invalid header value quotes the whole key.
      if (/[^\x20-\x7e]/.test(settings.apiKey.trim()))
        throw new Error("The API key contains a line break or another invalid character");
      return params;
    },
  };
  return (modelId) =>
    wrapLanguageModel({
      model: anthropic(modelId),
      middleware: [keyCheck, promptCacheMiddleware],
    });
}
