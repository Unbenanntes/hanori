/// <reference types="@vitest/browser-playwright" />
import { ThemeSwitcher } from "@/components/theme-switcher";
import { i18n } from "@/i18n";
import { setTheme, themeStorageKey } from "@/lib/theme";
import "@/style.css";
import { afterEach, beforeEach, expect, test } from "vitest";
import { cdp, page } from "vitest/browser";
import { render } from "vitest-browser-react";

const root = document.documentElement;

async function preferSystem(value: "light" | "dark" | "") {
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value }],
  });
}

const background = () => getComputedStyle(document.body).backgroundColor;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  await preferSystem("light");
  setTheme("system");
});

afterEach(async () => {
  await preferSystem("");
  setTheme("light");
  window.localStorage.removeItem(themeStorageKey);
});

test("follows the system until a theme is chosen, and remembers the choice", async () => {
  await render(<ThemeSwitcher />);
  await expect.element(page.getByRole("radio", { name: "Match system" })).toBeChecked();
  const light = background();

  await preferSystem("dark");
  await expect.poll(() => root.classList.contains("dark")).toBe(true);
  expect(background()).not.toBe(light);

  await page.getByRole("radio", { name: "Light" }).click();
  expect(root.classList.contains("dark")).toBe(false);
  expect(background()).toBe(light);
  expect(window.localStorage.getItem(themeStorageKey)).toBe("light");

  await preferSystem("light");
  await page.getByRole("radio", { name: "Dark" }).click();
  expect(root.classList.contains("dark")).toBe(true);
  expect(getComputedStyle(root).colorScheme).toBe("dark");
});

test("applies a change made in another tab", async () => {
  await render(<ThemeSwitcher />);
  window.localStorage.setItem(themeStorageKey, "dark");
  window.dispatchEvent(new StorageEvent("storage", { key: themeStorageKey }));
  expect(root.classList.contains("dark")).toBe(true);
  await expect.element(page.getByRole("radio", { name: "Dark" })).toBeChecked();
});

// The script runs before the first paint and repeats the decision of lib/theme.ts.
test.each([
  ["dark", "light", true],
  ["light", "dark", false],
  [null, "dark", true],
  [null, "light", false],
] as const)("starts with stored %s and system %s", async (stored, system, dark) => {
  await preferSystem(system);
  if (stored) window.localStorage.setItem(themeStorageKey, stored);
  else window.localStorage.removeItem(themeStorageKey);
  root.classList.toggle("dark", !dark);

  const script = document.createElement("script");
  script.src = "/theme-init.js";
  await new Promise((resolve, reject) => {
    script.onload = resolve;
    script.onerror = reject;
    document.head.append(script);
  });
  script.remove();
  expect(root.classList.contains("dark")).toBe(dark);
});
