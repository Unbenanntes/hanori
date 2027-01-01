import { fetchOutbound, readResponsePrefix } from "@cos-tool-bot/shared/outbound-http";
import Parser from "rss-parser";

const MAX_FEED_BYTES = 10 * 1024 * 1024;

/** Feed URLs may carry Basic credentials; send them as a header that redirects cannot forward. */
export function splitFeedCredentials(feedUrl: string): {
  url: string;
  headers: Record<string, string>;
} {
  if (!URL.canParse(feedUrl)) return { url: feedUrl, headers: {} };
  const url = new URL(feedUrl);
  if (!url.username && !url.password) return { url: feedUrl, headers: {} };
  const credentials = [url.username, url.password].map(decodeUserInfo).join(":");
  url.username = "";
  url.password = "";
  return {
    url: url.href,
    headers: { Authorization: `Basic ${Buffer.from(credentials).toString("base64")}` },
  };
}

function decodeUserInfo(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Keep rss-parser's decoding, but own every request in the fetch. */
export async function fetchRssFeed(
  url: string,
  { timeoutMs = 15_000, trustedPrivateHosts = [] as readonly string[] } = {},
) {
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new Error(`Request timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  try {
    const request = splitFeedCredentials(url);
    const response = await fetchOutbound(request.url, {
      trustedPrivateHosts,
      signal: timeout.signal,
      headers: { "User-Agent": "rss-parser", Accept: "application/rss+xml", ...request.headers },
    });
    if (!response.ok) throw new Error(`Status code ${response.status}`);
    const { bytes, truncated } = await readResponsePrefix(response, MAX_FEED_BYTES);
    if (truncated) throw new Error("RSS feed is too large");
    return await new Parser().parseString(decodeFeed(bytes, response.headers.get("content-type")));
  } finally {
    clearTimeout(timer);
    // Also closes a response left unread after an error status.
    timeout.abort();
  }
}

function decodeFeed(bytes: Buffer, contentType: string | null): string {
  const charset = contentType?.match(/(?:encoding|charset)\s*=\s*["']?([^\s;"']+)/i)?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}
