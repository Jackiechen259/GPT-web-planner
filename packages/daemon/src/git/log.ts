/**
 * Read-only git log (plan §27, §17, §32).
 *
 * `git log -z --format=%H%x1f%h%x1f%an%x1f%aI%x1f%s` — NUL-separated commits,
 * `\x1f`-separated fields (robust against `|` in author names), `%aI`
 * ISO-8601 dates. The count is hard-capped at 100 (plan §27); the request asks
 * for cap+1 so the extra commit signals truncation, mirroring the ripgrep
 * cap+1 probe in search/rg.ts. An optional repo-relative `path` is appended
 * after `--` to limit commits touching one path.
 *
 * A repository with no commits yet is a normal state, not an error: git exits
 * 128 with "does not have any commits yet", surfaced here as an empty log.
 */
import { assertSafePositional, classifyGitFailure, type GitRun } from "./runner.js";

/** Hard maximum commit count (plan §27). */
export const MAX_GIT_LOG_COMMITS = 100;
/** Default count when the caller does not request one. */
export const DEFAULT_GIT_LOG_COMMITS = 30;

export interface LogRequest {
  /** Desired commit count; clamped to [1, 100]. */
  maxCount?: number;
  /** Optional repo-relative path; limits the log to commits touching it. */
  path?: string;
}

export interface GitCommit {
  hash: string;
  shortHash: string;
  author: string;
  /** Author date, ISO-8601 (`%aI`). */
  date: string;
  subject: string;
}

export interface GitLog {
  commits: GitCommit[];
  /** True when more commits exist than were returned (hard cap hit). */
  truncated: boolean;
}

/**
 * Clamps a requested count to [1, MAX_GIT_LOG_COMMITS]; malformed or
 * non-finite input degrades to the default instead of producing NaN.
 */
export function clampLogMaxCount(maxCount: number | undefined): number {
  const requested =
    maxCount === undefined || !Number.isFinite(maxCount)
      ? DEFAULT_GIT_LOG_COMMITS
      : Math.floor(maxCount);
  return Math.min(Math.max(1, requested), MAX_GIT_LOG_COMMITS);
}

/**
 * Builds the fixed `git log` argv. Asks for `cap + 1` commits so truncation is
 * detectable. Pure — the flag guard runs here.
 */
export function buildLogArgs(request: LogRequest = {}): string[] {
  assertSafePositional([request.path]);
  const args: string[] = [
    "log",
    "-z",
    "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s",
    "-n",
    String(clampLogMaxCount(request.maxCount) + 1),
    "--",
  ];
  if (request.path !== undefined) args.push(request.path);
  return args;
}

/**
 * Parses `git log -z --format=...` output (NUL-separated commits,
 * `\x1f`-separated fields). Pure.
 */
export function parseGitLog(output: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const record of output.split("\0")) {
    if (record === "") continue;
    const [hash, shortHash, author, date, subject] = record.split("\x1f");
    if (hash === undefined) continue;
    commits.push({
      hash,
      shortHash: shortHash ?? "",
      author: author ?? "",
      date: date ?? "",
      subject: subject ?? "",
    });
  }
  return commits;
}

/**
 * Runs the capped `git log` at the repository root. Throws {@link GitError}
 * (GIT_UNAVAILABLE) when git is missing or the root is not a repository, and
 * GIT_COMMAND_FAILED for any other unexpected exit.
 */
export async function getLog(
  run: GitRun,
  repoRoot: string,
  request: LogRequest = {},
): Promise<GitLog> {
  const result = await run(buildLogArgs(request), { cwd: repoRoot });
  if (result.exitCode !== 0) {
    // Unborn branch: "does not have any commits yet" is a normal empty state.
    if (result.exitCode === 128 && /does not have any commits yet/i.test(result.stderr)) {
      return { commits: [], truncated: false };
    }
    const failure = classifyGitFailure(result, { what: "git log" });
    if (failure !== null) throw failure;
  }
  const maxCount = clampLogMaxCount(request.maxCount);
  const commits = parseGitLog(result.stdout);
  const truncated = commits.length > maxCount;
  return { commits: truncated ? commits.slice(0, maxCount) : commits, truncated };
}
