import { afterEach, describe, expect, it, vi } from "vitest";
import { createOfflineAnthropic } from "../utils/anthropic-test-helpers.js";
import { describeImages, sanitizeOcrErrorForLog } from "./image-ocr.js";

afterEach(() => vi.unstubAllGlobals());

it("describes an image through a native Anthropic provider", async () => {
  const { fetch, requests } = createOfflineAnthropic([
    { content: [{ type: "text", text: "a cat" }] },
  ]);
  vi.stubGlobal("fetch", fetch);
  const results = await describeImages({
    botId: "bot",
    chatId: 1,
    images: [{ buffer: Buffer.from("pixels"), mimeType: "image/png" }],
    config: { enabled: true, cooldownSeconds: 0 },
    providers: [
      {
        id: "claude",
        label: "Claude",
        apiKey: "offline-key",
        baseURL: "https://api.anthropic.com/v1/",
        providerFormat: "anthropic",
        defaultModel: "claude-haiku-5-5",
      },
    ],
    activeProviderId: "claude",
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
  });
  expect(results).toEqual([expect.objectContaining({ description: "a cat" })]);
  expect(requests[0]!.headers.get("x-api-key")).toBe("offline-key");
  expect(requests[0]!.body.messages[0]!.content[1]).toMatchObject({
    type: "image",
    source: { type: "base64", media_type: "image/png" },
  });
});

describe("sanitizeOcrErrorForLog", () => {
  it("projects provider errors without persisting response payloads or recursive causes", () => {
    const responseSentinel = "SENSITIVE_RESPONSE_BODY";
    const dataSentinel = "SENSITIVE_REQUEST_DATA";
    const causeSentinel = "SENSITIVE_CAUSE";
    const providerError = Object.assign(new Error("SENSITIVE_TOP_LEVEL_MESSAGE"), {
      statusCode: 429,
      isRetryable: true,
      responseBody: responseSentinel,
      data: { prompt: dataSentinel },
      reason: "SENSITIVE_REASON",
      responseHeaders: { authorization: "SENSITIVE_HEADER" },
      cause: new Error(causeSentinel),
    });

    const projected = sanitizeOcrErrorForLog(providerError);
    const persistedLog = JSON.stringify(projected);

    for (const sentinel of [
      responseSentinel,
      dataSentinel,
      causeSentinel,
      "SENSITIVE_TOP_LEVEL_MESSAGE",
      "SENSITIVE_REASON",
      "SENSITIVE_HEADER",
    ]) {
      expect(persistedLog).not.toContain(sentinel);
    }
    expect(projected).toEqual({
      errorType: "object",
      name: "Error",
      messageLength: "SENSITIVE_TOP_LEVEL_MESSAGE".length,
      statusCode: 429,
      isRetryable: true,
      responseBodyType: "string",
      responseBodyLength: responseSentinel.length,
      dataType: "object",
      dataLength: JSON.stringify({ prompt: dataSentinel }).length,
      reasonType: "string",
      reasonLength: "SENSITIVE_REASON".length,
      causeType: "object",
      causeName: "Error",
      causeMessageLength: causeSentinel.length,
    });
  });

  it("never falls back to serializing unknown values", () => {
    expect(sanitizeOcrErrorForLog("SENSITIVE_PRIMITIVE")).toEqual({ errorType: "string" });
    expect(sanitizeOcrErrorForLog(null)).toEqual({ errorType: "null" });
  });
});
