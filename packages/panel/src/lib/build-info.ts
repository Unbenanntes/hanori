import { useEffect, useState } from "react";

export interface PanelBuildInfo {
  release: string | null;
  commitsSinceRelease: number | null;
  commit: string | null;
  builtAt: string | null;
}

/**
 * "v1.2.3" for exactly that release, "v1.2.3+4 · 0123456" four commits later.
 * Without a commit count the version alone could be wrong, so the commit is shown as well.
 */
export function buildLabel(build: Omit<PanelBuildInfo, "builtAt">): string | null {
  const commits = build.commitsSinceRelease;
  const release = build.release && `v${build.release}${commits ? `+${commits}` : ""}`;
  const commit = release && commits === 0 ? null : build.commit?.slice(0, 7);
  return [release, commit].filter(Boolean).join(" · ") || null;
}

export function formatBuildTime(value: string, language: string): string {
  return new Date(value).toLocaleString(language, { dateStyle: "medium", timeStyle: "short" });
}

/** Asks again when the tab becomes visible, because a tab can stay open across deployments. */
export function useBuildInfo(): PanelBuildInfo | null {
  const [build, setBuild] = useState<PanelBuildInfo | null>(null);
  useEffect(() => {
    let active = true;
    const load = async () => {
      if (document.visibilityState === "hidden") return;
      try {
        const response = await fetch("/api/build-info");
        if (!response.ok) return;
        const body = (await response.json()) as { data?: PanelBuildInfo };
        if (active && body.data) setBuild(body.data);
      } catch {
        // The version is a hint; nothing on the page depends on it.
      }
    };
    void load();
    document.addEventListener("visibilitychange", load);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", load);
    };
  }, []);
  return build;
}
