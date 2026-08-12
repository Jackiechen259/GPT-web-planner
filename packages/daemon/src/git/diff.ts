/**
 * Read-only git diff (plan §26, §17, §32, §50).
 *
 * Three revision modes, all from FIXED templates with user revs/paths appended
 * as positional args after `--` (never a shell string):
 *
 *   - no base/head → working-tree diff (`git diff`)
 *   - base only     → base..worktree
 *   - base + head   → base..head
 *   - optional path → scoped to one repo-relative path
 *   - optional paths → scoped to an explicit set of repo-relative paths
 *
 * Stats come from `git diff --numstat -z` (NUL-separated, verbatim paths) and
 * the diff text from plain `git diff`. When the rendered text exceeds
 * `MAX_GIT_DIFF_BYTES` (256 KiB, plan §50) it is truncated on a UTF-8
 * boundary with the changed-files list and totals intact — plan §26 "changed
 * files, statistics, truncated diff".
 */
import { MAX_GIT_DIFF_BYTES } from "@repobridge/shared";
import { assertSafePositional, classifyGitFailure, type GitRun } from "./runner.js";

export interface DiffRequest {
  /** Revision to diff against, or the base when `head` is also given. */
  base?: string;
  /** Diff `base..head` when both are given. */
  head?: string;
  /** Optional repo-relative path scoping the diff (after `--`). */
  path?: string;
  /**
   * Alternative to `path`: an explicit set of repo-relative paths scoping the
   * diff (after `--`). Used to re-render a diff restricted to a subset of the
   * change set; mutually exclusive with `path` in practice (`path` wins).
   */
  paths?: readonly string[];
}

export interface ChangedFileStat {
  path: string;
  addedLines: number;
  removedLines: number;
}

export interface DiffStats {
  filesChanged: number;
  insertions: number;
  deletions: number;
}

export interface GitDiff {
  changedFiles: ChangedFileStat[];
  stats: DiffStats;
  /** Unified diff text; truncated at `MAX_GIT_DIFF_BYTES` when `truncated`. */
  diff: string;
  truncated: boolean;
}

/** Computes the rev/path positional segments shared by diff and numstat. */
function scopeArgs(request: DiffRequest): { revs: string[]; paths: string[] } {
  const revs =
    request.base === undefined
      ? []
      : request.head === undefined
        ? [request.base]
        : [request.base, request.head];
  const paths = request.path !== undefined ? [request.path] : [...(request.paths ?? [])];
  return { revs, paths };
}

/** Builds the fixed `git diff` argv for a request. Pure — the guard runs here. */
export function buildDiffArgs(request: DiffRequest = {}): string[] {
  assertSafePositional([request.base, request.head, request.path, ...(request.paths ?? [])]);
  const { revs, paths } = scopeArgs(request);
  return ["diff", ...revs, "--", ...paths];
}

/** Builds the fixed `git diff --numstat -z` argv for a request. Pure. */
export function buildNumstatArgs(request: DiffRequest = {}): string[] {
  assertSafePositional([request.base, request.head, request.path, ...(request.paths ?? [])]);
  const { revs, paths } = scopeArgs(request);
  return ["diff", "--numstat", "-z", ...revs, "--", ...paths];
}

/**
 * Parses `git diff --numstat -z` output into per-file line counts. Records are
 * NUL-separated, each `added\tdeleted\tpath`. Binary files show `-` and count
 * 0. A detected rename is emitted as `added\tdeleted\t\0oldpath\0newpath` (the
 * path field is empty, then old and new names follow as records); the new name
 * (last record) is used.
 */
export function parseNumstat(output: string): ChangedFileStat[] {
  const records = output.split("\0");
  const files: ChangedFileStat[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i] ?? "";
    if (record === "") continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(record);
    if (m === null) continue;
    const addedLines = m[1] === "-" ? 0 : Number(m[1]);
    const removedLines = m[2] === "-" ? 0 : Number(m[2]);
    let path = m[3] ?? "";
    if (path === "") {
      const newName = records[i + 2];
      if (newName === undefined || newName === "") continue;
      path = newName;
      i += 2; // consume the old + new name records
    }
    files.push({ path, addedLines, removedLines });
  }
  return files;
}

/** Marker appended when a diff is cut at the byte budget. */
export const DIFF_TRUNCATION_MARKER =
  "\n... [diff truncated at 256 KiB — request a single file with a path]";

/**
 * Truncates `text` to at most `maxBytes` UTF-8 bytes on a code-point boundary,
 * appending {@link DIFF_TRUNCATION_MARKER} when it fits so the client sees a
 * clear cut. Pure — the budget is measured on the UTF-8 encoding, not the JS
 * string length (multibyte characters).
 */
export function truncateDiffUtf8(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text) <= maxBytes) return { text, truncated: false };
  const markerBytes = Buffer.byteLength(DIFF_TRUNCATION_MARKER);
  if (markerBytes >= maxBytes) {
    // No room for the marker — return a bare cut at the budget.
    return { text: sliceUtf8ByBytes(text, maxBytes), truncated: true };
  }
  return {
    text: sliceUtf8ByBytes(text, maxBytes - markerBytes) + DIFF_TRUNCATION_MARKER,
    truncated: true,
  };
}

/** Cuts `text` to the longest prefix of at most `maxBytes` UTF-8 bytes. */
function sliceUtf8ByBytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let index = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch);
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    index += ch.length;
  }
  return text.slice(0, index);
}

/**
 * Renders a diff and its stats for the request at the repository root. Throws
 * {@link GitError} (GIT_UNAVAILABLE) when git is missing or the root is not a
 * repository; GIT_COMMAND_FAILED for an unexpected exit (e.g. an unknown
 * revision). A repo with no differences returns an empty diff with zero stats.
 */
export async function getDiff(
  run: GitRun,
  repoRoot: string,
  request: DiffRequest = {},
  maxBytes: number = MAX_GIT_DIFF_BYTES,
): Promise<GitDiff> {
  const [textResult, numstatResult] = await Promise.all([
    run(buildDiffArgs(request), { cwd: repoRoot }),
    run(buildNumstatArgs(request), { cwd: repoRoot }),
  ]);

  const textFailure = classifyGitFailure(textResult, { what: "git diff", allowExit1: true });
  if (textFailure !== null) throw textFailure;
  const numstatFailure = classifyGitFailure(numstatResult, {
    what: "git diff --numstat",
    allowExit1: true,
  });
  if (numstatFailure !== null) throw numstatFailure;

  const changedFiles = parseNumstat(numstatResult.stdout);
  const stats: DiffStats = {
    filesChanged: changedFiles.length,
    insertions: changedFiles.reduce((sum, file) => sum + file.addedLines, 0),
    deletions: changedFiles.reduce((sum, file) => sum + file.removedLines, 0),
  };
  const { text, truncated } = truncateDiffUtf8(textResult.stdout, maxBytes);
  return { changedFiles, stats, diff: text, truncated };
}
