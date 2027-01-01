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
  await userEvent.keyboard("{Control>}{End}{/Control} ");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await vi.waitFor(() => expect(saved).toEqual(['{ "first": 1 } ']));
});
