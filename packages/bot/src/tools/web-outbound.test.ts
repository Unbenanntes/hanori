import type { LookupAddress } from "node:dns";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebTools, resetWebRendererQuotaForTests } from "./web.js";

/** Synthetic DNS, and every connection is recorded and sent to one local server. */
const net = vi.hoisted(() => ({
  dns: new Map<string, string[][]>(),
  lookups: [] as string[],
  connections: [] as { host: string; addresses: string[] }[],
  port: 0,
}));

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (hostname: string): Promise<LookupAddress[]> => {
    net.lookups.push(hostname);
    const answers = net.dns.get(hostname);
    if (!answers) throw new Error(`getaddrinfo ENOTFOUND ${hostname}`);
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    return answer.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  }),
}));

vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http")>();
  return { ...actual, request: redirectToLocalServer(actual.request) };
});
vi.mock("node:https", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:https")>();
  const http = await vi.importActual<typeof import("node:http")>("node:http");
  return { ...actual, request: redirectToLocalServer(http.request) };
});

function redirectToLocalServer(request: typeof import("node:http").request) {
  return (options: import("node:http").RequestOptions, callback: never) => {
    const record = { host: options.hostname!, addresses: [] as string[] };
    options.lookup!(options.hostname!, { all: true }, (_error, addresses) => {
      record.addresses = (addresses as LookupAddress[]).map(({ address }) => address);
    });
    net.connections.push(record);
    return request(
      {
        ...options,
        hostname: "127.0.0.1",
        port: net.port,
        headers: { ...(options.headers as Record<string, string>), Host: options.hostname! },
      },
      callback,
    );
  };
}

const PUBLIC = "93.184.216.34";
let server: Server | undefined;

async function serve(listener: RequestListener) {
  server = createServer(listener);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  net.port = (server.address() as AddressInfo).port;
}

function page(args: Record<string, unknown>, config: Record<string, unknown> = {}) {
  const tools = createWebTools({
    config: { enabled: true, ...config } as never,
    timeoutConfig: { fetchPageMs: 1_000 } as never,
  });
  const execute = tools.fetch_webpage!.execute as (
    input: Record<string, unknown>,
    context: unknown,
  ) => Promise<{ error?: string; content?: string; title?: string; totalLength?: number }>;
  return execute(args, {});
}

beforeEach(() => {
  net.dns.clear();
  net.lookups.length = 0;
  net.connections.length = 0;
});
afterEach(async () => {
  vi.unstubAllGlobals();
  resetWebRendererQuotaForTests();
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

describe("fetch_webpage address validation", () => {
  it("reads a public page over a connection pinned to the checked address", async () => {
    await serve((req, res) => res.end(`<title>Page</title><body>host ${req.headers.host}</body>`));
    net.dns.set("site.example", [[PUBLIC], ["127.0.0.1"]]);
    const result = await page({ url: "http://site.example/" });
    expect(result).toMatchObject({ title: "Page", content: "host site.example" });
    expect(net.lookups).toEqual(["site.example"]);
    expect(net.connections).toEqual([{ host: "site.example", addresses: [PUBLIC] }]);
  });

  it.each([
    ["single-label name", "http://service:3000/", { service: [["172.18.0.2"]] }],
    ["single-label name with a trailing dot", "http://service.:3000/", { "service.": [[PUBLIC]] }],
    [
      "public name with a private answer",
      "http://site.example/",
      { "site.example": [["10.1.2.3"]] },
    ],
    [
      "one private answer among public ones",
      "http://site.example/",
      { "site.example": [[PUBLIC, "127.0.0.1"]] },
    ],
    ["literal private address", "http://10.1.2.3/", {}],
    ["embedded credentials", "http://user:pass@site.example/", { "site.example": [[PUBLIC]] }],
  ])("rejects a %s without connecting", async (_name, url, dns) => {
    await serve((_req, res) => res.end("internal"));
    for (const [host, answers] of Object.entries(dns)) net.dns.set(host, answers as string[][]);
    const result = await page({ url });
    expect(result.error).toContain("not allowed");
    expect(result.error).not.toMatch(/10\.1|172\.18|127\.0|service/);
    expect(net.connections).toEqual([]);
  });

  it("rejects redirects to private names and literal addresses before connecting", async () => {
    let location = "";
    await serve((_req, res) => res.writeHead(302, { Location: location }).end());
    net.dns.set("site.example", [[PUBLIC]]);
    net.dns.set("rebind.example", [["192.168.1.2"]]);
    for (location of ["http://rebind.example/", "http://127.0.0.1/", "http://[::1]/"]) {
      net.connections.length = 0;
      expect((await page({ url: "http://site.example/" })).error).toContain("not allowed");
      expect(net.connections.map(({ host }) => host)).toEqual(["site.example"]);
    }
  });

  it("stops reading an oversized body without Content-Length", async () => {
    let sent = 0;
    let closed = false;
    await serve((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.on("close", () => {
        closed = true;
      });
      const write = () => {
        while (!closed && sent < 64 * 1024 * 1024) {
          sent += 65_536;
          if (!res.write("a".repeat(65_536))) return void res.once("drain", write);
        }
        res.end();
      };
      write();
    });
    net.dns.set("site.example", [[PUBLIC]]);
    expect((await page({ url: "http://site.example/big.txt" })).totalLength).toBe(64_000);
    await expect.poll(() => closed).toBe(true);
    expect(sent).toBeLessThan(32 * 1024 * 1024);
  });

  it("bounds the decompressed size", async () => {
    const body = gzipSync(Buffer.alloc(48 * 1024 * 1024, "a"));
    await serve((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain", "Content-Encoding": "gzip" });
      res.end(body);
    });
    net.dns.set("site.example", [[PUBLIC]]);
    expect((await page({ url: "http://site.example/bomb.txt" })).totalLength).toBe(64_000);
  });

  it("applies one timeout to resolution, redirects and the body", async () => {
    await serve((req, res) => {
      if (req.url === "/body") return void res.write("unfinished");
      setTimeout(() => res.writeHead(302, { Location: "/body" }).end(), 400);
    });
    net.dns.set("site.example", [[PUBLIC]]);
    const started = Date.now();
    expect((await page({ url: "http://site.example/" })).error).toMatch(/time/i);
    expect(Date.now() - started).toBeLessThan(1_350);
  });

  it("does not expose the address in connection errors", async () => {
    await serve((_req, res) => res.destroy());
    net.dns.set("site.example", [[PUBLIC]]);
    const { error } = await page({ url: "http://site.example/" });
    expect(error).toBeTruthy();
    expect(error).not.toMatch(/\d+\.\d+\.\d+|127/);
  });
});

describe("rendering providers", () => {
  const renderer = { provider: "crawl4ai", mode: "always", baseURL: "http://renderer:11235" };

  it("does not hand a name with a private answer to the renderer or spend its quota", async () => {
    const fetchMock = vi.fn(async () => Response.json({ results: [{ markdown: "ok" }] }));
    vi.stubGlobal("fetch", fetchMock);
    net.dns.set("site.example", [["10.1.2.3"], [PUBLIC]]);
    const config = { renderer: { ...renderer, dailyCap: 1 } };
    expect((await page({ url: "http://site.example/" }, config)).error).toContain("not allowed");
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await page({ url: "http://site.example/" }, config)).content).toBe("ok");
  });

  it("checks the target of a screenshot", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    net.dns.set("site.example", [["127.0.0.1"]]);
    const tools = createWebTools({ config: { enabled: true, renderer } as never });
    const execute = tools.screenshot_webpage!.execute as (
      input: unknown,
      context: unknown,
    ) => Promise<{ error?: string }>;
    const result = await execute({ url: "http://site.example/" }, { toolCallId: "shot" });
    expect(result.error).toContain("not allowed");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
