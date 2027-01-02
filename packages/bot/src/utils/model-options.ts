import {
  unsupportedProviderFormat,
  type AiProviderFormat,
  type ModelEntry,
} from "@cos-tool-bot/shared";
import type { JSONValue } from "ai";

/** Budget for models that need one when the owner only turned thinking on. */
const DEFAULT_CLAUDE_THINKING_BUDGET = 4_096;

/**
 * Generation of a Claude model ID, e.g. 405 for 4.5. Ignores Bedrock prefixes, dates and
 * revisions. Undefined for IDs without one, such as an inference profile ARN.
 */
function claudeGeneration(modelId: string): number | undefined {
  const match = /claude-(?:[a-z]+-)?(\d{1,2})(?!\d)(?:[-.](\d{1,2})(?!\d))?/i.exec(modelId);
  return match ? Number(match[1]) * 100 + Number(match[2] ?? 0) : undefined;
}

/** Claude 4.5 and earlier only think with a fixed budget, 4.7 and later only without one. */
function claudeThinking(entry: ModelEntry): Record<string, JSONValue> {
  if (entry.thinking === "disabled") return { type: "disabled" };
  const generation = claudeGeneration(entry.id);
  if (generation !== undefined && generation < 406)
    return {
      type: "enabled",
      budgetTokens: entry.thinkingBudget ?? DEFAULT_CLAUDE_THINKING_BUDGET,
    };
  if (entry.thinkingBudget == null || (generation !== undefined && generation > 406))
    return { type: "adaptive" };
  return { type: "enabled", budgetTokens: entry.thinkingBudget };
}

/** The same authored thinking settings apply to chat and task models. */
export function buildModelProviderOptions(
  entry?: ModelEntry,
  providerFormat: AiProviderFormat = "openai",
): Record<string, Record<string, JSONValue>> | undefined {
  if (!entry?.thinking) return undefined;
  const enabled = entry.thinking === "enabled";
  switch (providerFormat) {
    case "gemini":
      return {
        google: {
          thinkingConfig: {
            thinkingBudget: enabled ? (entry.thinkingBudget ?? -1) : 0,
            includeThoughts: enabled,
          },
        },
      };
    case "anthropic":
      return { anthropic: { thinking: claudeThinking(entry) } };
    case "openai": {
      const thinking: Record<string, JSONValue> = { type: entry.thinking };
      if (entry.thinkingBudget != null) thinking.budget_tokens = entry.thinkingBudget;
      return { custom: { thinking } };
    }
    default:
      return unsupportedProviderFormat(providerFormat);
  }
}
