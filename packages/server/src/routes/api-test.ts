import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { fetchOutbound, readResponsePrefix } from "@cos-tool-bot/shared/outbound-http";
import { z } from "zod";
import { ownerOrAdmin, type AuthVariables } from "../middleware/better-auth.js";

const MAX_RESPONSE_SIZE = 1024 * 1024; // 1MB
const REQUEST_TIMEOUT_MS = 120_000;

const proxySchema = z.object({
  baseURL: z.union([z.literal(""), z.string().url()]),
  apiKey: z.string().optional(),
  endpoint: z.string().min(1),
  method: z.enum(["GET", "POST"]),
  body: z.unknown().optional(),
});

export function resolveApiTestUrl(baseURL: string, endpoint: string): string {
  const target = endpoint.trim();
  if (/^https?:\/\//i.test(target)) return new URL(target).toString();
  if (!baseURL) throw new Error("A base URL is required for relative endpoints");
  return `${baseURL.replace(/\/+$/, "")}/${target.replace(/^\/+/, "")}`;
}

export function apiTestRoutes() {
  return new Hono<{ Variables: AuthVariables }>().post(
    "/proxy",
    zValidator("json", proxySchema),
    async (c) => {
      const { baseURL, apiKey, endpoint, method, body } = c.req.valid("json");

      try {
        const url = resolveApiTestUrl(baseURL, endpoint);
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

        // Owners and admins may test a private model service, but only the host they entered:
        // redirects elsewhere in the network stay closed, as do cloud metadata addresses.
        const trustedPrivateHosts = ownerOrAdmin.has(c.get("authMember").role)
          ? [new URL(url).hostname]
          : [];
        const res = await fetchOutbound(url, {
          method,
          headers,
          body: method === "POST" && body !== undefined ? JSON.stringify(body) : undefined,
          trustedPrivateHosts,
          signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        });

        if (!res.body) {
          return c.json({
            ok: true as const,
            status: res.status,
            data: null,
          });
        }

        const { bytes, truncated } = await readResponsePrefix(res, MAX_RESPONSE_SIZE);
        const text = new TextDecoder().decode(bytes);

        let data: unknown;
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }

        return c.json({
          ok: true as const,
          status: res.status,
          truncated,
          data,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return c.json({ ok: false as const, error: `Request failed: ${msg}` }, 502);
      }
    },
  );
}
