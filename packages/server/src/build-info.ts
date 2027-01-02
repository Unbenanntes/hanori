import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** What the image was built from. Every part is null when the build did not record it. */
export interface BuildInfo {
  /** Product version from the root package.json, e.g. "0.34.0". */
  release: string | null;
  /** Commits after the one that set `release`; 0 means exactly that release. */
  commitsSinceRelease: number | null;
  builtAt: string | null;
  /** GitHub "owner/name" the image was built from. */
  repository: string | null;
}

export const UNKNOWN_BUILD: BuildInfo = {
  release: null,
  commitsSinceRelease: null,
  builtAt: null,
  repository: null,
};

/** Reads the file that scripts/write-deployment-version.mjs puts into the image. */
export function readBuildInfo(
  readFile: () => string = () => readFileSync(resolve(process.cwd(), "build-info.json"), "utf8"),
): BuildInfo {
  try {
    const value = JSON.parse(readFile()) as Partial<Record<keyof BuildInfo, unknown>>;
    const text = (input: unknown) => (typeof input === "string" && input ? input : null);
    return {
      release: text(value.release),
      commitsSinceRelease: Number.isSafeInteger(value.commitsSinceRelease)
        ? (value.commitsSinceRelease as number)
        : null,
      builtAt: text(value.builtAt),
      repository: text(value.repository),
    };
  } catch {
    return UNKNOWN_BUILD;
  }
}
