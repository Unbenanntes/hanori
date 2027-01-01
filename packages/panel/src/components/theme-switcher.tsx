import { setTheme, themes, useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { Monitor, Moon, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";

const icons = { system: Monitor, light: Sun, dark: Moon };

export function ThemeSwitcher({ className }: { className?: string }) {
  const { t } = useTranslation("common");
  const current = useTheme();

  return (
    <fieldset className={cn("bg-surface-subtle flex gap-1 rounded-lg p-1", className)}>
      <legend className="sr-only">{t("theme.label")}</legend>
      {themes.map((theme) => {
        const Icon = icons[theme];
        return (
          <label
            key={theme}
            title={t(`theme.${theme}`)}
            className="text-muted-foreground hover:text-foreground has-checked:bg-card dark:has-checked:bg-muted has-checked:text-foreground has-focus-visible:ring-ring relative flex h-8 flex-1 cursor-pointer items-center justify-center rounded-md has-checked:shadow-sm has-focus-visible:ring-2"
          >
            <input
              type="radio"
              name="theme"
              value={theme}
              checked={current === theme}
              onChange={() => setTheme(theme)}
              aria-label={t(`theme.${theme}`)}
              className="absolute inset-0 cursor-pointer appearance-none outline-none"
            />
            <Icon className="size-4" aria-hidden="true" />
          </label>
        );
      })}
    </fieldset>
  );
}
