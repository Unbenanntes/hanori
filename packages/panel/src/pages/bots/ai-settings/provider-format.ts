import {
  AI_PROVIDER_FORMATS,
  isBedrockRuntimeURL,
  unsupportedProviderFormat,
  type AiProviderFormat,
} from "@cos-tool-bot/shared";

/** Translation keys in the `aiSettings` namespace. */
export const PROVIDER_FORMAT_LABELS = {
  openai: "providers.openAiCompatible",
  gemini: "providers.geminiNative",
  anthropic: "providers.anthropicNative",
} as const satisfies Record<AiProviderFormat, string>;

export const DEFAULT_BASE_URLS: Record<AiProviderFormat, string> = {
  openai: "https://api.openai.com/v1/",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  anthropic: "https://api.anthropic.com/v1/",
};

export function toProviderFormat(value: string): AiProviderFormat {
  return AI_PROVIDER_FORMATS.find((format) => format === value) ?? "openai";
}

/** Empty turns discovery off: these services have no compatible model list. */
export function defaultDiscoveryPath(format: AiProviderFormat, baseURL: string): string {
  switch (format) {
    case "gemini":
      return "";
    case "openai":
    case "anthropic":
      return isBedrockRuntimeURL(baseURL.trim()) ? "" : "/models";
    default:
      return unsupportedProviderFormat(format);
  }
}

interface ProviderConnection {
  providerFormat: AiProviderFormat;
  baseURL: string;
  modelDiscoveryPath: string;
}

/** Change a new provider's connection; defaults the user has not edited follow along. */
export function updateNewConnection<T extends ProviderConnection>(
  draft: T,
  changes: Partial<Pick<ProviderConnection, "providerFormat" | "baseURL">>,
): T {
  const providerFormat = changes.providerFormat ?? draft.providerFormat;
  const baseURL =
    changes.baseURL ??
    (draft.baseURL === DEFAULT_BASE_URLS[draft.providerFormat]
      ? DEFAULT_BASE_URLS[providerFormat]
      : draft.baseURL);
  const usesDefaultPath =
    draft.modelDiscoveryPath === defaultDiscoveryPath(draft.providerFormat, draft.baseURL);
  return {
    ...draft,
    providerFormat,
    baseURL,
    modelDiscoveryPath: usesDefaultPath
      ? defaultDiscoveryPath(providerFormat, baseURL)
      : draft.modelDiscoveryPath,
  };
}
