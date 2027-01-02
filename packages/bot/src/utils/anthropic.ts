import { createAnthropic } from "@ai-sdk/anthropic";
import { wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import { createModelFetch } from "./model-fetch.js";

type CallOptions = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"];

/** Thinking counts toward this cap. Without it the SDK requests the model's maximum (128K). */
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
  const anthropic = createAnthropic({ ...settings, fetch: createModelFetch(settings.fetch) });
  return (modelId) =>
    wrapLanguageModel({ model: anthropic(modelId), middleware: promptCacheMiddleware });
}
