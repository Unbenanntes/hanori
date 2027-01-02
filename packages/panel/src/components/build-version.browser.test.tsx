import { i18n } from "@/i18n";
import { buildLabel } from "@/lib/build-info";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";
import { BuildVersion } from "./build-version";

const build = {
  release: "1.2.3",
  commitsSinceRelease: 15,
  commit: "0123456789abcdef0123456789abcdef01234567",
  builtAt: "2030-01-02T03:04:00Z",
};
const respond = (data: unknown) => Response.json({ ok: true, data });
const fetchMock = vi.fn();

beforeEach(async () => {
  await i18n.changeLanguage("en");
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

test.each([
  ["a release", { commitsSinceRelease: 0 }, "v1.2.3"],
  ["commits after a release", {}, "v1.2.3+15 · 0123456"],
  ["an unknown commit count", { commitsSinceRelease: null }, "v1.2.3 · 0123456"],
  ["an unknown release", { release: null }, "0123456"],
  ["an unknown build", { release: null, commit: null }, null],
])("labels %s", (_name, change, label) => {
  expect(buildLabel({ ...build, ...change })).toBe(label);
});

test("shows the version with its build time and keeps the full commit at hand", async () => {
  fetchMock.mockResolvedValue(respond(build));
  await render(<BuildVersion showTime />);
  const label = page.getByText("v1.2.3+15 · 0123456 · built Jan 2, 2030, 3:04 AM");
  await expect.element(label).toBeVisible();
  await expect.element(label).toHaveAttribute("title", expect.stringContaining(build.commit));
  expect(fetchMock).toHaveBeenCalledWith("/api/build-info");
});

test("notices a deployment when the tab becomes visible again", async () => {
  fetchMock.mockImplementation(async () => respond(build));
  await render(<BuildVersion />);
  await expect.element(page.getByText("v1.2.3+15 · 0123456", { exact: true })).toBeVisible();
  fetchMock.mockImplementation(async () =>
    respond({ ...build, release: "1.3.0", commitsSinceRelease: 0 }),
  );
  document.dispatchEvent(new Event("visibilitychange"));
  await expect.element(page.getByText("v1.3.0", { exact: true })).toBeVisible();
});

test.each([
  ["the request fails", () => Promise.reject(new Error("offline"))],
  ["the server has no such endpoint", async () => new Response(null, { status: 404 })],
  ["nothing is known", async () => respond({ ...build, release: null, commit: null })],
])("shows nothing when %s", async (_name, answer) => {
  fetchMock.mockImplementation(answer);
  const { container } = await render(<BuildVersion showTime />);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(container.textContent).toBe("");
});
