import { describe, expect, it } from "vitest";
import { readBuildInfo, UNKNOWN_BUILD } from "./build-info.js";

describe("readBuildInfo", () => {
  it("reads what the build recorded", () => {
    const build = {
      release: "1.2.3",
      commitsSinceRelease: 0,
      builtAt: "2030-01-01T00:00:00.000Z",
      repository: "example/project",
    };
    expect(readBuildInfo(() => JSON.stringify(build))).toEqual(build);
  });

  it.each(["", "null", "[]", '{"release":5,"commitsSinceRelease":"15"}'])(
    "treats missing or malformed parts as unknown (%j)",
    (content) => expect(readBuildInfo(() => content)).toEqual(UNKNOWN_BUILD),
  );

  it("does not need the file", () => {
    expect(
      readBuildInfo(() => {
        throw new Error("missing");
      }),
    ).toEqual(UNKNOWN_BUILD);
  });
});
