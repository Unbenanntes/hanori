import { describe, expect, it } from "vitest";
import { isBedrockRuntimeURL } from "./ai-providers.js";
import { inferCapabilities, stripBedrockModelPrefix } from "./model-capabilities.js";

describe("Claude model IDs", () => {
  it.each([
    "claude-haiku-5-5",
    "claude-haiku-4-5",
    "global.anthropic.claude-haiku-4-5-20251001-v1:0",
    "claude-sonnet-4-6",
    "global.anthropic.claude-sonnet-4-6",
    "claude-sonnet-5-6",
    "claude-opus-5-6",
  ])("recognizes image input for %s", (modelId) => {
    expect(inferCapabilities(modelId)).toContain("vision");
  });

  it.each([
    "anthropic.claude-haiku-5-5",
    "eu.anthropic.claude-haiku-5-5",
    "global.anthropic.claude-haiku-5-5",
    "us-gov.anthropic.claude-haiku-5-5",
  ])("gives %s the capabilities of the model itself", (modelId) => {
    expect(stripBedrockModelPrefix(modelId)).toBe("claude-haiku-5-5");
    expect(inferCapabilities(modelId)).toEqual(inferCapabilities("claude-haiku-5-5"));
  });

  it.each(["anthropic/claude-haiku-5-5", "eu.amazon.nova-pro-v1:0", "gpt-4o"])(
    "leaves %s alone",
    (modelId) => {
      expect(stripBedrockModelPrefix(modelId)).toBe(modelId);
    },
  );
});

describe("isBedrockRuntimeURL", () => {
  it.each([
    ["https://bedrock-runtime.eu-central-1.amazonaws.com/anthropic/v1", true],
    ["https://bedrock-runtime-fips.us-east-1.amazonaws.com/anthropic/v1/", true],
    ["https://api.anthropic.com/v1/", false],
    ["https://bedrock-runtime.eu-central-1.amazonaws.com.example.com/v1", false],
    ["https://proxy.example/bedrock-runtime.eu-central-1.amazonaws.com", false],
    ["", false],
  ])("%s → %s", (baseURL, expected) => {
    expect(isBedrockRuntimeURL(baseURL)).toBe(expected);
  });
});
