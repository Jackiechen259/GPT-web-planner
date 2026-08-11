/**
 * Git log tests (plan §27, §64).
 *
 * Pure contracts — the count clamp, the fixed arg template, the `-z`/`\x1f`
 * parse — always run. Integration tests spawn real `git log` against
 * throwaway repositories (ordered commits, path filter, capped truncation,
 * empty repository).
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildLogArgs,
  clampLogMaxCount,
  DEFAULT_GIT_LOG_COMMITS,
  getLog,
  MAX_GIT_LOG_COMMITS,
  parseGitLog,
} from "./log.js";
import { GitArgGuardError, GitError, runGit } from "./runner.js";
import { commitFiles, hermeticGitEnv, makeGitRepo, TEST_USER } from "./fixtures.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const run = (args: string[], opts: { cwd: string }) =>
  runGit("git", args, { ...opts, env: hermeticGitEnv() });

// git spawns are ~250 ms each on Windows, and a repo fixture needs several;
// bun's default 5 s per-test timeout kills integration tests mid-fixture.
const GIT_TEST_TIMEOUT = 30_000;

const LOG_FORMAT = "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s";

describe("clampLogMaxCount (pure)", () => {
  it("defaults to 30 and clamps to [1, 100]", () => {
    expect(clampLogMaxCount(undefined)).toBe(DEFAULT_GIT_LOG_COMMITS);
    expect(clampLogMaxCount(0)).toBe(1);
    expect(clampLogMaxCount(-5)).toBe(1);
    expect(clampLogMaxCount(9999)).toBe(MAX_GIT_LOG_COMMITS);
    expect(clampLogMaxCount(100)).toBe(100);
    expect(clampLogMaxCount(12.9)).toBe(12);
    expect(clampLogMaxCount(NaN)).toBe(DEFAULT_GIT_LOG_COMMITS);
    expect(clampLogMaxCount("5" as unknown as number)).toBe(DEFAULT_GIT_LOG_COMMITS);
  });
});

describe("buildLogArgs (pure)", () => {
  it("asks for cap+1 so truncation is detectable", () => {
    expect(buildLogArgs({})).toEqual(["log", "-z", LOG_FORMAT, "-n", "31", "--"]);
    expect(buildLogArgs({ maxCount: 5 })).toEqual(["log", "-z", LOG_FORMAT, "-n", "6", "--"]);
    expect(buildLogArgs({ maxCount: 999 })).toEqual(["log", "-z", LOG_FORMAT, "-n", "101", "--"]);
  });

  it("appends a repo-relative path after `--`", () => {
    expect(buildLogArgs({ path: "src/a.ts" })).toEqual(["log", "-z", LOG_FORMAT, "-n", "31", "--", "src/a.ts"]);
  });

  it("rejects flag-looking paths (plan §32 defense-in-depth)", () => {
    expect(() => buildLogArgs({ path: "--output=/etc/x" })).toThrow(GitArgGuardError);
  });
});

describe("parseGitLog (pure)", () => {
  it("parses a NUL-separated, 0x1f-delimited commit record", () => {
    const commits = parseGitLog("h123\x1fs123\x1fAlice\x1f2026-08-12T09:00:00+10:00\x1ffirst subject\0");
    expect(commits).toEqual([
      {
        hash: "h123",
        shortHash: "s123",
        author: "Alice",
        date: "2026-08-12T09:00:00+10:00",
        subject: "first subject",
      },
    ]);
  });

  it("handles author names containing the pipe character and empty input", () => {
    const commits = parseGitLog("h1\x1fs1\x1fBob | The Builder\x1fd\x1fsubject\0");
    expect(commits[0]?.author).toBe("Bob | The Builder");
    expect(parseGitLog("")).toEqual([]);
    expect(parseGitLog("\0\0")).toEqual([]);
  });
});

describe("getLog against a real repository", () => {
  it("returns commits newest-first with author, hash and ISO date", async () => {
    const repo = makeGitRepo();
    for (const s of ["c1", "c2", "c3"]) repo.emptyCommit(s);
    const log = await getLog(run, repo.dir);
    expect(log.truncated).toBe(false);
    expect(log.commits.map((c) => c.subject)).toEqual(["c3", "c2", "c1"]);
    const first = log.commits[0];
    expect(first?.author).toBe(TEST_USER);
    expect(first?.hash).toHaveLength(40);
    expect(first?.shortHash).toHaveLength(7);
    expect(first?.date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  }, GIT_TEST_TIMEOUT);

  it("filters the log to commits touching one path", async () => {
    const repo = makeGitRepo();
    repo.emptyCommit("c1");
    commitFiles(repo, { "b.txt": "x\n" }, "c2-b");
    repo.emptyCommit("c3");
    const log = await getLog(run, repo.dir, { path: "b.txt" });
    expect(log.commits.map((c) => c.subject)).toEqual(["c2-b"]);
    expect(log.truncated).toBe(false);
  }, GIT_TEST_TIMEOUT);

  it("caps the log at the requested count and reports truncation", async () => {
    const repo = makeGitRepo();
    for (let i = 1; i <= 8; i++) repo.emptyCommit(`c${i}`);
    const log = await getLog(run, repo.dir, { maxCount: 3 });
    expect(log.commits).toHaveLength(3);
    expect(log.truncated).toBe(true);
    expect(log.commits.map((c) => c.subject)).toEqual(["c8", "c7", "c6"]);
  }, GIT_TEST_TIMEOUT);

  it("returns an empty log for a repository with no commits yet", async () => {
    const repo = makeGitRepo();
    const log = await getLog(run, repo.dir);
    expect(log.commits).toEqual([]);
    expect(log.truncated).toBe(false);
  }, GIT_TEST_TIMEOUT);

  it("throws GIT_UNAVAILABLE for a non-git directory", async () => {
    const plain = makeTmpDir("repobridge-notgit-");
    let caught: unknown;
    try {
      await getLog(run, plain);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("GIT_UNAVAILABLE");
  }, GIT_TEST_TIMEOUT);
});
