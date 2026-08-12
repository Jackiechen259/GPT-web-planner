/**
 * Git service facade tests (plan §17, §25–§27, §58, §64).
 *
 * Covers binary selection via `gitPath`, the cached availability probe, the
 * repo-root resolution (including a repository registered at a subdirectory)
 * and the GIT_UNAVAILABLE / GIT_COMMAND_FAILED error contract.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../logging/index.js";
import { createGitService, GitError } from "./index.js";
import { commitFiles, hermeticGitEnv, makeGitRepo } from "./fixtures.js";

// The facade spawns (`createGitService` → `runGit`) inherit `process.env` rather
// than an injected env, so pin the hermetic vars (GIT_CONFIG_GLOBAL at the null
// device, GIT_CONFIG_NOSYSTEM, GIT_TERMINAL_PROMPT=0) before any test runs —
// otherwise a user-level `[diff] external` driver or other git config would leak
// into the reads and break them. Fixture builds already use the same env.
Object.assign(process.env, hermeticGitEnv());

// git spawns are ~250 ms each on Windows, and a repo fixture needs several;
// bun's default 5 s per-test timeout kills integration tests mid-fixture.
const GIT_TEST_TIMEOUT = 30_000;

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function service(gitPath?: string) {
  return createGitService({ config: { gitPath }, logger: createLogger({ level: "error", console: false }) });
}

function missingBinaryPath(): string {
  return join(makeTmpDir("repobridge-no-git-"), "no-such-git.exe");
}

describe("isAvailable", () => {
  it("is true when git is on PATH and caches the result", async () => {
    const git = service();
    expect(await git.isAvailable()).toBe(true);
    expect(await git.isAvailable()).toBe(true);
  });

  it("is false and cached when gitPath points at a missing binary", async () => {
    const git = service(missingBinaryPath());
    expect(await git.isAvailable()).toBe(false);
    expect(await git.isAvailable()).toBe(false);
  });
});

describe("service reads against a real repository", () => {
  it("getStatus reports branch and changes", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "a.txt": "one\n" }, "base");
    writeFileSync(join(repo.dir, "a.txt"), "two\n", "utf8");
    const status = await service().getStatus(repo.dir);
    expect(status.branch).toBe("main");
    expect(status.unstaged).toEqual([{ path: "a.txt", status: "modified" }]);
  }, GIT_TEST_TIMEOUT);

  it("getDiff and getLog work through the facade", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "a.txt": "one\n" }, "c1");
    commitFiles(repo, { "a.txt": "two\n" }, "c2");
    const diff = await service().getDiff(repo.dir, { base: "HEAD~1", head: "HEAD" });
    expect(diff.changedFiles[0]?.path).toBe("a.txt");
    expect(diff.stats.insertions).toBe(1);

    const log = await service().getLog(repo.dir, { maxCount: 5 });
    expect(log.commits.map((c) => c.subject)).toEqual(["c2", "c1"]);
    expect(log.truncated).toBe(false);
  }, GIT_TEST_TIMEOUT);

  it("resolves the enclosing repo root when registered at a subdirectory", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "src/a.txt": "one\n" }, "base");
    writeFileSync(join(repo.dir, "src", "a.txt"), "two\n", "utf8");
    const subdir = join(repo.dir, "src");
    const status = await service().getStatus(subdir);
    expect(status.branch).toBe("main");
    expect(status.unstaged).toEqual([{ path: "src/a.txt", status: "modified" }]);
    const diff = await service().getDiff(subdir);
    expect(diff.changedFiles[0]?.path).toBe("src/a.txt");
  }, GIT_TEST_TIMEOUT);

  it("honours an explicit gitPath override", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "a.txt": "one\n" }, "base");
    const git = service("git");
    const status = await git.getStatus(repo.dir);
    expect(status.branch).toBe("main");
  }, GIT_TEST_TIMEOUT);
});

describe("error contract (§58)", () => {
  it("throws GIT_UNAVAILABLE when the configured binary is missing", async () => {
    const repo = makeGitRepo();
    const git = service(missingBinaryPath());
    for (const op of [
      () => git.getStatus(repo.dir),
      () => git.getDiff(repo.dir),
      () => git.getLog(repo.dir),
    ]) {
      let caught: unknown;
      try {
        await op();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GitError);
      expect((caught as GitError).code).toBe("GIT_UNAVAILABLE");
    }
  }, GIT_TEST_TIMEOUT);

  it("throws GIT_UNAVAILABLE for a directory that is not a git repository", async () => {
    const plain = makeTmpDir("repobridge-notgit-");
    let caught: unknown;
    try {
      await service().getStatus(plain);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("GIT_UNAVAILABLE");
    expect((caught as GitError).message).toContain("Repository analysis works normally");
  }, GIT_TEST_TIMEOUT);

  it("throws GIT_COMMAND_FAILED for an unknown diff revision", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "a.txt": "one\n" }, "base");
    let caught: unknown;
    try {
      await service().getDiff(repo.dir, { base: "nope" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("GIT_COMMAND_FAILED");
  }, GIT_TEST_TIMEOUT);
});

describe("nonexistent canonical root", () => {
  it("yields GIT_UNAVAILABLE, not a crash, for a root that does not exist", async () => {
    const ghost = join(makeTmpDir("repobridge-ghost-"), "nope", "deeper");
    let caught: unknown;
    try {
      await service().getStatus(ghost);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("GIT_UNAVAILABLE");
  }, GIT_TEST_TIMEOUT);
});
