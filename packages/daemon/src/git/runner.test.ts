/**
 * Git runner tests (plan §17, §32, §64).
 *
 * Pure contracts — the flag-injection guard and failure classification — always
 * run. Integration tests spawn a real `git` against a throwaway repository;
 * git 2.54+ is present on this machine. The timeout test spawns a deliberately
 * hanging script under the current Bun runtime and relies on `runGit`'s own
 * timer, so it is deterministic and cheap.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSafePositional,
  classifyGitFailure,
  GitArgGuardError,
  GitError,
  getRepoRoot,
  isGitRepository,
  runGit,
  type GitResult,
} from "./runner.js";
import { hermeticGitEnv, makeGitRepo } from "./fixtures.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe("assertSafePositional (flag-injection guard)", () => {
  it("rejects an arg like --output=/etc/x (plan §32 defense-in-depth)", () => {
    expect(() => assertSafePositional(["--output=/etc/x"])).toThrow(GitArgGuardError);
    expect(() => assertSafePositional(["base", "--output=/etc/x"])).toThrow(GitArgGuardError);
    expect(() => assertSafePositional(["-n"])).toThrow(GitArgGuardError);
    expect(() => assertSafePositional(["-o"] as string[])).toThrow(GitArgGuardError);
  });

  it("accepts ordinary revs, paths and undefined values", () => {
    expect(() => assertSafePositional([])).not.toThrow();
    expect(() => assertSafePositional([undefined])).not.toThrow();
    expect(() => assertSafePositional(["HEAD~3"])).not.toThrow();
    expect(() => assertSafePositional(["abcdef0123"])).not.toThrow();
    expect(() => assertSafePositional(["src/a.ts"])).not.toThrow();
    expect(() => assertSafePositional(["main", "feature/x", "README.md"])).not.toThrow();
  });
});

describe("classifyGitFailure", () => {
  const ok: GitResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false };

  it("accepts exit 0 for any command", () => {
    expect(classifyGitFailure(ok, { what: "git status" })).toBeNull();
  });

  it("accepts exit 1 only when allowExit1 (git diff semantics)", () => {
    const diff1: GitResult = { ...ok, exitCode: 1 };
    expect(classifyGitFailure(diff1, { what: "git diff", allowExit1: true })).toBeNull();
    const failure = classifyGitFailure(diff1, { what: "git status" });
    expect(failure).toBeInstanceOf(GitError);
    expect(failure?.code).toBe("GIT_COMMAND_FAILED");
  });

  it("maps a spawn error to GIT_UNAVAILABLE with the §17 message", () => {
    const failure = classifyGitFailure({ ...ok, exitCode: null, spawnError: "spawn git ENOENT" }, { what: "git status" });
    expect(failure?.code).toBe("GIT_UNAVAILABLE");
    expect(failure?.message).toContain("Repository analysis works normally");
  });

  it("maps exit 128 + 'not a git repository' to GIT_UNAVAILABLE", () => {
    const failure = classifyGitFailure(
      { ...ok, exitCode: 128, stderr: "fatal: not a git repository (or any of the parent directories): .git" },
      { what: "git status" },
    );
    expect(failure?.code).toBe("GIT_UNAVAILABLE");
  });

  it("maps a timeout to GIT_COMMAND_FAILED", () => {
    const failure = classifyGitFailure({ ...ok, exitCode: null, timedOut: true }, { what: "git log" });
    expect(failure?.code).toBe("GIT_COMMAND_FAILED");
    expect(failure?.message).toContain("timed out");
  });

  it("maps any other non-zero exit to GIT_COMMAND_FAILED with the stderr first line", () => {
    const failure = classifyGitFailure(
      { ...ok, exitCode: 129, stderr: "fatal: unknown revision 'nope'\n" },
      { what: "git diff" },
    );
    expect(failure?.code).toBe("GIT_COMMAND_FAILED");
    expect(failure?.message).toContain("unknown revision");
  });
});

describe("runGit against a real repository", () => {
  const repo = makeGitRepo();
  const repoDir = repo.dir;

  // Hermetic env (GIT_CONFIG_GLOBAL=NUL, NOSYSTEM, no prompts) so the tests are
  // reproducible regardless of the developer's real git config.
  const run = (args: string[], opts: { cwd: string }) =>
    runGit("git", args, { ...opts, env: hermeticGitEnv() });

  it("spawns with an argument array and parses stdout", async () => {
    const result = await run(["rev-parse", "--is-inside-work-tree"], { cwd: repoDir });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("true");
    expect(result.spawnError).toBeUndefined();
    expect(result.timedOut).toBe(false);
  });

  it("isGitRepository is true for the repo and false for a plain directory", async () => {
    expect(await isGitRepository(run, repoDir)).toBe(true);
    const plain = makeTmpDir("repobridge-notgit-");
    expect(await isGitRepository(run, plain)).toBe(false);
  });

  it("getRepoRoot resolves the repo and returns null for a plain directory", async () => {
    const root = await getRepoRoot(run, repoDir);
    expect(root).not.toBeNull();
    if (root !== null) expect(root.replace(/\\/g, "/")).toBe(repoDir.replace(/\\/g, "/"));
    const plain = makeTmpDir("repobridge-notgit-");
    expect(await getRepoRoot(run, plain)).toBeNull();
  });

  it("surfaces a missing binary as a spawn error (exitCode null), not a throw", async () => {
    const result = await runGit(join(makeTmpDir("repobridge-missing-"), "no-such-git.exe"), ["--version"], { cwd: repoDir, env: hermeticGitEnv() });
    expect(result.exitCode).toBeNull();
    expect(result.spawnError).toBeDefined();
  });
});

describe("runGit timeout", () => {
  it("kills a hung child and reports timedOut", async () => {
    const dir = makeTmpDir("repobridge-timeout-");
    const script = join(dir, "hang.ts");
    writeFileSync(script, "await Bun.sleep(60_000);\n", "utf8");
    const started = Date.now();
    const result = await runGit(process.execPath, [script], { cwd: dir, timeoutMs: 150 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
