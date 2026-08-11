/**
 * Git status tests (plan §25, §64).
 *
 * `parsePorcelainV2` is pure and tested with handcrafted NUL-separated input
 * (covering renames, conflicted files, detached HEAD, ahead/behind). The
 * integration tests spawn real `git status` against throwaway repositories
 * (clean / modified / staged / untracked / detached / rename).
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getStatus, parsePorcelainV2 } from "./status.js";
import { GitError, runGit } from "./runner.js";
import { commitFiles, hermeticGitEnv, makeGitRepo } from "./fixtures.js";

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

describe("parsePorcelainV2 (pure)", () => {
  it("parses a clean branch header with upstream and ahead/behind", () => {
    const out = ["# branch.oid 1234567890abcdef", "# branch.head main", "# branch.upstream origin/main", "# branch.ab +2 -1", ""].join("\0");
    expect(parsePorcelainV2(out)).toEqual({
      branch: "main",
      hasRemote: true,
      staged: [],
      unstaged: [],
      untracked: [],
      aheadBehind: { ahead: 2, behind: 1 },
    });
  });

  it("handles a detached HEAD as branch null", () => {
    const out = ["# branch.oid 1234567890abcdef", "# branch.head (detached)", ""].join("\0");
    const status = parsePorcelainV2(out);
    expect(status.branch).toBeNull();
    expect(status.hasRemote).toBe(false);
  });

  it("categorises modified / staged / untracked / double-modified", () => {
    const out = [
      "# branch.head main",
      "1 .M N... 100644 100644 100644 1111111111111111 1111111111111111 a.txt",
      "1 A. N... 000000 100644 100644 0000000000000000 2222222222222222 staged.txt",
      "1 MM N... 100644 100644 100644 3333333333333333 4444444444444444 both.txt",
      "? untracked.txt",
      "",
    ].join("\0");
    const status = parsePorcelainV2(out);
    expect(status.staged).toEqual([
      { path: "staged.txt", status: "added" },
      { path: "both.txt", status: "modified" },
    ]);
    expect(status.unstaged).toEqual([
      { path: "a.txt", status: "modified" },
      { path: "both.txt", status: "modified" },
    ]);
    expect(status.untracked).toEqual(["untracked.txt"]);
  });

  it("parses a rename (type 2) using the new path and drops the -z original path", () => {
    const out = [
      "# branch.head main",
      "2 R. N... 100644 100644 100644 1111111111111111 1111111111111111 R100 renamed.txt",
      "old.txt",
      "",
    ].join("\0");
    const status = parsePorcelainV2(out);
    expect(status.staged).toEqual([{ path: "renamed.txt", status: "renamed" }]);
    expect(status.unstaged).toEqual([]);
  });

  it("keeps a path containing spaces intact for a regular (type 1) record", () => {
    // porcelain v2 -z emits pathnames verbatim (unquoted), so the path is the
    // remainder after the 7 fixed metadata tokens, not the last split field.
    const out = [
      "# branch.head main",
      "1 .M N... 100644 100644 100644 1111111111111111 2222222222222222 my file.txt",
      "",
    ].join("\0");
    const status = parsePorcelainV2(out);
    expect(status.unstaged).toEqual([{ path: "my file.txt", status: "modified" }]);
  });

  it("keeps a path containing spaces intact for a rename (type 2) record", () => {
    const out = [
      "# branch.head main",
      "2 R. N... 100644 100644 100644 1111111111111111 1111111111111111 R100 sub/new file.txt",
      "old.txt",
      "",
    ].join("\0");
    const status = parsePorcelainV2(out);
    expect(status.staged).toEqual([{ path: "sub/new file.txt", status: "renamed" }]);
  });

  it("keeps a path containing spaces intact for an unmerged (type u) record", () => {
    const out = [
      "# branch.head main",
      "u UU N... 100644 100644 100644 100644 1111111111 2222222222 3333333333 c file.txt",
      "",
    ].join("\0");
    const status = parsePorcelainV2(out);
    expect(status.staged).toEqual([{ path: "c file.txt", status: "conflicted" }]);
  });

  it("reports an unmerged file as conflicted in staged", () => {
    const out = ["# branch.head main", "u UU N... 100644 100644 100644 100644 1111111111 2222222222 3333333333 c.txt", ""].join("\0");
    const status = parsePorcelainV2(out);
    expect(status.staged).toEqual([{ path: "c.txt", status: "conflicted" }]);
  });

  it("ignores branch.ab with unknown counts and an unborn branch", () => {
    const unborn = ["# branch.oid (initial)", "# branch.head master", ""].join("\0");
    expect(parsePorcelainV2(unborn).branch).toBe("master");
    const unknown = ["# branch.head main", "# branch.upstream origin/main", "# branch.ab +? -?", ""].join("\0");
    expect(parsePorcelainV2(unknown).aheadBehind).toBeNull();
  });
});

describe("getStatus against a real repository", () => {
  it("returns an empty status for a clean repo with the branch name", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "a.txt": "one\n" }, "first");
    const status = await getStatus(run, repo.dir);
    expect(status.branch).toBe("main");
    expect(status.staged).toEqual([]);
    expect(status.unstaged).toEqual([]);
    expect(status.untracked).toEqual([]);
    expect(status.aheadBehind).toBeNull();
  }, GIT_TEST_TIMEOUT);

  it("categorises one modified, one staged and one untracked file", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "a.txt": "one\n", "b.txt": "two\n" }, "base");
    writeFileSync(join(repo.dir, "a.txt"), "one changed\n", "utf8");
    writeFileSync(join(repo.dir, "staged.txt"), "new\n", "utf8");
    repo.run(["add", "staged.txt"]);
    writeFileSync(join(repo.dir, "untracked.txt"), "hi\n", "utf8");

    const status = await getStatus(run, repo.dir);
    expect(status.staged).toEqual([{ path: "staged.txt", status: "added" }]);
    expect(status.unstaged).toEqual([{ path: "a.txt", status: "modified" }]);
    expect(status.untracked).toEqual(["untracked.txt"]);
  }, GIT_TEST_TIMEOUT);

  it("reports branch null on a detached HEAD", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "a.txt": "one\n" }, "first");
    commitFiles(repo, { "b.txt": "two\n" }, "second");
    repo.run(["checkout", "-q", "HEAD~1"]);
    const status = await getStatus(run, repo.dir);
    expect(status.branch).toBeNull();
  }, GIT_TEST_TIMEOUT);

  it("reports a staged rename with the new path", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "old.txt": "same content\n" }, "base");
    mkdirSync(join(repo.dir, "sub"), { recursive: true });
    repo.run(["mv", "old.txt", "sub/new.txt"]);
    repo.run(["add", "-A"]);
    const status = await getStatus(run, repo.dir);
    expect(status.staged).toContainEqual({ path: "sub/new.txt", status: "renamed" });
  }, GIT_TEST_TIMEOUT);

  it("round-trips a committed path containing spaces verbatim", async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { "my file.txt": "one\n", "folder/another file.txt": "two\n" }, "base");
    writeFileSync(join(repo.dir, "my file.txt"), "changed\n", "utf8");
    writeFileSync(join(repo.dir, "folder", "another file.txt"), "also changed\n", "utf8");
    const status = await getStatus(run, repo.dir);
    expect(status.unstaged.map((f) => f.path).sort()).toEqual([
      "folder/another file.txt",
      "my file.txt",
    ]);
  }, GIT_TEST_TIMEOUT);

  it("throws GIT_UNAVAILABLE for a non-git directory", async () => {
    const plain = makeTmpDir("repobridge-notgit-");
    let caught: unknown;
    try {
      await getStatus(run, plain);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("GIT_UNAVAILABLE");
  }, GIT_TEST_TIMEOUT);
});
