import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const script = resolve("infrastructure/auto-deploy/hanori-deploy.sh");
const registry = "ghcr.io/unbenanntes";
const originalEnv = "DB_PASSWORD=fixture\nHANORI_IMAGE_TAG=v0.9.0\nCOMPOSE_PROJECT_NAME=hanori";

const directories = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

// The fake docker serves whatever version .env names, unless TEST_BROKEN lists that version.
const fakeDocker = `#!/bin/bash
printf '%s\\n' "$*" >> "$TEST_CALLS"
tag="$(sed -n 's/^HANORI_IMAGE_TAG=//p' .env)"
case "$*" in
  "compose config --images")
    printf 'caddy:2\\npgvector/pgvector:pg17\\n${registry}/hanori:%s\\n${registry}/hanori-quote-worker:%s\\n' "$tag" "$tag";;
  "pull "*) [[ "\${TEST_PULL_FAIL:-}" != 1 ]];;
  "compose run "*db-backup) [[ "\${TEST_BACKUP_FAIL:-}" != 1 ]];;
  "compose up -d")
    [[ "\${TEST_KILL_ON_UP:-}" != 1 ]] || kill -9 "$PPID"
    printf '%s' "$tag" > "$TEST_RUNNING";;
  "compose exec "*)
    version="$(cat "$TEST_RUNNING")"
    [[ "$version" != v0.9.0 ]] || version="$TEST_OLD_COMMIT"
    [[ " \${TEST_BROKEN:-} " != *" $version "* ]] || exit 1
    printf '{"ok":true,"status":"ready","version":"%s"}' "$version";;
  "image ls "*)
    printf 'caddy:2\\nghcr.io/yusixian/hanori:v0.9.0\\n'
    printf '${registry}/hanori:%s\\n' "$tag" "$TEST_OLD_COMMIT" "$(printf 'a%.0s' {1..40})";;
esac
`;

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "hanori-deploy-"));
  directories.push(directory);
  const app = join(directory, "app");
  mkdirSync(join(app, "packages/database/drizzle"), { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: app, stdio: "pipe" }).toString().trim();
  const commit = (file, text) => {
    writeFileSync(join(app, file), text);
    git("add", file);
    const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"];
    git(...identity, "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "-b", "main");
  commit(".gitignore", ".env\n.env.*\n");
  const old = commit("version.txt", "old");
  const remote = join(directory, "remote.git");
  execFileSync("git", ["clone", "--bare", app, remote], { stdio: "pipe" });
  git("remote", "add", "origin", remote);
  // Adds a commit to production and leaves the server on the commit it was on.
  const publish = (file = "version.txt", text = `new ${Math.random()}`) => {
    const before = git("rev-parse", "HEAD");
    git("checkout", "-q", "main");
    const sha = commit(file, text);
    git("push", "-q", "origin", "main:production");
    git("checkout", "-q", "--detach", before);
    return sha;
  };
  git("push", "-q", "origin", "main:production");
  git("checkout", "-q", "--detach", old);
  writeFileSync(join(app, ".env"), originalEnv, { mode: 0o600 });
  writeFileSync(join(app, "compose.caddy.yml"), "services: {}\n");

  const bin = join(directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), fakeDocker);
  writeFileSync(join(bin, "sleep"), "#!/bin/bash\nexit 0\n");
  chmodSync(join(bin, "docker"), 0o755);
  chmodSync(join(bin, "sleep"), 0o755);
  const calls = join(directory, "calls");
  const running = join(directory, "running");
  const state = join(directory, "state");
  writeFileSync(running, "v0.9.0");

  return {
    app,
    old,
    git,
    publish,
    head: () => git("rev-parse", "HEAD"),
    env: () => readFileSync(join(app, ".env"), "utf8"),
    running: () => readFileSync(running, "utf8"),
    pending: () => existsSync(join(state, "previous.env")),
    run: (env = {}, args = []) => {
      writeFileSync(calls, "");
      const result = spawnSync("bash", [script, ...args], {
        encoding: "utf8",
        timeout: 20_000,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          HANORI_DIR: app,
          HANORI_DEPLOY_STATE: state,
          TEST_CALLS: calls,
          TEST_RUNNING: running,
          TEST_OLD_COMMIT: old,
          ...env,
        },
      });
      return { ...result, calls: readFileSync(calls, "utf8").split("\n").filter(Boolean) };
    },
  };
}

describe("hanori-deploy", () => {
  it("does nothing while production has no newer commit", () => {
    const server = fixture();
    const result = server.run();
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([]);
    expect(server.env()).toBe(originalEnv);
  });

  it("switches to the new images after a backup and keeps the other settings", () => {
    const server = fixture();
    const target = server.publish();
    const result = server.run();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(server.head()).toBe(target);
    expect(server.running()).toBe(target);
    expect(server.env()).toBe(
      `DB_PASSWORD=fixture\nCOMPOSE_PROJECT_NAME=hanori\nHANORI_IMAGE_REGISTRY=${registry}\nHANORI_IMAGE_TAG=${target}\n`,
    );
    expect(statSync(join(server.app, ".env")).mode & 0o777).toBe(0o600);
    expect(server.pending()).toBe(false);
    expect(result.calls.filter((call) => call.startsWith("pull"))).toEqual([
      `pull --quiet ${registry}/hanori-quote-worker:${target}`,
      `pull --quiet ${registry}/hanori:${target}`,
    ]);
    const backup = result.calls.findIndex((call) => call.includes("db-backup"));
    expect(backup).toBeGreaterThan(-1);
    expect(backup).toBeLessThan(result.calls.indexOf("compose up -d"));
    expect(server.run().calls).toEqual([]);
  });

  it("removes only its own images and keeps the current and previous version", () => {
    const server = fixture();
    server.publish();
    const removed = server.run().calls.filter((call) => call.startsWith("image rm"));
    expect(removed).toEqual([`image rm ${registry}/hanori:${"a".repeat(40)}`]);
  });

  it.each(["TEST_PULL_FAIL", "TEST_BACKUP_FAIL"])(
    "leaves the running version alone on %s and tries again later",
    (failure) => {
      const server = fixture();
      const target = server.publish();
      const result = server.run({ [failure]: "1" });
      expect(result.status).toBe(1);
      expect(result.calls).not.toContain("compose up -d");
      expect(server.head()).toBe(server.old);
      expect(server.env()).toBe(originalEnv);
      expect(server.pending()).toBe(false);
      expect(server.run().status).toBe(0);
      expect(server.running()).toBe(target);
    },
  );

  it("returns to the previous version when the new one is not ready, and does not loop", () => {
    const server = fixture();
    const target = server.publish();
    const result = server.run({ TEST_BROKEN: target });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("已退回");
    expect(server.head()).toBe(server.old);
    expect(server.env()).toBe(originalEnv);
    expect(server.running()).toBe("v0.9.0");
    expect(server.run().calls).toEqual([]);

    expect(server.run({}, ["--retry"]).status).toBe(0);
    expect(server.running()).toBe(target);
  });

  it("stops instead of going back when the new version contains a migration", () => {
    const server = fixture();
    const broken = server.publish("packages/database/drizzle/0001.sql", "select 1;");
    const result = server.run({ TEST_BROKEN: broken });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("数据库迁移");
    expect(server.running()).toBe(broken);
    expect(server.run({ TEST_BROKEN: broken }).calls).toEqual([]);

    const fixed = server.publish();
    expect(server.run({ TEST_BROKEN: broken }).status).toBe(0);
    expect(server.running()).toBe(fixed);
    expect(server.pending()).toBe(false);
  });

  it("resumes an interrupted update and can still return to the original version", () => {
    const server = fixture();
    const target = server.publish();
    expect(server.run({ TEST_KILL_ON_UP: "1" }).signal).toBe("SIGKILL");
    expect(server.head()).toBe(target);
    expect(server.pending()).toBe(true);
    expect(server.run({ TEST_BROKEN: target }).stderr).toContain("已退回");
    expect(server.env()).toBe(originalEnv);
    expect(server.running()).toBe("v0.9.0");
  });

  it("refuses a production branch that is not a forward update", () => {
    const server = fixture();
    server.git("checkout", "-q", "--orphan", "other");
    const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"];
    server.git(...identity, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "unrelated");
    server.git("push", "-q", "-f", "origin", "other:production");
    server.git("checkout", "-q", "--detach", server.old);
    const result = server.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("不自动降级");
    expect(result.calls).toEqual([]);
  });

  it("refuses to overwrite edited repository files", () => {
    const server = fixture();
    server.publish();
    writeFileSync(join(server.app, "version.txt"), "edited on the server");
    const result = server.run();
    expect(result.status).toBe(1);
    expect(result.calls).toEqual([]);
    expect(readFileSync(join(server.app, "version.txt"), "utf8")).toBe("edited on the server");
  });
});
