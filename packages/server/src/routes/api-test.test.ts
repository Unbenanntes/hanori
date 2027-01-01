import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { apiTestRoutes, resolveApiTestUrl } from "./api-test.js";

describe("resolveApiTestUrl", () => {
  it("joins a relative endpoint to the configured base URL", () => {
    expect(resolveApiTestUrl("https://api.example.com/v1/", "/models")).toBe(
      "https://api.example.com/v1/models",
    );
  });

  it("accepts a complete request URL", () => {
    expect(resolveApiTestUrl("https://api.example.com/v1", "http://localhost:11434/api/tags")).toBe(
      "http://localhost:11434/api/tags",
    );
  });

  it("does not require a base URL for a complete request URL", () => {
    expect(resolveApiTestUrl("", "http://localhost:11434/api/tags")).toBe(
      "http://localhost:11434/api/tags",
    );
  });
});

describe("API test proxy", () => {
  const proxy = (role: string, endpoint: string) =>
    new Hono<{ Variables: { authMember: { role: string } } }>()
      .use(async (c, next) => {
        c.set("authMember", { role });
        await next();
      })
      .route("/", apiTestRoutes() as never)
      .request("/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseURL: "", endpoint, method: "GET", apiKey: "synthetic" }),
      });

  it("reaches a private service only for owners and admins", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(`${req.url} ${req.headers.authorization}`);
      if (req.url === "/redirect") res.writeHead(302, { Location: "http://127.0.0.2/" }).end();
      else res.end('{"models":[]}');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (const role of ["owner", "admin"]) {
        const response = await proxy(role, `${origin}/models`);
        expect(await response.json()).toMatchObject({ ok: true, data: { models: [] } });
      }
      expect(seen).toEqual(["/models Bearer synthetic", "/models Bearer synthetic"]);
      const denied = await proxy("editor", `${origin}/models`);
      expect(denied.status).toBe(502);
      expect(await denied.json()).toMatchObject({
        error: "Request failed: Access to this address is not allowed",
      });
      expect(seen).toHaveLength(2);
      expect((await proxy("owner", `${origin}/redirect`)).status).toBe(502);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("keeps cloud metadata closed for owners", async () => {
    expect((await proxy("owner", "http://169.254.169.254/latest")).status).toBe(502);
  });
});
