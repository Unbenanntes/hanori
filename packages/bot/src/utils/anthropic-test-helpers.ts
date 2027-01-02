import { vi } from "vitest";

export type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

export interface AnthropicRequestBody {
  model: string;
  max_tokens: number;
  stream?: boolean;
  system?: Array<Record<string, unknown>>;
  tools?: Array<Record<string, unknown>>;
  tool_choice?: Record<string, unknown>;
  thinking?: Record<string, unknown>;
  temperature?: number;
  messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
}

const DEFAULT_USAGE = {
  input_tokens: 10,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
};

export interface AnthropicReply {
  content: AnthropicBlock[];
  usage?: Partial<typeof DEFAULT_USAGE>;
  /** Close with an overloaded error after the listed blocks instead of finishing. */
  failAfterBlocks?: boolean;
}

function sse(reply: AnthropicReply): string {
  const events: Array<Record<string, unknown>> = [
    {
      type: "message_start",
      message: {
        id: "msg_offline",
        type: "message",
        role: "assistant",
        model: "offline",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { ...DEFAULT_USAGE, ...reply.usage, output_tokens: 1 },
      },
    },
  ];
  reply.content.forEach((block, index) => {
    const start = (content_block: unknown) =>
      events.push({ type: "content_block_start", index, content_block });
    const delta = (value: unknown) =>
      events.push({ type: "content_block_delta", index, delta: value });
    switch (block.type) {
      case "text":
        start({ type: "text", text: "" });
        delta({ type: "text_delta", text: block.text });
        break;
      case "thinking":
        start({ type: "thinking", thinking: "", signature: "" });
        if (block.thinking) delta({ type: "thinking_delta", thinking: block.thinking });
        delta({ type: "signature_delta", signature: block.signature });
        break;
      case "redacted_thinking":
        start(block);
        break;
      case "tool_use":
        start({ type: "tool_use", id: block.id, name: block.name, input: {} });
        delta({ type: "input_json_delta", partial_json: JSON.stringify(block.input) });
        break;
    }
    events.push({ type: "content_block_stop", index });
  });
  if (reply.failAfterBlocks) {
    events.push({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
  } else {
    const usesTool = reply.content.some((block) => block.type === "tool_use");
    events.push(
      {
        type: "message_delta",
        delta: { stop_reason: usesTool ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: 5 },
      },
      { type: "message_stop" },
    );
  }
  return events
    .map((event) => `event: ${String(event["type"])}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

/** Answer Messages API calls in order and keep what was really sent. No network, no key. */
export function createOfflineAnthropic(replies: Array<AnthropicReply | Response>) {
  const requests: Array<{ url: string; headers: Headers; body: AnthropicRequestBody }> = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const body = JSON.parse(String(init?.body)) as AnthropicRequestBody;
    requests.push({ url: String(input), headers: new Headers(init?.headers), body });
    const reply = replies[requests.length - 1];
    if (!reply) throw new Error("No offline reply left");
    if (reply instanceof Response) return reply;
    if (body.stream) {
      return new Response(sse(reply), { headers: { "content-type": "text/event-stream" } });
    }
    const usesTool = reply.content.some((block) => block.type === "tool_use");
    return Response.json({
      id: "msg_offline",
      type: "message",
      role: "assistant",
      model: body.model,
      content: reply.content,
      stop_reason: usesTool ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { ...DEFAULT_USAGE, ...reply.usage, output_tokens: 5 },
    });
  });
  return { fetch, requests };
}

/** Paths of every `cache_control` in a request, such as `tools.1` or `system.0`. */
export function cacheMarkers(value: unknown, path: string[] = []): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => cacheMarkers(item, [...path, String(index)]));
  }
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    key === "cache_control" ? [path.join(".")] : cacheMarkers(item, [...path, key]),
  );
}
