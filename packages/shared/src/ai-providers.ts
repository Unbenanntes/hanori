export type ModelCapability =
  | "vision"
  | "tool_calling"
  | "web_search"
  | "reasoning"
  | "long_context"
  | "code";

export interface ModelEntry {
  id: string;
  label?: string;
  capabilities?: ModelCapability[];
  temperature?: number;
  maxTokens?: number;
  thinking?: "enabled" | "disabled";
  thinkingBudget?: number;
  /** True when explicitly added or renamed by the owner; discovery sync never prunes it. */
  manual?: boolean;
}

/** API format a provider speaks. Selecting a model SDK or auth header must handle every value. */
export const AI_PROVIDER_FORMATS = ["openai", "gemini", "anthropic"] as const;

export type AiProviderFormat = (typeof AI_PROVIDER_FORMATS)[number];

/** Keeps format switches exhaustive: adding a format fails type checking at every call site. */
export function unsupportedProviderFormat(providerFormat: never): never {
  throw new Error(`Unsupported AI provider format: ${String(providerFormat)}`);
}

/** Amazon Bedrock's runtime endpoint serves Claude's Messages API but has no model list. */
export function isBedrockRuntimeURL(baseURL: string): boolean {
  try {
    return /^bedrock-runtime(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?$/.test(
      new URL(baseURL).hostname,
    );
  } catch {
    return false;
  }
}

export interface AiProviderEntry {
  id: string;
  label: string;
  encryptedApiKey: string | null;
  baseURL: string;
  /** Relative model discovery path. Undefined preserves the legacy `/models` behavior. */
  modelDiscoveryPath?: string;
  providerFormat: AiProviderFormat;
  defaultModel: string;
  models?: ModelEntry[];
  /** Model IDs explicitly removed by the owner; discovery must not add them back. */
  excludedModelIds?: string[];
}

export interface AiProviderEntryPublic {
  id: string;
  label: string;
  hasApiKey: boolean;
  baseURL: string;
  /** Relative model discovery path. Undefined preserves the legacy `/models` behavior. */
  modelDiscoveryPath?: string;
  providerFormat: AiProviderFormat;
  defaultModel: string;
  models?: ModelEntry[];
  excludedModelIds?: string[];
}
