import { useSyncExternalStore } from "react";

export const themes = ["system", "light", "dark"] as const;
export type Theme = (typeof themes)[number];

// public/theme-init.js reads the same key before the first paint.
export const themeStorageKey = "cos-tool-bot.theme";

const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

function readStoredTheme(): Theme {
  try {
    const stored = window.localStorage.getItem(themeStorageKey);
    return themes.find((theme) => theme === stored) ?? "system";
  } catch {
    return "system";
  }
}

let current = readStoredTheme();

function isDark() {
  return current === "dark" || (current === "system" && systemDark.matches);
}

function apply() {
  // The Mini App takes its colors from Telegram.
  if (!window.location.pathname.startsWith("/mini-app/")) {
    const root = document.documentElement;
    root.classList.toggle("dark", isDark());
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", getComputedStyle(root).getPropertyValue("--color-background"));
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setTheme(theme: Theme) {
  current = theme;
  try {
    window.localStorage.setItem(themeStorageKey, theme);
  } catch {
    // The choice still applies to this session when storage is unavailable.
  }
  apply();
}

systemDark.addEventListener("change", apply);
window.addEventListener("storage", (event) => {
  if (event.key !== themeStorageKey) return;
  current = readStoredTheme();
  apply();
});
apply();

export function useTheme() {
  return useSyncExternalStore(subscribe, () => current);
}

export function useIsDark() {
  return useSyncExternalStore(subscribe, isDark);
}
