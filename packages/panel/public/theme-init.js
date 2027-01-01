// Runs before the first paint so a dark panel does not flash white. A separate file because the
// Content-Security-Policy blocks inline scripts. Keep in step with src/lib/theme.ts.
(() => {
  if (location.pathname.startsWith("/mini-app/")) return;
  let theme = null;
  try {
    theme = localStorage.getItem("cos-tool-bot.theme");
  } catch {
    // Storage can be unavailable; follow the system then.
  }
  const dark =
    theme === "dark" || (theme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
})();
