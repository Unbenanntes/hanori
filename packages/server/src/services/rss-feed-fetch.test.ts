import { createServer, type Server } from "node:http";
import { afterEach, expect, it } from "vitest";
import { fetchRssFeed } from "./rss-feed-fetch.js";

let server: Server | undefined;
afterEach(async () => {
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

it.each(["timeout", "error", "redirect", "success"])(
  "releases native HTTP resources after %s without changing feed results",
  async (route) => {
    const responses: { path: string; closed: boolean }[] = [];
    server = createServer((req, res) => {
      const record = { path: req.url!, closed: false };
      responses.push(record);
      res.on("close", () => {
        record.closed = true;
      });
      if (req.url === "/success") {
        res.writeHead(200, { "Content-Type": "application/rss+xml; charset=utf-8" });
        res.end(
          '<rss version="2.0"><channel><title>测试订阅</title><link>https://example.com</link><description>Fixture</description><item><title>Article</title><guid>1</guid></item></channel></rss>',
        );
        return;
      }
      if (req.url === "/redirect") res.writeHead(302, { Location: "/success" });
      else res.writeHead(req.url === "/error" ? 500 : 200);
      res.flushHeaders();
      res.write("unfinished body");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    const fetched = fetchRssFeed(`http://127.0.0.1:${address.port}/${route}`, {
      timeoutMs: route === "timeout" ? 150 : 2000,
      trustedPrivateHosts: ["127.0.0.1"],
    });
    if (route === "timeout") await expect(fetched).rejects.toThrow("Request timed out after 150ms");
    else if (route === "error") await expect(fetched).rejects.toThrow("Status code 500");
    else
      await expect(fetched).resolves.toMatchObject({
        title: "测试订阅",
        items: [{ title: "Article", guid: "1" }],
      });
    await expect.poll(() => responses.every((response) => response.closed)).toBe(true);
    expect(responses.map((response) => response.path)).toEqual(
      route === "redirect" ? ["/redirect", "/success"] : [`/${route}`],
    );
  },
);

it("does not connect to a private address that is not trusted", async () => {
  let requests = 0;
  server = createServer((_req, res) => {
    requests++;
    res.end();
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test address");
  await expect(fetchRssFeed(`http://127.0.0.1:${address.port}/`)).rejects.toThrow("not allowed");
  expect(requests).toBe(0);
});

it("sends feed credentials as a header, decodes the charset and keeps them off other hosts", async () => {
  const seen: (string | undefined)[] = [];
  server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (req.url === "/private") {
      const { port } = server!.address() as { port: number };
      res.writeHead(302, { Location: `http://localhost:${port}/feed` }).end();
      return;
    }
    res.writeHead(200, { "Content-Type": 'application/rss+xml; charset="gbk"' });
    res.write('<rss version="2.0"><channel><title>');
    res.write(Buffer.from([0xb2, 0xe2, 0xca, 0xd4]));
    res.end("</title></channel></rss>");
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await expect(
    fetchRssFeed(`http://reader:p%40ss@127.0.0.1:${port}/private`, {
      trustedPrivateHosts: ["127.0.0.1", "localhost"],
    }),
  ).resolves.toMatchObject({ title: "测试" });
  expect(seen).toEqual([`Basic ${Buffer.from("reader:p@ss").toString("base64")}`, undefined]);
});
