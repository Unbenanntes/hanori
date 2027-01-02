import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { parse } from "yaml";

const repository = new URL("../", import.meta.url);
const SHA = "a".repeat(40);
let directory;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "hanori-build-info-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function write(env) {
  mkdirSync(join(directory, "scripts"), { recursive: true });
  const script = join(directory, "scripts/write-deployment-version.mjs");
  cpSync(new URL("scripts/write-deployment-version.mjs", repository), script);
  writeFileSync(join(directory, "package.json"), '{ "version": "1.2.3" }');
  execFileSync(process.execPath, [script], {
    env: { PATH: process.env.PATH, APP_VERSION: SHA, ...env },
  });
  return JSON.parse(readFileSync(join(directory, "build-info.json"), "utf8"));
}

test("records the release, the commit count, the repository and the build time", () => {
  const before = Date.now();
  const info = write({ COMMITS_SINCE_RELEASE: "15", SOURCE_REPOSITORY: "example/project" });
  expect(info).toEqual({
    release: "1.2.3",
    commitsSinceRelease: 15,
    builtAt: expect.any(String),
    repository: "example/project",
  });
  expect(Date.parse(info.builtAt)).toBeGreaterThanOrEqual(before);
  // Health checks and the server-side rollout compare this file exactly.
  expect(readFileSync(join(directory, "deployment-version"), "utf8")).toBe(`${SHA}\n`);
});

test("leaves unknown parts empty for local builds and malformed values", () => {
  const unknown = { commitsSinceRelease: null, repository: null };
  expect(write({})).toMatchObject(unknown);
  expect(
    write({ COMMITS_SINCE_RELEASE: "many", SOURCE_REPOSITORY: "https://example.test/x" }),
  ).toMatchObject(unknown);
  expect(write({ COMMITS_SINCE_RELEASE: "0" }).commitsSinceRelease).toBe(0);
});

test("the deployment counts commits from the one that set the version", () => {
  const workflow = parse(readFileSync(new URL(".github/workflows/deploy.yml", repository), "utf8"));
  const { run } = workflow.jobs.build.steps.find(({ id }) => id === "release");
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args],
      {
        cwd: directory,
      },
    );
  const commit = (content) => {
    writeFileSync(join(directory, "package.json"), content);
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "fixture");
  };
  const count = () => {
    const output = join(directory, ".git/output");
    writeFileSync(output, "");
    const { status } = spawnSync("bash", ["-eo", "pipefail", "-c", run], {
      cwd: directory,
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: output },
    });
    return status === 0 ? readFileSync(output, "utf8").trim() : "failed";
  };
  const manifest = (version, name = "fixture") =>
    `{\n  "version": "${version}",\n  "name": "${name}"\n}\n`;

  git("init", "-q");
  commit("{}\n");
  expect(count()).toBe("failed");
  commit(manifest("1.2.3"));
  expect(count()).toBe("commits=0");
  commit(manifest("1.2.3", "renamed"));
  commit(manifest("1.2.3", "renamed"));
  expect(count()).toBe("commits=2");
  commit(manifest("1.3.0"));
  expect(count()).toBe("commits=0");
});
