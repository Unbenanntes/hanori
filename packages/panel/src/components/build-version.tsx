import { buildLabel, formatBuildTime, useBuildInfo } from "@/lib/build-info";
import { useTranslation } from "react-i18next";

/** The deployed version, or nothing while it is unknown. */
export function BuildVersion({
  className,
  showTime = false,
}: {
  className?: string;
  showTime?: boolean;
}) {
  const { t, i18n } = useTranslation("common");
  const build = useBuildInfo();
  const label = build && buildLabel(build);
  if (!label) return null;
  const time =
    build.builtAt &&
    t("build.builtAt", { time: formatBuildTime(build.builtAt, i18n.resolvedLanguage ?? "en") });
  return (
    <p
      className={className}
      title={[t("build.version", { version: label }), build.commit, time]
        .filter(Boolean)
        .join("\n")}
    >
      {showTime && time ? `${label} · ${time}` : label}
    </p>
  );
}
