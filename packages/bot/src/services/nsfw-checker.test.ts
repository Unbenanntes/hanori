import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { NsfwChecker } from "./nsfw-checker.js";

const { lookup, request } = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("node:https", () => ({ request }));

function serveImage(status: number, headers: Record<string, string>, body?: Buffer) {
  lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  request.mockImplementation((_options, callback) =>
    Object.assign(new EventEmitter(), {
      end: () => {
        const response = Object.assign(new PassThrough(), { statusCode: status, headers });
        response.end(body);
        queueMicrotask(() => callback(response));
      },
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("NsfwChecker", () => {
  it("persists real scores and reuses successful classification for the same bytes", async () => {
    const scores = { porn: 0.4, sexy: 0.2, hentai: 0, neutral: 0.4, drawing: 0 };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(scores));
    vi.stubGlobal("fetch", fetchMock);
    const bytes = await sharp({
      create: { width: 8, height: 8, channels: 3, background: "white" },
    })
      .png()
      .toBuffer();
    const checker = new NsfwChecker({ apiUrl: "http://nsfw.test/" });
    const result = await checker.checkImageBytes(bytes);
    expect(result).toEqual({ status: "checked", isNsfw: true, scores });
    expect(await checker.checkImageBytes(bytes)).toEqual(result);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, request] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://nsfw.test/classify");
    expect(request.method).toBe("POST");
    const image = request.body.get("image") as Blob;
    expect(image.type).toBe("image/jpeg");
    expect((await sharp(Buffer.from(await image.arrayBuffer())).metadata()).format).toBe("jpeg");
  });

  it("does not cache failures so a recovered classifier can check the same image", async () => {
    const scores = { porn: 0, sexy: 0, hentai: 0, neutral: 1, drawing: 0 };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(Response.json(scores));
    vi.stubGlobal("fetch", fetchMock);
    const bytes = await sharp({
      create: { width: 8, height: 8, channels: 3, background: "white" },
    })
      .jpeg()
      .toBuffer();
    const checker = new NsfwChecker({ apiUrl: "http://nsfw.test" });
    expect(await checker.checkImageBytes(bytes)).toMatchObject({ status: "failed", scores: null });
    expect(await checker.checkImageBytes(bytes)).toEqual({
      status: "checked",
      isNsfw: false,
      scores,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the photo covered when the optional Compose service cannot be reached", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("getaddrinfo ENOTFOUND nsfw-api"));
    vi.stubGlobal("fetch", fetchMock);
    const checker = new NsfwChecker({ apiUrl: "http://nsfw-api:3000" });
    const bytes = await sharp({ create: { width: 1, height: 1, channels: 3, background: "white" } })
      .png()
      .toBuffer();
    await expect(checker.checkImageBytes(bytes)).resolves.toEqual({
      status: "failed",
      isNsfw: true,
      scores: null,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("blocks a redirect to a metadata endpoint before fetching it", async () => {
    serveImage(302, { location: "http://169.254.169.254/latest/meta-data" });
    const result = await new NsfwChecker({ apiUrl: "http://nsfw.test" }).checkImageUrl(
      "https://image.test/image.jpg",
    );
    expect(result).toMatchObject({ status: "failed", scores: null, isNsfw: true });
    expect(request).toHaveBeenCalledOnce();
  });

  it("does not connect to an image host that resolves to a private address", async () => {
    serveImage(200, { "content-type": "image/jpeg" });
    lookup.mockResolvedValue([{ address: "10.1.2.3", family: 4 }]);
    const checker = new NsfwChecker({ apiUrl: "http://nsfw.test" });
    await expect(checker.readImageUrl("https://image.test/image.jpg")).rejects.toThrow(
      "not allowed",
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("covers an image when the classifier fails without inventing a safe score", async () => {
    serveImage(
      200,
      { "content-type": "image/jpeg" },
      await sharp({ create: { width: 8, height: 8, channels: 3, background: "white" } })
        .jpeg()
        .toBuffer(),
    );
    const classifier = vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", classifier);
    const result = await new NsfwChecker({ apiUrl: "http://nsfw.test" }).checkImageUrl(
      "https://image.test/image.jpg",
    );
    expect(result).toMatchObject({ isNsfw: true, status: "failed", scores: null });
    expect(classifier).toHaveBeenCalledOnce();
  });

  it("rejects an invalid successful classifier response", async () => {
    serveImage(
      200,
      { "content-type": "image/jpeg" },
      await sharp({ create: { width: 8, height: 8, channels: 3, background: "white" } })
        .jpeg()
        .toBuffer(),
    );
    const classifier = vi.fn().mockResolvedValue(Response.json({}));
    vi.stubGlobal("fetch", classifier);
    const result = await new NsfwChecker({ apiUrl: "http://nsfw.test" }).checkImageUrl(
      "https://image.test/image.jpg",
    );
    expect(result).toMatchObject({ isNsfw: true, status: "failed", scores: null });
    expect(classifier).toHaveBeenCalledOnce();
  });
});
