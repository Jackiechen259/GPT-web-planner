/**
 * Test fixtures for the git module: creates real temporary git repositories
 * (plan §64). Tests necessarily run modifying git commands here (commit, ...)
 * to BUILD fixtures — the read-only constraint in plan §17 applies to the
 * daemon module itself, not to its tests.
 *
 * Process creation is slow on Windows (~250 ms per spawn), so these helpers
 * minimise spawns: identity/signing are passed on each commit via `-c` (never
 * a `git config` round-trip), `core.autocrlf` is written straight into the
 * fresh `.git/config`, and empty commits avoid file writes entirely.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Stable identity used for every commit so tests never depend on global git config. */
export const TEST_USER = "RepoBridge Test";
export const TEST_EMAIL = "repobridge-test@example.com";

/** Flags prepended to every commit: identity + no signing, independent of any user config. */
export const COMMIT_ARGS = [
  "-c",
  `user.name=${TEST_USER}`,
  "-c",
  `user.email=${TEST_EMAIL}`,
  "-c",
  "commit.gpgsign=false",
] as const;

/** The null device path: NUL on Windows, /dev/null on POSIX. */
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

/**
 * Environment for every git subprocess the tests spawn — hermetic against the
 * developer's real global/system git config. Without this, a user-level
 * `[diff] external`, `diff.renames`, `status.renames`, `core.quotepath`, etc.
 * would leak in through the inherited `process.env` and change git output
 * (even break `git diff` with an external driver), making tests non-reproducible.
 * `GIT_CONFIG_GLOBAL` is pointed at the null device so git reads no global
 * config, `GIT_CONFIG_NOSYSTEM=1` disables the system config, and
 * `GIT_TERMINAL_PROMPT=0` refuses any credential/signing prompt. The identity,
 * signing and autocrlf pins are kept separately (COMMIT_ARGS, makeGitRepo).
 */
export function hermeticGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

export interface GitFixture {
  /** Absolute path of the temporary repository root. */
  dir: string;
  /** Runs a git command in the repo (cwd = repo root). Returns the spawnSync result. */
  run(args: readonly string[]): { code: number | null; stdout: string; stderr: string };
  /** Creates one empty commit with the test identity (fast: no file writes). */
  emptyCommit(message: string): void;
}

function runIn(dir: string, args: readonly string[]): { code: number | null; stdout: string; stderr: string } {
  const r = spawnSync("git", [...args], {
    cwd: dir,
    windowsHide: true,
    encoding: "utf8",
    env: hermeticGitEnv(),
  });
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function requireOk(r: { code: number | null; stderr: string }, what: string): void {
  if (r.code !== 0) {
    throw new Error(`git ${what} failed (${String(r.code)}): ${r.stderr.trim()}`);
  }
}

/**
 * Creates a throwaway git repository with a fixed author identity. The caller
 * owns cleanup. `core.autocrlf=false` keeps diffs deterministic on Windows and
 * is written directly into the fresh `.git/config` (appended as a second
 * `[core]` section) to avoid a `git config` spawn.
 */
export function makeGitRepo(branch = "main"): GitFixture {
  const dir = mkdtempSync(join(tmpdir(), "repobridge-git-"));
  requireOk(runIn(dir, ["init", "-q", "-b", branch]), "init");
  appendFileSync(join(dir, ".git", "config"), "\n[core]\n\tautocrlf = false\n");
  return {
    dir,
    run: (args) => runIn(dir, args),
    emptyCommit(message: string): void {
      requireOk(
        runIn(dir, [...COMMIT_ARGS, "commit", "--allow-empty", "-q", "-m", message]),
        "empty commit",
      );
    },
  };
}

/**
 * Writes the given files, stages them and creates one commit. `files` maps
 * repo-relative paths to content (nested directories are created).
 */
export function commitFiles(fixture: GitFixture, files: Record<string, string>, message: string): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(fixture.dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  requireOk(fixture.run(["add", "-A"]), "add");
  requireOk(fixture.run([...COMMIT_ARGS, "commit", "-q", "-m", message]), "commit");
}
