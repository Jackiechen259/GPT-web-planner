/**
 * Git diff tests (plan §26, §50, §64).
 *
 * Pure contracts — arg templates, the flag guard, numstat parsing and UTF-8
 * truncation — always run. Integration tests spawn real `git diff` against
 * throwaway repositories, including a large diff that must be truncated at
 * MAX_GIT_DIFF_BYTES (256 KiB) with the changed-files list and stats intact.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_GIT_DIFF_BYTES } from "@repobridge/shared";
import {
  buildDiffArgs,
  buildNumstatArgs,
  DIFF_TRUNCATION_MARKER,
  getDiff,
  parseNumstat,
  truncateDiffUtf8,
} from "./diff.js";
import { GitArgGuardError, GitError, runGit } from "./runner.js";
import { COMMIT_ARGS, commitFiles, hermeticGitEnv, makeGitRepo } from "./fixtures.js";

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

describe("buildDiffArgs (pure)", () => {
  it("builds the fixed template for worktree / base / base..head / path", () => {
    expect(buildDiffArgs()).toEqual(["diff", "--"]);
    expect(buildDiffArgs({ base: "HEAD" })).toEqual(["diff", "HEAD", "--"]);
    expect(buildDiffArgs({ base: "main", head: "feature" })).toEqual(["diff", "main", "feature", "--"]);
    expect(buildDiffArgs({ path: "src/a.ts" })).toEqual(["diff", "--", "src/a.ts"]);
    expect(buildDiffArgs({ base: "HEAD", path: "a.ts" })).toEqual(["diff", "HEAD", "--", "a.ts"]);
  });

  it("builds the fixed template for an explicit multi-path scope (paths)", () => {
    expect(buildDiffArgs({ paths: ["a.ts", "b/c.ts"] })).toEqual(["diff", "--", "a.ts", "b/c.ts"]);
    expect(buildDiffArgs({ base: "HEAD", paths: ["a.ts", "b/c.ts"] })).toEqual([
      "diff",
      "HEAD",
      "--",
      "a.ts",
      "b/c.ts",
    ]);
    expect(buildNumstatArgs({ paths: ["a.ts", "b/c.ts"] })).toEqual([
      "diff",
      "--numstat",
      "-z",
      "--",
      "a.ts",
      "b/c.ts",
    ]);
  });

  it("injects --numstat -z for the stats variant", () => {
    expect(buildNumstatArgs({ base: "HEAD" })).toEqual(["diff", "--numstat", "-z", "HEAD", "--"]);
  });

  it("rejects flag-looking user values (plan §32 defense-in-depth)", () => {
    expect(() => buildDiffArgs({ path: "--output=/etc/x" })).toThrow(GitArgGuardError);
    expect(() => buildDiffArgs({ base: "-n" })).toThrow(GitArgGuardError);
    expect(() => buildDiffArgs({ base: "HEAD", head: "--help" })).toThrow(GitArgGuardError);
    expect(() => buildNumstatArgs({ path: "-z" })).toThrow(GitArgGuardError);
    expect(() => buildDiffArgs({ paths: ["a.ts", "--output=/etc/x"] })).toThrow(GitArgGuardError);
  });
});

describe("parseNumstat (pure)", () => {
  it("parses per-file added/removed line counts", () => {
    expect(parseNumstat("3\t1\tsrc/a.ts\0")).toEqual([
      { path: "src/a.ts", addedLines: 3, removedLines: 1 },
    ]);
    expect(parseNumstat("2\t0\tREADME.md\0")).toEqual([
      { path: "README.md", addedLines: 2, removedLines: 0 },
    ]);
  });

  it("counts binary files (-) as zero lines", () => {
    expect(parseNumstat("-\t-\timg/logo.png\0")).toEqual([
      { path: "img/logo.png", addedLines: 0, removedLines: 0 },
    ]);
  });

  it("uses the new path for a detected rename (old + new follow the empty-path record)", () => {
    expect(parseNumstat("0\t0\t\0old.txt\0new.txt\0")).toEqual([
      { path: "new.txt", addedLines: 0, removedLines: 0 },
    ]);
  });
});

describe("truncateDiffUtf8 (pure)", () => {
  it("passes through text within the budget", () => {
    expect(truncateDiffUtf8("abc", 5)).toEqual({ text: "abc", truncated: false });
    expect(truncateDiffUtf8("abc", 3)).toEqual({ text: "abc", truncated: false });
  });

  it("truncates at the byte budget with the marker", () => {
    const { text, truncated } = truncateDiffUtf8("a".repeat(1_000), 200);
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(200);
    expect(text.endsWith(DIFF_TRUNCATION_MARKER)).toBe(true);
  });

  it("never splits a multibyte UTF-8 character", () => {
    const emoji = "🔥".repeat(20); // 4 bytes each
    const { text, truncated } = truncateDiffUtf8(emoji, 10);
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(10);
    // Valid UTF-8: decoding must not produce the replacement character.
    expect(new TextDecoder().decode(Buffer.from(text, "utf8"))).not.toContain("�");
  });

  it("returns a bare cut when even the marker does not fit", () => {
    const { text, truncated } = truncateDiffUtf8("abcdef", 2);
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(text)).toBe(2);
    expect(text).not.toContain(DIFF_TRUNCATION_MARKER);
  });
});

describe("getDiff against a real repository", () => {
  it("returns an empty diff for a clean repo", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "a.txt": "one\n" }, "base");
    const diff = await getDiff(run, repo.dir);
    expect(diff.changedFiles).toEqual([]);
    expect(diff.stats).toEqual({ filesChanged: 0, insertions: 0, deletions: 0 });
    expect(diff.diff).toBe("");
    expect(diff.truncated).toBe(false);
  }, GIT_TEST_TIMEOUT);

  it("renders a working-tree diff of a modified file", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "a.txt": "one\n" }, "base");
    writeFileSync(join(repo.dir, "a.txt"), "two\n", "utf8");
    const diff = await getDiff(run, repo.dir);
    expect(diff.changedFiles).toEqual([{ path: "a.txt", addedLines: 1, removedLines: 1 }]);
    expect(diff.stats).toEqual({ filesChanged: 1, insertions: 1, deletions: 1 });
    expect(diff.diff).toContain("-one");
    expect(diff.diff).toContain("+two");
    expect(diff.truncated).toBe(false);
  }, GIT_TEST_TIMEOUT);

  it("diffs base..head between two commits", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "a.txt": "one\n" }, "first");
    commitFiles(repo, { "a.txt": "two\n", "b.txt": "three\n" }, "second");
    const diff = await getDiff(run, repo.dir, { base: "HEAD~1", head: "HEAD" });
    expect(diff.changedFiles.sort((x, y) => (x.path < y.path ? -1 : 1))).toEqual([
      { path: "a.txt", addedLines: 1, removedLines: 1 },
      { path: "b.txt", addedLines: 1, removedLines: 0 },
    ]);
    expect(diff.stats).toEqual({ filesChanged: 2, insertions: 2, deletions: 1 });
  }, GIT_TEST_TIMEOUT);

  it("scopes a diff to one path", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "a.txt": "one\n", "b.txt": "two\n" }, "base");
    writeFileSync(join(repo.dir, "a.txt"), "a changed\n", "utf8");
    writeFileSync(join(repo.dir, "b.txt"), "b changed\n", "utf8");
    const diff = await getDiff(run, repo.dir, { path: "a.txt" });
    expect(diff.changedFiles).toEqual([{ path: "a.txt", addedLines: 1, removedLines: 1 }]);
    expect(diff.diff).toContain("a.txt");
    expect(diff.diff).not.toContain("b.txt");
  }, GIT_TEST_TIMEOUT);

  it("restricts an unscoped diff to an explicit set of paths", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "a.txt": "one\n", "b.txt": "two\n" }, "base");
    writeFileSync(join(repo.dir, "a.txt"), "a changed\n", "utf8");
    writeFileSync(join(repo.dir, "b.txt"), "b changed\n", "utf8");
    const diff = await getDiff(run, repo.dir, { paths: ["a.txt"] });
    expect(diff.changedFiles).toEqual([{ path: "a.txt", addedLines: 1, removedLines: 1 }]);
    expect(diff.diff).toContain("a.txt");
    expect(diff.diff).not.toContain("b.txt");
  }, GIT_TEST_TIMEOUT);

  it("reports a real rename (git mv + commit) with both paths via numstat", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "old.txt": "identical content\n" }, "base");
    repo.run(["mv", "old.txt", "new.txt"]);
    repo.run(["add", "-A"]);
    const commit = repo.run([...COMMIT_ARGS, "commit", "-q", "-m", "rename"]);
    expect(commit.code).toBe(0);

    const diff = await getDiff(run, repo.dir, { base: "HEAD~1", head: "HEAD" });
    // numstat -z emits `added\tdeleted\t\0old\0new\0` for a rename; parseNumstat
    // consumes the empty-path record and reports the new path.
    expect(diff.changedFiles).toEqual([{ path: "new.txt", addedLines: 0, removedLines: 0 }]);
    // The unified text names both paths.
    expect(diff.diff).toContain("rename from old.txt");
    expect(diff.diff).toContain("rename to new.txt");
    expect(diff.stats).toEqual({ filesChanged: 1, insertions: 0, deletions: 0 });
  }, GIT_TEST_TIMEOUT);

  it("truncates a diff larger than 256 KiB but keeps stats and files intact", async () => {
    const repo = makeGitRepo();
    const lines = 6_000;
    const original: string[] = [];
    for (let i = 0; i < lines; i++) original.push(`${i} ${"x".repeat(60)}`);
    commitFiles(repo, { "big.txt": original.join("\n") + "\n" }, "base");

    const modified = original.map((line) => line.replace("x", "y"));
    writeFileSync(join(repo.dir, "big.txt"), modified.join("\n") + "\n", "utf8");

    const diff = await getDiff(run, repo.dir);
    expect(diff.truncated).toBe(true);
    expect(diff.changedFiles).toEqual([{ path: "big.txt", addedLines: lines, removedLines: lines }]);
    expect(diff.stats).toEqual({ filesChanged: 1, insertions: lines, deletions: lines });
    expect(Buffer.byteLength(diff.diff)).toBeLessThanOrEqual(MAX_GIT_DIFF_BYTES);
    expect(diff.diff.endsWith(DIFF_TRUNCATION_MARKER)).toBe(true);
  }, GIT_TEST_TIMEOUT);

  it("throws GIT_COMMAND_FAILED for an unknown revision", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "a.txt": "one\n" }, "base");
    let caught: unknown;
    try {
      await getDiff(run, repo.dir, { base: "does-not-exist" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("GIT_COMMAND_FAILED");
  }, GIT_TEST_TIMEOUT);

  it("throws GIT_UNAVAILABLE for a non-git directory", async () => {
    const plain = makeTmpDir("repobridge-notgit-");
    let caught: unknown;
    try {
      await getDiff(run, plain);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("GIT_UNAVAILABLE");
  }, GIT_TEST_TIMEOUT);
});
