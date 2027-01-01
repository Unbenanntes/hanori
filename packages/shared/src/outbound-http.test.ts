import type { LookupAddress } from "node:dns";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertOutboundUrlAllowed,
  fetchOutbound,
  isPublicAddress,
  readResponsePrefix,
} from "./outbound-http.js";

/** Synthetic DNS, and every connection is recorded and sent to one local server. */
const net = vi.hoisted(() => ({
  dns: new Map<string, string[][]>(),
  lookups: [] as string[],
  connections: [] as {
    host: string;
    addresses: string[];
    tls: boolean;
    servername?: string;
  }[],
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
  return { ...actual, request: redirectToLocalServer(actual.request, false) };
});
vi.mock("node:https", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:https")>();
  const http = await vi.importActual<typeof import("node:http")>("node:http");
  return { ...actual, request: redirectToLocalServer(http.request, true) };
});

function redirectToLocalServer(request: typeof import("node:http").request, tls: boolean) {
  return (options: import("node:https").RequestOptions, callback: never) => {
    const record = {
      host: options.hostname!,
      addresses: [] as string[],
      tls,
      servername: options.servername,
    };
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

const signal = () => AbortSignal.timeout(2_000);
const get = (url: string, options: Partial<Parameters<typeof fetchOutbound>[1]> = {}) =>
  fetchOutbound(url, { signal: signal(), ...options });
const blocked = { code: "blocked", message: "Access to this address is not allowed" };

beforeEach(() => {
  net.dns.clear();
  net.lookups.length = 0;
  net.connections.length = 0;
});
afterEach(async () => {
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

describe("public address policy", () => {
  it.each([
    "0.1.2.3",
    "10.1.2.3",
    "100.64.0.1",
    "100.127.255.254",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.254",
    "192.0.0.192",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.19.255.254",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "255.255.255.255",
    "168.63.129.16",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:8.8.8.8",
    "64:ff9b::a00:1",
    "2001::1",
    "2001:db8::1",
    "2002:7f00:1::1",
    "fc00::1",
    "fd00:ec2::254",
    "fe80::1",
    "fe80::1%en0",
    "ff02::1",
    "3fff::1",
    "not-an-address",
  ])("blocks special-use address %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([
    "8.8.8.8",
    "1.1.1.1",
    "100.128.0.1",
    "172.32.0.1",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
  ])("accepts public address %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
});

describe("target checks", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "169.254.169.254",
    "100.64.0.1",
    "fd12:3456::1",
    "fe80::1",
    "::1",
    "::ffff:10.1.2.3",
  ])("rejects a public name that resolves to %s", async (address) => {
    for (const answer of [[address], [PUBLIC, address]]) {
      net.dns.set("site.example", [answer]);
      await expect(get("http://site.example/")).rejects.toMatchObject(blocked);
    }
    expect(net.connections).toEqual([]);
  });

  it.each([
    "http://127.0.0.1/",
    "http://127.1/",
    "http://2130706433/",
    "http://0x7f000001/",
    "http://10.1.2.3/",
    "http://169.254.169.254/",
    "http://[::1]/",
    "http://[::ffff:10.1.2.3]/",
    "http://0.0.0.0/",
    "http://metadata.google.internal/",
    "http://metadata.google.internal./",
    "ftp://site.example/",
    "file:///etc/hostname",
    "http://user@site.example/",
    "http://:secret@site.example/",
    "not a url",
  ])("rejects %s without resolving or connecting", async (url) => {
    await expect(get(url)).rejects.toMatchObject(blocked);
    await expect(assertOutboundUrlAllowed(url, { signal: signal() })).rejects.toMatchObject(
      blocked,
    );
    expect(net.lookups).toEqual([]);
    expect(net.connections).toEqual([]);
  });

  it.each(["service", "service.", "nas.local", "api.internal", "nas.home.arpa", "app.localhost"])(
    "rejects the local name %s even when it resolves publicly",
    async (host) => {
      net.dns.set(host, [[PUBLIC]]);
      await expect(get(`http://${host}/`)).rejects.toMatchObject(blocked);
      expect(net.lookups).toEqual([]);
    },
  );

  it("can require HTTPS on every hop", async () => {
    await serve((_req, res) => res.writeHead(302, { Location: "http://site.example/" }).end());
    net.dns.set("site.example", [[PUBLIC]]);
    const httpsOnly = true;
    await expect(get("http://site.example/", { httpsOnly })).rejects.toMatchObject(blocked);
    expect(net.connections).toEqual([]);
    await expect(get("https://site.example/", { httpsOnly })).rejects.toMatchObject(blocked);
    expect(net.connections).toHaveLength(1);
  });

  it("returns the normalized URL for other services", async () => {
    net.dns.set("site.example", [[PUBLIC]]);
    await expect(
      assertOutboundUrlAllowed("HTTP://Site.Example\\path", { signal: signal() }),
    ).resolves.toBe("http://site.example/path");
  });

  it("hides DNS and connection details", async () => {
    await serve((_req, res) => res.destroy());
    net.dns.set("site.example", [[PUBLIC]]);
    for (const url of ["http://missing.example/", "http://site.example/"])
      await expect(get(url)).rejects.toMatchObject({
        code: "failed",
        message: "The request could not be completed",
      });
  });
});

describe("trusted private hosts", () => {
  it("reaches trusted names, wildcards and literal addresses", async () => {
    await serve((_req, res) => res.end("private"));
    net.dns.set("nas", [["192.168.1.2"]]);
    net.dns.set("api.home.arpa", [["10.1.2.3"]]);
    const trustedPrivateHosts = [" NAS ", "*.home.arpa", "192.168.1.20", "fd12::1", "localhost"];
    net.dns.set("localhost", [["127.0.0.1"]]);
    for (const host of ["nas:5000", "api.home.arpa", "192.168.1.20", "[fd12::1]", "localhost"])
      expect(await (await get(`http://${host}/`, { trustedPrivateHosts })).text()).toBe("private");
    net.dns.set("home.arpa", [["10.1.2.3"]]);
    await expect(get("http://home.arpa/", { trustedPrivateHosts })).rejects.toMatchObject(blocked);
  });

  it.each([
    "169.254.169.254",
    "::ffff:169.254.169.254",
    "fd00:ec2::254",
    "fe80::1%eth0",
    "100.100.100.200",
    "0.0.0.0",
  ])("keeps %s closed for a trusted name", async (address) => {
    net.dns.set("nas.home.arpa", [["192.168.1.2", address]]);
    const trustedPrivateHosts = ["nas.home.arpa"];
    await expect(get("http://nas.home.arpa/", { trustedPrivateHosts })).rejects.toMatchObject(
      blocked,
    );
    expect(net.connections).toEqual([]);
  });

  it("keeps metadata targets closed when they are listed themselves", async () => {
    const trustedPrivateHosts = ["169.254.169.254", "metadata.google.internal", "fd00:ec2::254"];
    for (const host of ["169.254.169.254", "metadata.google.internal", "[fd00:ec2::254]"])
      await expect(get(`http://${host}/`, { trustedPrivateHosts })).rejects.toMatchObject(blocked);
  });

  it("follows redirects between trusted hosts but not from a public host", async () => {
    await serve((req, res) => {
      if (req.url === "/start") res.writeHead(302, { Location: "http://files.home.arpa/" }).end();
      else if (req.url === "/out")
        res.writeHead(302, { Location: "http://site.example/start" }).end();
      else res.end("private");
    });
    net.dns.set("nas.home.arpa", [["192.168.1.2"]]);
    net.dns.set("files.home.arpa", [["192.168.1.3"]]);
    net.dns.set("site.example", [[PUBLIC]]);
    const options = { trustedPrivateHosts: ["*.home.arpa"] };
    expect(await (await get("http://nas.home.arpa/start", options)).text()).toBe("private");
    for (const url of ["http://site.example/start", "http://nas.home.arpa/out"]) {
      net.connections.length = 0;
      await expect(get(url, options)).rejects.toMatchObject(blocked);
      expect(net.connections.at(-1)!.host).toBe("site.example");
    }
  });
});

describe("requests", () => {
  it("connects only to the checked answers and keeps the hostname for TLS and Host", async () => {
    await serve((req, res) => res.end(req.headers.host));
    net.dns.set("site.example", [[PUBLIC, "2606:4700:4700::1111"], ["127.0.0.1"]]);
    expect(await (await get("https://site.example/")).text()).toBe("site.example");
    expect(net.lookups).toEqual(["site.example"]);
    expect(net.connections).toEqual([
      {
        host: "site.example",
        addresses: [PUBLIC, "2606:4700:4700::1111"],
        tls: true,
        servername: "site.example",
      },
    ]);
  });

  it("follows relative and cross-scheme redirects, checking every hop", async () => {
    await serve((req, res) => {
      if (req.url === "/a") res.writeHead(301, { Location: "https://www.site.example/b" }).end();
      else if (req.url === "/b") res.writeHead(307, { Location: "c?x=1" }).end();
      else res.end(req.url);
    });
    net.dns.set("site.example", [[PUBLIC]]);
    net.dns.set("www.site.example", [[PUBLIC]]);
    expect(await (await get("http://site.example/a")).text()).toBe("/c?x=1");
    expect(net.connections.map(({ host, tls }) => [host, tls])).toEqual([
      ["site.example", false],
      ["www.site.example", true],
      ["www.site.example", true],
    ]);
    expect(net.lookups).toHaveLength(3);
  });

  it.each(["http://10.1.2.3/", "http://127.0.0.1/", "http://rebind.example/", "http://service/"])(
    "does not connect when a public page redirects to %s",
    async (location) => {
      await serve((_req, res) => res.writeHead(302, { Location: location }).end());
      net.dns.set("site.example", [[PUBLIC]]);
      net.dns.set("rebind.example", [["192.168.1.2"]]);
      net.dns.set("service", [["172.18.0.2"]]);
      await expect(get("http://site.example/")).rejects.toMatchObject(blocked);
      expect(net.connections.map(({ host }) => host)).toEqual(["site.example"]);
    },
  );

  it("stops after the redirect limit", async () => {
    await serve((_req, res) => res.writeHead(302, { Location: "/" }).end());
    net.dns.set("site.example", [[PUBLIC]]);
    await expect(get("http://site.example/")).rejects.toMatchObject({ code: "too_many_redirects" });
    expect(net.connections).toHaveLength(6);
  });

  it("drops credentials across origins and turns a redirected POST into GET", async () => {
    const seen: unknown[] = [];
    await serve((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        seen.push([req.method, req.headers.authorization, Buffer.concat(chunks).toString()]);
        const next = { "/a": "/b", "/b": "http://other.example/c" }[req.url!];
        if (next) res.writeHead(req.url === "/a" ? 307 : 302, { Location: next }).end();
        else res.end("done");
      });
    });
    net.dns.set("site.example", [[PUBLIC]]);
    net.dns.set("other.example", [[PUBLIC]]);
    const headers = { Authorization: "Bearer synthetic" };
    await get("http://site.example/a", { method: "POST", body: "data", headers });
    expect(seen).toEqual([
      ["POST", "Bearer synthetic", "data"],
      ["POST", "Bearer synthetic", "data"],
      ["GET", undefined, ""],
    ]);
  });

  it("stops waiting for DNS when the signal aborts", async () => {
    const controller = new AbortController();
    net.dns.set("site.example", [[PUBLIC]]);
    const pending = get("http://site.example/", { signal: controller.signal });
    controller.abort(new Error("stopped"));
    await expect(pending).rejects.toThrow("stopped");
    expect(net.connections).toEqual([]);
  });

  it("reports the abort reason while the body is pending, read or unread", async () => {
    await serve((_req, res) => void res.write("start"));
    net.dns.set("site.example", [[PUBLIC]]);
    for (const readEarly of [true, false]) {
      const controller = new AbortController();
      const response = await get("http://site.example/", { signal: controller.signal });
      const early = readEarly ? expect(response.text()).rejects.toThrow("stopped") : undefined;
      setTimeout(() => controller.abort(new Error("stopped")), 30);
      await new Promise((resolve) => setTimeout(resolve, 60));
      await (early ?? expect(response.text()).rejects.toThrow("stopped"));
    }
  });
});

describe("bodies", () => {
  it.each([
    ["gzip", gzipSync],
    ["deflate", deflateSync],
    ["br", brotliCompressSync],
  ] as const)("decodes %s and bounds the decoded size", async (encoding, compress) => {
    await serve((req, res) => {
      res.writeHead(200, { "Content-Encoding": encoding });
      res.end(compress(req.url === "/big" ? Buffer.alloc(8 * 1024 * 1024, "a") : "小页面"));
    });
    net.dns.set("site.example", [[PUBLIC]]);
    expect(await (await get("http://site.example/")).text()).toBe("小页面");
    const { bytes, truncated } = await readResponsePrefix(
      await get("http://site.example/big"),
      100_000,
    );
    expect([bytes.byteLength, truncated]).toEqual([100_000, true]);
  });

  it("closes the connection at the limit without Content-Length", async () => {
    let closed = false;
    await serve((_req, res) => {
      res.on("close", () => {
        closed = true;
      });
      const write = () => {
        while (!closed) if (!res.write("a".repeat(65_536))) return void res.once("drain", write);
      };
      write();
    });
    net.dns.set("site.example", [[PUBLIC]]);
    const { bytes } = await readResponsePrefix(await get("http://site.example/"), 100_000);
    expect(bytes.byteLength).toBe(100_000);
    await expect.poll(() => closed).toBe(true);
  });

  it("reports an exact fit as complete and handles empty responses", async () => {
    await serve((req, res) => {
      if (req.url === "/empty") res.writeHead(204).end();
      else res.end("12345");
    });
    net.dns.set("site.example", [[PUBLIC]]);
    const exact = await readResponsePrefix(await get("http://site.example/"), 5);
    expect([exact.bytes.toString(), exact.truncated]).toEqual(["12345", false]);
    const empty = await readResponsePrefix(await get("http://site.example/empty"), 5);
    expect([empty.bytes.byteLength, empty.truncated]).toEqual([0, false]);
  });
});
