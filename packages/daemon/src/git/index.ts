/**
 * Read-only git service facade (plan §17, §25–§27, §58).
 *
 * `createGitService` owns the binary selection (`gitPath` override → PATH), the
 * one-shot availability probe (`isAvailable`, cached) and the repo-root
 * resolution every read runs from. It exposes ONLY status/diff/log: the
 * module's command words are `status`, `diff`, `log`, `rev-parse` and
 * `--version` — no modifying git command exists anywhere in src/git/.
 *
 * Error contract (§58): the methods throw {@link GitError} with GIT_UNAVAILABLE
 * when git is missing or the directory is not a repository (repository analysis
 * keeps working — only git tools are disabled) and GIT_COMMAND_FAILED for any
 * other unexpected git exit. Callers surface the message to ChatGPT verbatim.
 */
import type { DaemonConfig } from "../config/index.js";
import type { Logger } from "../logging/index.js";
import { getDiff as diffInRepo, type DiffRequest, type GitDiff } from "./diff.js";
import { getLog as logInRepo, type GitLog, type LogRequest } from "./log.js";
import { classifyGitFailure, GitError, runGit, type GitRun } from "./runner.js";
import { getStatus as statusInRepo, type GitStatus } from "./status.js";

export {
  assertSafePositional,
  GitArgGuardError,
  GitError,
  isGitRepository,
  type ClassifyGitFailureOptions,
  type GitErrorCode,
  type GitResult,
  type GitRun,
} from "./runner.js";
export { getStatus, parsePorcelainV2 } from "./status.js";
export type { AheadBehind, ChangedFile, ChangedStatus, GitStatus } from "./status.js";
export {
  buildDiffArgs,
  buildNumstatArgs,
  DIFF_TRUNCATION_MARKER,
  getDiff,
  parseNumstat,
  truncateDiffUtf8,
} from "./diff.js";
export type { ChangedFileStat, DiffRequest, DiffStats, GitDiff } from "./diff.js";
export {
  buildLogArgs,
  clampLogMaxCount,
  DEFAULT_GIT_LOG_COMMITS,
  getLog,
  MAX_GIT_LOG_COMMITS,
  parseGitLog,
} from "./log.js";
export type { GitCommit, GitLog, LogRequest } from "./log.js";

export interface GitServiceDeps {
  /** Resolved daemon config; only `gitPath` is used. */
  config: Pick<DaemonConfig, "gitPath">;
  logger: Logger;
}

export interface GitService {
  /** Structured status for the repository rooted at `canonicalRoot`. */
  getStatus(canonicalRoot: string): Promise<GitStatus>;
  /** Diff (worktree / base..head / path-scoped) for the repository. */
  getDiff(canonicalRoot: string, request?: DiffRequest): Promise<GitDiff>;
  /** Capped commit log for the repository. */
  getLog(canonicalRoot: string, request?: LogRequest): Promise<GitLog>;
  /**
   * True when a usable git binary was found. Cached after the first probe, so
   * the UI/MCP can show "Git unavailable — repository analysis works normally,
   * git-specific tools are disabled" (plan §17) without re-spawning.
   */
  isAvailable(): Promise<boolean>;
}

/** How long the one-shot `git --version` availability probe may take. */
export const GIT_AVAILABILITY_PROBE_TIMEOUT_MS = 5_000;

/**
 * Creates the read-only git service. `config.gitPath` overrides the binary
 * resolved from PATH; a missing/unrunnable override yields GIT_UNAVAILABLE,
 * never a crash.
 */
export function createGitService(deps: GitServiceDeps): GitService {
  const binary = deps.config.gitPath ?? "git";
  const run: GitRun = (args, opts) => runGit(binary, args, opts);
  const log = deps.logger.child({ module: "git" });

  let availability: boolean | null = null;
  let probe: Promise<boolean> | null = null;

  const isAvailable = async (): Promise<boolean> => {
    if (availability !== null) return availability;
    probe ??= (async () => {
      const result = await runGit(binary, ["--version"], {
        cwd: process.cwd(),
        timeoutMs: GIT_AVAILABILITY_PROBE_TIMEOUT_MS,
      });
      availability = result.exitCode === 0 && result.spawnError === undefined;
      if (!availability) {
        log.warn("git is not available; git-specific tools disabled", {
          gitPath: deps.config.gitPath,
          error: result.spawnError ?? result.stderr.slice(0, 200),
        });
      }
      return availability;
    })();
    return probe;
  };

  /**
   * Resolves the repository root every read runs from, failing with a precise
   * GIT_UNAVAILABLE when git is missing or the directory is not a work tree.
   */
  const requireRepoRoot = async (canonicalRoot: string): Promise<string> => {
    const result = await run(["rev-parse", "--show-toplevel"], { cwd: canonicalRoot });
    if (result.exitCode === 0) {
      const root = result.stdout.trim();
      if (root !== "") return root;
    }
    const failure = classifyGitFailure(result, { what: "repository root" });
    if (failure !== null) throw failure;
    throw new GitError(
      "GIT_UNAVAILABLE",
      "Git is unavailable (repository root could not be resolved). Repository analysis works normally. Git-specific MCP tools are disabled.",
      { exitCode: result.exitCode, stderr: result.stderr },
    );
  };

  return {
    isAvailable,
    async getStatus(canonicalRoot: string): Promise<GitStatus> {
      const repoRoot = await requireRepoRoot(canonicalRoot);
      return statusInRepo(run, repoRoot);
    },
    async getDiff(canonicalRoot: string, request: DiffRequest = {}): Promise<GitDiff> {
      const repoRoot = await requireRepoRoot(canonicalRoot);
      return diffInRepo(run, repoRoot, request);
    },
    async getLog(canonicalRoot: string, request: LogRequest = {}): Promise<GitLog> {
      const repoRoot = await requireRepoRoot(canonicalRoot);
      return logInRepo(run, repoRoot, request);
    },
  };
}
