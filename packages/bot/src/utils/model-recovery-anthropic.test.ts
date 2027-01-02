import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { stepCountIs, streamText, tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createOfflineAnthropic,
  type AnthropicBlock,
  type AnthropicReply,
  type AnthropicRequestBody,
} from "./anthropic-test-helpers.js";
import { createCachedAnthropic } from "./anthropic.js";
import { prepareFinalAnswerStep } from "./final-answer-step.js";
import { createModelRecovery, type RecoverySelection } from "./model-recovery.js";
import { createUsageAwareOpenAICompatible } from "./openai-compatible.js";

const overloaded = () =>
  Response.json(
    { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
    { status: 529 },
  );
const thinking = (id: string): AnthropicBlock => ({
  type: "thinking",
  thinking: `private ${id}`,
  signature: `sig-${id}`,
});
const call = (id: string): AnthropicBlock => ({
  type: "tool_use",
  id,
  name: "lookup",
  input: { q: id },
});
const text = (value: string): AnthropicBlock => ({ type: "text", text: value });

function claude(
  replies: Array<AnthropicReply | Response>,
  providerId = "claude",
  modelId = "claude-haiku-5-5",
  baseURL = "https://api.anthropic.com/v1",
) {
  const offline = createOfflineAnthropic(replies);
  const selection: RecoverySelection = {
    providerId,
    modelId,
    providerFormat: "anthropic",
    model: createCachedAnthropic({ baseURL, apiKey: "offline-key", fetch: offline.fetch })(modelId),
  };
  return { selection, requests: offline.requests };
}

type OpenAiReply = { text: string } | { callId: string } | Response;

function openai(replies: OpenAiReply[]) {
  const requests: Array<Record<string, unknown>> = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const reply = replies[requests.length - 1];
    if (!reply) throw new Error("No offline reply left");
    if (reply instanceof Response) return reply;
    const isCall = "callId" in reply;
    const delta = isCall
      ? {
          tool_calls: [
            {
              index: 0,
              id: reply.callId,
              type: "function",
              function: { name: "lookup", arguments: JSON.stringify({ q: "a" }) },
            },
          ],
        }
      : { content: reply.text };
    const chunk = (value: unknown, finish: string | null) =>
      `data: ${JSON.stringify({
        id: "offline",
        object: "chat.completion.chunk",
        created: 1,
        model: "offline",
        choices: [{ index: 0, delta: value, finish_reason: finish }],
      })}\n\n`;
    return new Response(
      `${chunk(delta, null)}${chunk({}, isCall ? "tool_calls" : "stop")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const selection: RecoverySelection = {
    providerId: "openai",
    modelId: "gpt-offline",
    providerFormat: "openai",
    model: createUsageAwareOpenAICompatible({
      name: "custom",
      baseURL: "https://offline.invalid/v1",
      apiKey: "offline-key",
      fetch,
    })("gpt-offline"),
  };
  return { selection, requests };
}

async function runTurn(
  primary: RecoverySelection,
  options: { fallback?: RecoverySelection; maxSteps?: number; maxRetries?: number } = {},
) {
  const { fallback, maxSteps = 5 } = options;
  const recovery = createModelRecovery({
    primary,
    fallback,
    config: {
      maxRetries: options.maxRetries ?? 0,
      fallback: fallback ? { providerId: fallback.providerId, modelId: fallback.modelId } : null,
    },
  });
  const execute = vi.fn(async ({ q }: { q: string }) => `result ${q}`);
  const result = streamText({
    model: recovery.model,
    maxRetries: 0,
    messages: [
      { role: "system", content: "static prompt" },
      { role: "user", content: "question" },
    ],
    tools: {
      lookup: tool({
        description: "Look up",
        inputSchema: z.object({ q: z.string() }),
        execute,
      }),
      other: tool({ description: "Other", inputSchema: z.object({}), execute: async () => "x" }),
    },
    prepareStep: prepareFinalAnswerStep(maxSteps),
    stopWhen: stepCountIs(maxSteps),
    onError: vi.fn(),
  });
  let visible = "";
  for await (const chunk of result.textStream) visible += chunk;
  return { visible, steps: await result.steps, execute };
}

function contentTypes(body: AnthropicRequestBody) {
  return body.messages.map((message) => message.content.map((part) => part["type"]));
}

describe("Claude tool loops through model recovery", () => {
  it("returns every thinking block in order and never shows it", async () => {
    const { selection, requests } = claude([
      { content: [thinking("1"), text("Checking."), thinking("2"), call("toolu_1")] },
      { content: [{ type: "redacted_thinking", data: "opaque" }, call("toolu_2")] },
      { content: [thinking("3"), text("Done.")] },
    ]);
    const { visible, steps } = await runTurn(selection);

    expect(requests[1]!.body.messages[1]!.content).toEqual([
      { type: "thinking", thinking: "private 1", signature: "sig-1" },
      { type: "text", text: "Checking." },
      { type: "thinking", thinking: "private 2", signature: "sig-2" },
      { type: "tool_use", id: "toolu_1", name: "lookup", input: { q: "toolu_1" } },
    ]);
    expect(requests[2]!.body.messages[3]!.content[0]).toEqual({
      type: "redacted_thinking",
      data: "opaque",
    });
    expect(visible).toBe("Checking.Done.");
    // Replies and history are built from each step's text.
    expect(steps.map((step) => step.text)).toEqual(["Checking.", "", "Done."]);
  });

  it("sends the same tools and system prompt at every step and keeps them on the last one", async () => {
    const { selection, requests } = claude([
      { content: [thinking("1"), call("toolu_1")] },
      { content: [thinking("2"), call("toolu_2")] },
      { content: [text("Final.")] },
    ]);
    const { visible, execute } = await runTurn(selection, { maxSteps: 3 });

    expect(visible).toBe("Final.");
    expect(execute).toHaveBeenCalledTimes(2);
    const [first, second, last] = requests.map((request) => request.body);
    expect(second!.tools).toEqual(first!.tools);
    expect(last!.tools).toEqual(first!.tools);
    expect(last!.tools).toHaveLength(2);
    expect(second!.system).toEqual(first!.system);
    expect(last!.system).toEqual(first!.system);
    expect(requests.map((request) => request.body.tool_choice?.["type"])).toEqual([
      "auto",
      "auto",
      "none",
    ]);
  });

  it("drops a failed attempt's thinking when it retries", async () => {
    const { selection, requests } = claude([
      { content: [thinking("failed")], failAfterBlocks: true },
      { content: [thinking("kept"), call("toolu_1")] },
      { content: [text("Done.")] },
    ]);
    const { visible } = await runTurn(selection, { maxRetries: 1 });

    expect(visible).toBe("Done.");
    expect(JSON.stringify(requests[2]!.body)).toContain("sig-kept");
    expect(JSON.stringify(requests[2]!.body)).not.toContain("sig-failed");
  });
});

describe("the final answer step for other formats", () => {
  it("still sends OpenAI-compatible providers no tools", async () => {
    const { selection, requests } = openai([{ callId: "call_1" }, { text: "Final." }]);
    const { visible } = await runTurn(selection, { maxSteps: 2 });
    expect(visible).toBe("Final.");
    expect(requests[0]!["tools"]).toHaveLength(2);
    expect(requests[1]!["tools"]).toBeUndefined();
    expect(requests[1]!["tool_choice"]).toBeUndefined();
  });

  it("still sends Gemini no tools", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const part =
        bodies.length === 1
          ? { functionCall: { name: "lookup", args: { q: "a" } } }
          : { text: "Final." };
      return new Response(
        `data: ${JSON.stringify({
          candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }],
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const { visible } = await runTurn(
      {
        providerId: "gemini",
        modelId: "gemini-offline",
        providerFormat: "gemini",
        model: createGoogleGenerativeAI({
          baseURL: "https://offline.invalid/v1beta",
          apiKey: "offline-key",
          fetch,
        })("gemini-offline"),
      },
      { maxSteps: 2 },
    );
    expect(visible).toBe("Final.");
    expect(bodies[0]!["tools"]).toBeDefined();
    expect(bodies[1]!["tools"]).toBeUndefined();
  });
});

describe("switching providers inside a turn", () => {
  it("removes tools when the last step falls back from Claude to an OpenAI-compatible provider", async () => {
    const primary = claude([
      { content: [thinking("1"), text("Looking."), call("toolu_1")] },
      overloaded(),
    ]);
    const fallback = openai([{ text: "Recovered." }]);
    const { visible } = await runTurn(primary.selection, {
      fallback: fallback.selection,
      maxSteps: 2,
    });
    expect(visible).toBe("Looking.Recovered.");
    expect(primary.requests[1]!.body.tools).toHaveLength(2);
    const [request] = fallback.requests;
    expect(request!["tools"]).toBeUndefined();
    expect(JSON.stringify(request)).not.toMatch(/private 1|sig-1|reasoning/);
    expect(JSON.stringify(request)).toContain("result toolu_1");
  });

  it("keeps tools when the last step falls back from an OpenAI-compatible provider to Claude", async () => {
    const primary = openai([{ callId: "functions.lookup:0" }, overloaded()]);
    const fallback = claude([{ content: [thinking("1"), text("Recovered.")] }]);
    const { visible } = await runTurn(primary.selection, {
      fallback: fallback.selection,
      maxSteps: 2,
    });
    expect(visible).toBe("Recovered.");
    expect(primary.requests[1]!["tools"]).toBeUndefined();
    const { body } = fallback.requests[0]!;
    expect(body.tools).toHaveLength(2);
    expect(body.tool_choice).toEqual({ type: "none" });
    expect(contentTypes(body)).toEqual([["text"], ["tool_use"], ["tool_result"]]);
  });

  const bedrock = "https://bedrock-runtime.eu-central-1.amazonaws.com/anthropic/v1";
  it.each([
    {
      from: "Bedrock",
      to: "Anthropic",
      urls: [bedrock, "https://api.anthropic.com/v1"],
      models: ["global.anthropic.claude-sonnet-4-6", "claude-haiku-5-5"],
    },
    {
      from: "Anthropic",
      to: "Bedrock",
      urls: ["https://api.anthropic.com/v1", bedrock],
      models: ["claude-sonnet-5-6", "global.anthropic.claude-haiku-4-5-20251001-v1:0"],
    },
  ])("leaves out $from thinking after switching to $to", async ({ urls, models }) => {
    const primary = claude(
      [{ content: [thinking("old"), text("Looking."), call("toolu_1")] }, overloaded()],
      "first",
      models[0],
      urls[0],
    );
    const fallback = claude(
      [
        { content: [thinking("new"), call("toolu_2")] },
        { content: [thinking("new-2"), text("Done.")] },
      ],
      "second",
      models[1],
      urls[1],
    );
    await runTurn(primary.selection, { fallback: fallback.selection });

    const [first, second] = fallback.requests.map((request) => request.body);
    expect(contentTypes(first!)).toEqual([["text"], ["text", "tool_use"], ["tool_result"]]);
    expect(JSON.stringify(first!.messages)).toContain("result toolu_1");
    expect(contentTypes(second!)).toEqual([
      ["text"],
      ["text", "tool_use"],
      ["tool_result"],
      // The new provider's own thinking is still returned to it.
      ["thinking", "tool_use"],
      ["tool_result"],
    ]);
    expect(JSON.stringify(second)).not.toContain("sig-old");
    expect(JSON.stringify(second)).toContain("sig-new");
  });

  it("keeps thinking when only the model changes", async () => {
    const primary = claude([{ content: [thinking("old"), call("toolu_1")] }, overloaded()]);
    const fallback = claude([{ content: [text("Done.")] }], "claude", "claude-sonnet-5-6");
    await runTurn(primary.selection, { fallback: fallback.selection });
    expect(JSON.stringify(fallback.requests[0]!.body)).toContain("sig-old");
  });
});
