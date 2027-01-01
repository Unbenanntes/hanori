import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { pipeline, type Readable } from "node:stream";
import { constants, createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 5;
const PRIVATE_SUFFIXES = [".local", ".internal", ".home.arpa", ".localhost"];
const METADATA_HOSTS = new Set(["metadata.google.internal"]);

const MESSAGES = {
  blocked: "Access to this address is not allowed",
  too_many_redirects: "Too many redirects",
  failed: "The request could not be completed",
} as const;

/** Messages are safe to show to a model: they never name the host or a resolved address. */
export class OutboundRequestError extends Error {
  constructor(readonly code: keyof typeof MESSAGES) {
    super(MESSAGES[code]);
    this.name = "OutboundRequestError";
  }
}

const specialAddresses = new BlockList();
specialAddresses.addAddress("168.63.129.16", "ipv4");
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  specialAddresses.addSubnet(address, prefix, "ipv4");
// Public hosts do not need special-use or transition IPv6 address space.
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  specialAddresses.addSubnet(address, prefix, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

/** Cloud metadata, link-local and unspecified addresses stay closed even to trusted hosts. */
const forbiddenAddresses = new BlockList();
forbiddenAddresses.addSubnet("0.0.0.0", 8, "ipv4");
forbiddenAddresses.addSubnet("169.254.0.0", 16, "ipv4");
forbiddenAddresses.addAddress("100.100.100.200", "ipv4");
forbiddenAddresses.addAddress("168.63.129.16", "ipv4");
forbiddenAddresses.addAddress("192.0.0.192", "ipv4");
forbiddenAddresses.addAddress("::", "ipv6");
forbiddenAddresses.addSubnet("fe80::", 10, "ipv6");
forbiddenAddresses.addAddress("fd00:ec2::254", "ipv6");
forbiddenAddresses.addAddress("fd20:ce::254", "ipv6");
// NAT64 form of 169.254.0.0/16.
forbiddenAddresses.addSubnet("64:ff9b::a9fe:0", 112, "ipv6");

/** Fail closed for nonpublic, mapped, transition and reserved addresses (IANA registries). */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !specialAddresses.check(address, "ipv4");
  if (family !== 6 || address.includes("%")) return false;
  return globalV6.check(address, "ipv6") && !specialAddresses.check(address, "ipv6");
}

function isForbiddenAddress(address: string): boolean {
  const family = isIP(address);
  // BlockList also matches IPv4-mapped IPv6 addresses against the IPv4 rules.
  return !family || address.includes("%")
    ? true
    : forbiddenAddresses.check(address, family === 4 ? "ipv4" : "ipv6");
}

function bareHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "");
}

function normalizeHostname(hostname: string): string {
  return bareHostname(hostname).replace(/\.+$/, "").toLowerCase();
}

function isTrustedPrivateHost(hostname: string, trustedHosts: readonly string[]): boolean {
  const normalized = normalizeHostname(hostname);
  return trustedHosts.some((entry) => {
    const rule = normalizeHostname(entry.trim());
    if (!rule) return false;
    return rule.startsWith("*.")
      ? normalized.endsWith(rule.slice(1)) && normalized !== rule.slice(2)
      : normalized === rule;
  });
}

/** Stops waiting for DNS, which cannot be cancelled; late rejections remain handled. */
function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

/** Every answer must pass: a name that also points to a nonpublic address is rejected. */
async function resolveChecked(
  hostname: string,
  isAllowed: (address: string) => boolean,
  signal: AbortSignal,
): Promise<LookupAddress[]> {
  const addresses = await abortable(
    lookup(bareHostname(hostname), { all: true, verbatim: true }),
    signal,
  );
  signal.throwIfAborted();
  if (!addresses.length || addresses.some(({ address }) => !isAllowed(address)))
    throw new OutboundRequestError("blocked");
  return addresses;
}

export function resolvePublicAddresses(
  hostname: string,
  signal: AbortSignal,
): Promise<LookupAddress[]> {
  return resolveChecked(hostname, isPublicAddress, signal);
}

/** Connects only to the given addresses; TLS and Host stay bound to the original hostname. */
export function requestPinned(
  url: URL,
  addresses: LookupAddress[],
  options: {
    headers: Record<string, string>;
    signal: AbortSignal;
    method?: string;
    body?: string | Buffer;
  },
): Promise<IncomingMessage> {
  options.signal.throwIfAborted();
  const hostname = bareHostname(url.hostname);
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "http:" ? httpRequest : httpsRequest)(
      {
        hostname,
        ...(isIP(hostname) ? {} : { servername: hostname }),
        port: url.port || (url.protocol === "http:" ? 80 : 443),
        path: `${url.pathname}${url.search}`,
        method: options.method ?? "GET",
        agent: false,
        maxHeaderSize: 16_384,
        headers: options.headers,
        signal: options.signal,
        // Prevents a second DNS lookup. Node skips this for literal addresses, which callers
        // must therefore check themselves before connecting.
        lookup: (_hostname, lookupOptions, callback) => {
          if (typeof lookupOptions === "object" && lookupOptions.all) callback(null, addresses);
          else callback(null, addresses[0]!.address, addresses[0]!.family);
        },
      },
      resolve,
    );
    request.once("error", reject);
    request.end(options.body);
  });
}

export interface OutboundPolicy {
  /** Owner-configured hosts that may be private. Supports `*.example.local`. */
  trustedPrivateHosts?: readonly string[];
  httpsOnly?: boolean;
  signal: AbortSignal;
}

function parseUrl(input: string | URL, base?: URL): URL {
  try {
    return new URL(input, base);
  } catch {
    throw new OutboundRequestError("blocked");
  }
}

async function checkTarget(
  url: URL,
  trusted: boolean,
  policy: OutboundPolicy,
): Promise<LookupAddress[]> {
  const hostname = normalizeHostname(url.hostname);
  if (
    (url.protocol !== "https:" && (policy.httpsOnly || url.protocol !== "http:")) ||
    url.username ||
    url.password ||
    !hostname ||
    METADATA_HOSTS.has(hostname)
  )
    throw new OutboundRequestError("blocked");
  const isAllowed = (address: string) =>
    !isForbiddenAddress(address) && (trusted || isPublicAddress(address));
  const family = isIP(hostname);
  if (family) {
    if (!isAllowed(hostname)) throw new OutboundRequestError("blocked");
    return [{ address: hostname, family }];
  }
  if (
    !trusted &&
    (!hostname.includes(".") || PRIVATE_SUFFIXES.some((suffix) => hostname.endsWith(suffix)))
  )
    throw new OutboundRequestError("blocked");
  return resolveChecked(url.hostname, isAllowed, policy.signal);
}

function sanitizeFailure(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return signal.reason;
  // Node's network, DNS and certificate errors name internal hosts and addresses.
  return error instanceof OutboundRequestError ? error : new OutboundRequestError("failed");
}

/**
 * For URLs handed to another service, such as a rendering provider. Returns the normalized URL so
 * both sides parse the same target. The other service resolves the name again and follows its own
 * redirects, so this cannot replace network isolation for that service.
 */
export async function assertOutboundUrlAllowed(
  input: string,
  policy: OutboundPolicy,
): Promise<string> {
  try {
    const url = parseUrl(input);
    await checkTarget(
      url,
      isTrustedPrivateHost(url.hostname, policy.trustedPrivateHosts ?? []),
      policy,
    );
    return url.href;
  } catch (error) {
    throw sanitizeFailure(error, policy.signal);
  }
}

/**
 * Fetch a URL chosen by a user or model. Every hop is resolved, checked and pinned again. Private
 * targets need a trusted host on every hop, so a public page cannot redirect into the network.
 * The signal covers resolution, all redirects and reading the body.
 */
export async function fetchOutbound(
  input: string | URL,
  options: OutboundPolicy & {
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    maxRedirects?: number;
  },
): Promise<Response> {
  const { signal, maxRedirects = DEFAULT_MAX_REDIRECTS } = options;
  let { method = "GET", body } = options;
  let headers: Record<string, string> = {
    "user-agent": "Hanori/1.0",
    accept: "*/*",
    "accept-encoding": "gzip, deflate, br",
  };
  for (const [name, value] of Object.entries(options.headers ?? {}))
    headers[name.toLowerCase()] = value;
  try {
    let url = parseUrl(input);
    let trusted = true;
    for (let redirects = 0; ; redirects++) {
      trusted &&= isTrustedPrivateHost(url.hostname, options.trustedPrivateHosts ?? []);
      const addresses = await checkTarget(url, trusted, options);
      const response = await requestPinned(url, addresses, { method, headers, body, signal });
      try {
        const status = response.statusCode ?? 0;
        const location = response.headers.location;
        if (!REDIRECTS.has(status) || !location) return toResponse(response, status, signal);
        if (redirects >= maxRedirects) throw new OutboundRequestError("too_many_redirects");
        const next = parseUrl(location, url);
        if (next.origin !== url.origin) {
          const { authorization: _authorization, cookie: _cookie, ...rest } = headers;
          headers = rest;
        }
        if (method === "POST" && status < 307) {
          method = "GET";
          body = undefined;
          const { "content-type": _contentType, ...rest } = headers;
          headers = rest;
        }
        url = next;
        response.destroy();
      } catch (error) {
        response.destroy();
        throw error;
      }
    }
  } catch (error) {
    throw sanitizeFailure(error, signal);
  }
}

function toResponse(response: IncomingMessage, status: number, signal: AbortSignal): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers))
    for (const item of Array.isArray(value) ? value : [value ?? ""]) headers.append(name, item);
  if (status === 204 || status === 205 || status === 304) {
    response.destroy();
    return new Response(null, { status, headers });
  }
  return new Response(bodyStream(decodedBody(response), signal), { status, headers });
}

/** Reports the abort reason instead of a socket error, and closes the connection on cancel. */
function bodyStream(source: Readable, signal: AbortSignal): ReadableStream<Uint8Array> {
  // An abort can arrive while nobody reads the body.
  source.on("error", () => {});
  const iterator = source[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await iterator.next();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) {
          controller.error(sanitizeFailure(error, signal));
        }
      },
      cancel() {
        source.destroy();
      },
    },
    { highWaterMark: 0 },
  );
}

function decodedBody(response: IncomingMessage): Readable {
  const encoding = response.headers["content-encoding"]?.trim().toLowerCase();
  if (!encoding || encoding === "identity") return response;
  // Accept a truncated final block, as browsers and fetch do.
  const gzip = { flush: constants.Z_SYNC_FLUSH, finishFlush: constants.Z_SYNC_FLUSH };
  const decoder =
    encoding === "gzip" || encoding === "x-gzip"
      ? createGunzip(gzip)
      : encoding === "deflate"
        ? createInflate(gzip)
        : encoding === "br"
          ? createBrotliDecompress({
              flush: constants.BROTLI_OPERATION_FLUSH,
              finishFlush: constants.BROTLI_OPERATION_FLUSH,
            })
          : undefined;
  if (!decoder) throw new OutboundRequestError("failed");
  return pipeline(response, decoder, () => {});
}

/** Reads at most `maxBytes` after decompression, then closes the connection. */
export async function readResponsePrefix(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Buffer; truncated: boolean }> {
  if (!response.body) return { bytes: Buffer.alloc(0), truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  try {
    while (!truncated) {
      const { done, value } = await reader.read();
      if (done) break;
      truncated = size + value.byteLength > maxBytes;
      const chunk = truncated ? value.subarray(0, maxBytes - size) : value;
      chunks.push(chunk);
      size += chunk.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return { bytes: Buffer.concat(chunks, size), truncated };
}
