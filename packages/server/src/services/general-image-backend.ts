import { fetchOutbound, readResponsePrefix } from "@cos-tool-bot/shared/outbound-http";
import type { Database } from "@cos-tool-bot/database";
import { bots } from "@cos-tool-bot/database";
import { eq } from "drizzle-orm";
import type { GeneralImageBackend } from "./image-generation-service.js";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

export class BotConfiguredGeneralImageBackend implements GeneralImageBackend {
  constructor(private readonly db: Database) {}

  async isConfigured(botId: string): Promise<boolean> {
    return (await this.getConfiguredImageGeneration(botId)) !== null;
  }

  async create(input: {
    botId: string;
    prompt: string;
    presetKey?: string;
    negativePrompt?: string;
    seed?: number;
    signal?: AbortSignal;
  }) {
    const config = await this.getConfiguredImageGeneration(input.botId);
    if (!config) {
      throw new Error("General image backend is not configured");
    }
    const baseURL = new URL(config.baseURL || "https://api.openai.com/v1");
    if (
      baseURL.protocol !== "https:" &&
      baseURL.hostname !== "127.0.0.1" &&
      baseURL.hostname !== "localhost"
    ) {
      throw new Error("General image backend must use HTTPS");
    }
    const endpoint = new URL(`${baseURL.pathname.replace(/\/+$/, "")}/images/generations`, baseURL);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (config.apiKey) headers["Authorization"] = `Bearer ${config.apiKey}`;
    const signal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
      : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: config.model || "dall-e-3",
        prompt: input.prompt,
        n: 1,
        size: config.size || "1024x1024",
        response_format: "b64_json",
      }),
      signal,
    });
    if (!response.ok) throw new Error(`General image backend failed with HTTP ${response.status}`);
    const body = (await response.json()) as {
      data?: Array<{ b64_json?: string; url?: string }>;
    };
    const first = body.data?.[0];
    if (!first) throw new Error("General image backend returned no artifact");
    if (first.b64_json) {
      if (!isCanonicalBase64(first.b64_json)) {
        throw new Error("General image artifact is not valid base64");
      }
      const bytes = Buffer.from(first.b64_json, "base64");
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
        throw new Error("General image artifact has an invalid size");
      }
      const mimeType = detectMime(bytes);
      if (!mimeType) throw new Error("General image artifact is not a supported image");
      return [{ bytes, mimeType, source: "inline" as const }];
    }
    if (!first.url) throw new Error("General image backend returned no supported artifact");
    return [await downloadPublicImage(first.url, signal)];
  }

  private async getConfiguredImageGeneration(botId: string) {
    const [bot] = await this.db
      .select({ aiConfig: bots.aiConfig })
      .from(bots)
      .where(eq(bots.id, botId))
      .limit(1);
    const config = bot?.aiConfig?.webToolsConfig?.imageGeneration;
    return !config || config.provider === "pixai" ? null : config;
  }
}

async function downloadPublicImage(value: string, signal: AbortSignal) {
  const response = await fetchOutbound(value, { signal, httpsOnly: true, maxRedirects: 3 });
  try {
    if (response.status >= 300 && response.status < 400) {
      throw new Error("General image redirect is invalid");
    }
    if (!response.ok) {
      throw new Error(`General image download failed with HTTP ${response.status}`);
    }
    const mimeType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (!mimeType || !ALLOWED_IMAGE_MIME_TYPES.has(mimeType)) {
      throw new Error("General image artifact is not a supported image");
    }
    const contentLength = response.headers.get("content-length");
    if (contentLength !== null) {
      const declaredLength = Number(contentLength);
      if (!Number.isSafeInteger(declaredLength) || declaredLength < 0) {
        throw new Error("General image artifact has an invalid content length");
      }
      if (declaredLength > MAX_IMAGE_BYTES) {
        throw new Error("General image artifact is too large");
      }
    }
    const { bytes, truncated } = await readResponsePrefix(response, MAX_IMAGE_BYTES);
    if (truncated) throw new Error("General image artifact is too large");
    if (bytes.byteLength === 0) throw new Error("General image artifact has an invalid size");
    if (detectMime(bytes) !== mimeType) {
      throw new Error("General image artifact content does not match its MIME type");
    }
    return { bytes, mimeType, source: "resource_link" as const };
  } finally {
    await response.body?.cancel();
  }
}

function detectMime(bytes: Buffer): string | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  return undefined;
}

function isCanonicalBase64(value: string): boolean {
  return (
    value.length > 0 &&
    value.length % 4 === 0 &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  );
}
