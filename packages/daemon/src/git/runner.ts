/**
 * Git process runner (plan §17, §32).
 *
 * Spawns git directly with an argument array — never a shell string. Every
 * command the module runs comes from a FIXED template in status.ts / diff.ts /
 * log.ts (plan §32: "rg / git status / git diff / git log using fixed command
 * templates"); user-provided values (revs, paths) are appended as separate
 * positional args, and {@link assertSafePositional} rejects any `-`-prefixed
 * value as defense in depth against flag injection (e.g. `--output=/etc/...`).
 *
 * `runGit` never throws for a non-zero exit — it returns the structured
 * {@link GitResult} and the caller classifies it with
 * {@link classifyGitFailure}. The only refusal it encodes is
 * {@link assertSafePositional}, which throws {@link GitArgGuardError}.
 *
 * Spawning uses `node:child_process` `spawn` (not `Bun.spawn`) because on
 * Windows the latter does not perform PATHEXT/`.exe` resolution for bare
 * command names, so `git` would not be found from PATH even when installed
 * (mirrors the ripgrep note in search/rg-binary.ts).
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/** Default timeout for a single git command. */
export const GIT_TIMEOUT_MS = 15_000;

/** §58 codes this module produces. */
export type GitErrorCode = "GIT_UNAVAILABLE" | "GIT_COMMAND_FAILED";

/** Result of one git run. `exitCode` is null when the binary could not start or timed out. */
export interface GitResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Present when the binary itself could not be spawned (missing/not executable). */
  spawnError?: string;
}

export interface RunGitOptions {
  /** Working directory for the spawned git process. */
  cwd: string;
  /** Abort after this many ms (default {@link GIT_TIMEOUT_MS}). */
  timeoutMs?: number;
  /** Optional environment; defaults to the daemon's environment. */
  env?: NodeJS.ProcessEnv;
}

/**
 * A bound git runner (`(args, opts) => Promise<GitResult>`). Injected into the
 * readers so tests can use a real binary or a fake.
 */
export type GitRun = (args: string[], opts: RunGitOptions) => Promise<GitResult>;

/**
 * Structured git failure (plan §58). `GIT_UNAVAILABLE` means the binary is
 * missing or the directory is not a git repository — repository analysis still
 * works, only git tools are disabled. `GIT_COMMAND_FAILED` means git ran but
 * exited unexpectedly.
 */
export class GitError extends Error {
  readonly code: GitErrorCode;
  constructor(
    code: GitErrorCode,
    message: string,
    readonly detail: { exitCode?: number | null; stderr?: string; timedOut?: boolean } = {},
  ) {
    super(message);
    this.name = "GitError";
    this.code = code;
  }
}

/**
 * Rejects a caller-supplied value that git could interpret as a flag. The fixed
 * templates are the only source of flags, so any `-`-prefixed *value* is
 * refused — `--output=x` or `-n` can never be smuggled in as a revision or
 * path (plan §32 defense-in-depth). A filename that legitimately starts with
 * `-` is therefore unreachable; that is an accepted trade-off.
 */
export class GitArgGuardError extends GitError {
  constructor(readonly value: string) {
    super(
      "GIT_COMMAND_FAILED",
      `git argument rejected: ${JSON.stringify(value)} starts with "-" and could be a flag`,
    );
    this.name = "GitArgGuardError";
  }
}

/** Guards every caller-supplied positional value against flag injection. */
export function assertSafePositional(values: readonly (string | undefined)[]): void {
  for (const value of values) {
    if (value !== undefined && value.startsWith("-")) {
      throw new GitArgGuardError(value);
    }
  }
}

/**
 * Runs git with an argument array, capturing stdout/stderr and enforcing a
 * timeout. Never invokes a shell and never interpolates strings into a command
 * line. On timeout the process is killed and `timedOut` is set. Resolves — it
 * does not throw — on any exit, so callers classify the {@link GitResult}.
 *
 * No pager guard is needed: git only pages when stdout is a terminal, and the
 * pipe here never is. All commands are non-interactive fixed templates.
 */
export async function runGit(
  binary: string,
  args: readonly string[],
  opts: RunGitOptions,
): Promise<GitResult> {
  return new Promise((resolve) => {
    // `spawn` can throw synchronously (e.g. an invalid cwd or environment
    // object). That must resolve as a classified spawnError, never reject —
    // the documented contract is that runGit resolves on every outcome.
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(binary, [...args], {
        cwd: opts.cwd,
        windowsHide: true,
        env: opts.env,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      resolve({ exitCode: null, stdout: "", stderr: "", timedOut: false, spawnError: message });
      return;
    }

    let stdout = "";
    let stderr = "";
    let spawnError: string | undefined;
    let timedOut = false;
    let settled = false;

    const finish = (result: GitResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };

    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    // A stream error must never surface as an uncaught exception in the
    // long-lived daemon; the close/error handlers below decide the outcome.
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});

    child.on("error", (err: Error) => {
      spawnError = err.message;
      finish({ exitCode: null, stdout, stderr, timedOut, spawnError });
    });
    child.on("close", (code) => {
      finish({ exitCode: code, stdout, stderr, timedOut });
    });

    // `finish` reads `timer`, but only ever asynchronously (Node emits
    // error/close on a later tick), so the const is fully initialised by then.
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      // Destroying the streams unblocks any pending read; without this a hung
      // child can keep the pipe open after the kill.
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ exitCode: null, stdout, stderr, timedOut });
    }, opts.timeoutMs ?? GIT_TIMEOUT_MS);
  });
}

export interface ClassifyGitFailureOptions {
  /** Whether exit code 1 is a normal result (git diff semantics). */
  allowExit1?: boolean;
  /** Human-readable command name for messages, e.g. "git status". */
  what: string;
}

/**
 * Maps a {@link GitResult} to the {@link GitError} it implies, or null when the
 * exit was acceptable. `GIT_UNAVAILABLE` for a missing/unspawnable binary or a
 * directory that is not a git repository; `GIT_COMMAND_FAILED` for any other
 * unexpected exit. The message is written to be understandable to ChatGPT.
 */
export function classifyGitFailure(
  result: GitResult,
  opts: ClassifyGitFailureOptions,
): GitError | null {
  if (result.spawnError !== undefined) {
    return unavailable(`git is unavailable (${opts.what}): ${result.spawnError}`, result);
  }
  if (result.timedOut) {
    return new GitError("GIT_COMMAND_FAILED", `${opts.what} timed out`, { timedOut: true });
  }
  const ok = opts.allowExit1
    ? result.exitCode === 0 || result.exitCode === 1
    : result.exitCode === 0;
  if (ok) return null;
  if (isNotARepository(result)) {
    return unavailable(`${opts.what}: not a git repository`, result);
  }
  return new GitError(
    "GIT_COMMAND_FAILED",
    `${opts.what} failed with exit code ${result.exitCode ?? "unknown"}: ${firstLine(result.stderr)}`,
    { exitCode: result.exitCode, stderr: result.stderr },
  );
}

function unavailable(reason: string, result: GitResult): GitError {
  return new GitError(
    "GIT_UNAVAILABLE",
    `Git is unavailable (${reason}). Repository analysis works normally. Git-specific MCP tools are disabled.`,
    { exitCode: result.exitCode, stderr: result.stderr },
  );
}

/**
 * git's "not a repository" failure. `git status`/`git rev-parse` exit 128 with
 * "fatal: not a git repository"; `git diff` exits 129 with "warning: Not a git
 * repository". Both match here.
 */
function isNotARepository(result: GitResult): boolean {
  return result.exitCode !== 0 && result.exitCode !== null && /not a git repository/i.test(result.stderr);
}

function firstLine(s: string): string {
  const line = s.trim().split(/\r?\n/, 1)[0];
  return line === undefined || line === "" ? "(no stderr)" : line;
}

/**
 * True when `rootPath` is inside a git work tree. False when git is missing,
 * the directory is not a repository, or the probe fails — the caller treats
 * those identically (GIT_UNAVAILABLE).
 */
export async function isGitRepository(run: GitRun, rootPath: string): Promise<boolean> {
  const result = await run(["rev-parse", "--is-inside-work-tree"], { cwd: rootPath });
  return result.exitCode === 0 && result.stdout.trim() === "true";
}

/**
 * Resolves the enclosing repository root (toplevel) for `canonicalRoot`, or
 * null when git is unavailable or the directory is not a work tree. Status,
 * diff and log run from this root so paths stay repo-relative and consistent
 * even when a repository is registered at a subdirectory.
 */
export async function getRepoRoot(run: GitRun, canonicalRoot: string): Promise<string | null> {
  const result = await run(["rev-parse", "--show-toplevel"], { cwd: canonicalRoot });
  if (result.exitCode !== 0) return null;
  const root = result.stdout.trim();
  return root === "" ? null : root;
}
