import "@/style.css";
import { i18n } from "@/i18n";
import { setTheme } from "@/lib/theme";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";
import { BotFilesPage } from "./files";

beforeEach(async () => {
  await i18n.changeLanguage("en");
  setTheme("light");
});

afterEach(() => {
  setTheme("system");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("edits and saves a file with the bundled editor", async () => {
  const saved: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/files/notes.json")) {
        if (init?.method === "PUT") saved.push(JSON.parse(String(init.body)).content);
        return Response.json({ ok: true, content: '{ "first": 1 }' });
      }
      if (url.includes("/files")) {
        return Response.json({
          ok: true,
          files: [{ name: "notes.json", path: "notes.json", size: 14, type: "file" }],
        });
      }
      return Response.json({ ok: true, data: { injectableFiles: [], maxTotalSize: 1 } });
    }),
  );

  await render(
    <MemoryRouter initialEntries={["/bots/test-id/files"]}>
      <Routes>
        <Route path="/bots/:botId/files" element={<BotFilesPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await page.getByText("notes.json").click();

  await vi.waitFor(
    () => expect(document.querySelector(".view-lines")?.textContent).toContain("first"),
    { timeout: 20_000 },
  );
  // The panel CSP blocks scripts from other origins.
  const external = [...document.querySelectorAll<HTMLScriptElement>("script[src]")].filter(
    (script) => new URL(script.src).origin !== location.origin,
  );
  expect(external).toEqual([]);

  const background = () =>
    getComputedStyle(document.querySelector(".monaco-editor-background")!).backgroundColor;
  const light = background();
  setTheme("dark");
  await vi.waitFor(() => expect(background()).not.toBe(light));

  await userEvent.click(document.querySelector(".view-lines")!);
  // A space would request completions, and Monaco throws if they arrive after the editor is gone.
  await userEvent.keyboard("{Control>}{End}{/Control}{Enter}");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await vi.waitFor(() => expect(saved).toEqual(['{ "first": 1 }\n']));
});

test("centers the hint in the editor area while no file is open", async () => {
  // Below 768px the editor area stays hidden until a file is open.
  await page.viewport(1280, 900);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("/files")
        ? Response.json({ ok: true, files: [] })
        : Response.json({ ok: true, data: { injectableFiles: [], maxTotalSize: 1 } }),
    ),
  );
  await render(
    <MemoryRouter initialEntries={["/bots/test-id/files"]}>
      <Routes>
        <Route path="/bots/:botId/files" element={<BotFilesPage />} />
      </Routes>
    </MemoryRouter>,
  );

  const hint = page.getByText("Select a file to edit");
  await expect.element(hint).toBeVisible();
  const center = (element: Element) => {
    const { left, width } = element.getBoundingClientRect();
    return left + width / 2;
  };
  const editorArea = hint.element().parentElement!.parentElement!;
  expect(Math.abs(center(hint.element()) - center(editorArea))).toBeLessThan(1);
});

test("explains the templates and creates them only after confirmation", async () => {
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/files-init")) {
        requests.push(url);
        return Response.json({ ok: true, created: [] });
      }
      return url.includes("/files")
        ? Response.json({ ok: true, files: [] })
        : Response.json({ ok: true, data: { injectableFiles: [], maxTotalSize: 1 } });
    }),
  );
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  await render(
    <MemoryRouter initialEntries={["/bots/test-id/files"]}>
      <Routes>
        <Route path="/bots/:botId/files" element={<BotFilesPage />} />
      </Routes>
    </MemoryRouter>,
  );

  const restore = async () => {
    const item = page.getByRole("button", { name: "Restore templates" });
    if (!item.query()) await page.getByRole("button", { name: "More file actions" }).click();
    await item.click();
  };
  await restore();
  expect(confirm.mock.lastCall?.[0]).toMatch(/IDENTITY\.md[\s\S]+system prompt/);
  expect(requests).toEqual([]);

  await restore();
  await vi.waitFor(() => expect(requests).toHaveLength(1));
});
