/**
 * Read-only git status (plan §25, §17, §32).
 *
 * Uses `git status --porcelain=v2 --branch -z` — machine-readable and
 * NUL-separated, so filenames with spaces, non-ASCII characters or even
 * newlines survive verbatim (never quoted). The header lines carry the branch
 * (`branch.head`, `(detached)` → null), the upstream (`branch.upstream`) and
 * ahead/behind counts (`branch.ab`).
 *
 * Entry lines are categorised into staged (index) / unstaged (worktree) /
 * untracked. Unmerged (conflicted) files live in the index, so they are
 * reported in `staged` with status `"conflicted"`. Renames (type `2`) report
 * the new path; the `-z` original-path record that follows is consumed and
 * dropped by {@link parsePorcelainV2}.
 *
 * The command is a FIXED template — no user input is interpolated.
 */
import { classifyGitFailure, type GitRun } from "./runner.js";

/** Stable status label for a changed file (porcelain-v2 XY letters → words). */
export type ChangedStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "untracked"
  | "conflicted";

export interface ChangedFile {
  /** Repo-relative path, forward slashes. */
  path: string;
  status: ChangedStatus;
}

export interface AheadBehind {
  ahead: number;
  behind: number;
}

export interface GitStatus {
  /** Current branch name, or null on a detached HEAD. */
  branch: string | null;
  /** Whether the current branch tracks a remote upstream. */
  hasRemote: boolean;
  /** Changes in the index (staged). */
  staged: ChangedFile[];
  /** Changes in the working tree (unstaged). */
  unstaged: ChangedFile[];
  /** Untracked file paths, repo-relative. */
  untracked: string[];
  /** Ahead/behind vs the tracked upstream, when known. */
  aheadBehind: AheadBehind | null;
}

const STATUS_LABEL: Readonly<Record<string, ChangedStatus>> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "added", // copy — surfaced as added
  T: "modified", // type change
  U: "conflicted",
};

/** Maps one porcelain-v2 XY column (index or worktree) to a label, or null for ".". */
function labelFor(code: string): ChangedStatus | null {
  return STATUS_LABEL[code] ?? null;
}

/**
 * Parses `git status --porcelain=v2 --branch -z` output (NUL-separated
 * records). Pure and unit-testable with handcrafted input including NUL bytes.
 */
export function parsePorcelainV2(output: string): GitStatus {
  let branch: string | null = null;
  let hasRemote = false;
  let aheadBehind: AheadBehind | null = null;
  const staged: ChangedFile[] = [];
  const unstaged: ChangedFile[] = [];
  const untracked: string[] = [];

  for (const record of output.split("\0")) {
    if (record === "") continue;

    if (record.startsWith("# ")) {
      const header = record.slice(2);
      if (header.startsWith("branch.head ")) {
        const name = header.slice("branch.head ".length);
        branch = name === "(detached)" ? null : name;
      } else if (header.startsWith("branch.upstream ")) {
        hasRemote = true;
      } else if (header.startsWith("branch.ab ")) {
        const m = /^branch\.ab \+(\d+) -(\d+)$/.exec(header);
        if (m !== null) {
          aheadBehind = { ahead: Number(m[1]), behind: Number(m[2]) };
        }
      }
      continue;
    }

    if (record.startsWith("? ")) {
      untracked.push(record.slice(2));
      continue;
    }

    if (record.startsWith("1 ")) {
      // `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>` — the 7 metadata tokens
      // are fixed and space-separated, but the path (the final field) may itself
      // contain spaces and is emitted verbatim (porcelain v2 -z: "pathnames are
      // printed as is and without any quoting"). Take everything after the
      // metadata tokens rather than the last split field, or `my file.txt`
      // would be truncated to `file.txt`.
      const fields = record.slice(2).split(" ");
      const xy = fields[0] ?? "";
      const path = fields.slice(7).join(" ");
      if (path !== "") pushChanges(staged, unstaged, path, xy);
      continue;
    }

    if (record.startsWith("2 ")) {
      // Rename: `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <newpath>`
      // — 8 fixed metadata tokens. The `-z` original path is a separate NUL
      // record and is dropped below; the new path is the verbatim remainder.
      const fields = record.slice(2).split(" ");
      const xy = fields[0] ?? "";
      const path = fields.slice(8).join(" ");
      if (path !== "") pushChanges(staged, unstaged, path, xy);
      continue;
    }

    if (record.startsWith("u ")) {
      // Unmerged: `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`
      // — 9 fixed metadata tokens; the path is the verbatim remainder.
      const fields = record.slice(2).split(" ");
      const path = fields.slice(9).join(" ");
      if (path !== "") staged.push({ path, status: "conflicted" });
      continue;
    }

    // Unknown record (e.g. the `-z` rename original-path) — ignored.
  }

  return { branch, hasRemote, staged, unstaged, untracked, aheadBehind };
}

function pushChanges(
  staged: ChangedFile[],
  unstaged: ChangedFile[],
  path: string,
  xy: string,
): void {
  const index = labelFor(xy[0] ?? "");
  const worktree = labelFor(xy[1] ?? "");
  if (index !== null) staged.push({ path, status: index });
  if (worktree !== null) unstaged.push({ path, status: worktree });
}

/**
 * Runs `git status --porcelain=v2 --branch -z` at the repository root and
 * parses it. Throws {@link GitError} (GIT_UNAVAILABLE) when git is missing or
 * the root is not a repository; GIT_COMMAND_FAILED on any other non-zero exit.
 */
export async function getStatus(run: GitRun, repoRoot: string): Promise<GitStatus> {
  const result = await run(["status", "--porcelain=v2", "--branch", "-z"], { cwd: repoRoot });
  const failure = classifyGitFailure(result, { what: "git status" });
  if (failure !== null) throw failure;
  return parsePorcelainV2(result.stdout);
}
