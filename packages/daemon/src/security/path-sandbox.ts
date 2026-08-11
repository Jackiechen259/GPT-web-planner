/**
 * Repository path sandbox (plan §7, §60).
 *
 * `resolveRepositoryPath` is the single choke point every MCP tool must pass a
 * requested path through before touching the filesystem. It:
 *
 *   1. canonicalises the repository root (realpath, resolving any symlink or
 *      Windows junction in the root itself);
 *   2. joins the requested path against the root (never concatenates strings);
 *   3. resolves symlinks and Windows junctions in the final target, including
 *      the "nearest existing ancestor" case for paths that do not exist yet;
 *   4. canonicalises the final target;
 *   5. rejects the target unless it is the root itself or a descendant of it
 *      (case-insensitive on Windows).
 *
 * The descendant check is a resolved-path containment test, never a string
 * prefix test, so `../`, absolute paths, UNC paths, drive-letter paths, case
 * differences and symlink/junction escapes are all handled in one place. Later
 * MCP tools build on this — they must NOT re-implement sandbox logic.
 */
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, parse, relative, resolve, sep } from "node:path";

/** §58 error code for paths that escape an authorised repository. */
export const PATH_OUTSIDE_REPOSITORY = "PATH_OUTSIDE_REPOSITORY" as const;

/** Structured denial returned to MCP clients for an escaping path (§58). */
export interface PathOutsideDenial {
  error: typeof PATH_OUTSIDE_REPOSITORY;
  /** The requested path exactly as the caller provided it. */
  path: string;
  message: string;
}

/** Thrown by {@link resolveRepositoryPath} when the resolved target escapes the root. */
export class PathOutsideRepositoryError extends Error {
  readonly code = PATH_OUTSIDE_REPOSITORY;
  constructor(
    readonly repoRoot: string,
    readonly requestedPath: string,
    reason = "the resolved path is outside the repository root",
  ) {
    super(`path outside repository (${reason}): ${requestedPath}`);
    this.name = "PathOutsideRepositoryError";
  }
}

/**
 * Builds the §58 denial shape for an escaping path. `path` is the requested
 * path exactly as provided by the caller.
 */
export function pathOutsideRepository(repoRoot: string, requestedPath: string): PathOutsideDenial {
  return {
    error: PATH_OUTSIDE_REPOSITORY,
    path: requestedPath,
    message:
      "The requested path is outside the authorised repository root. Paths are interpreted relative to the repository and may not escape it.",
  };
}

/** Internal signal for a failure that must surface as an escape denial. */
class SandboxReject extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "SandboxReject";
  }
}

/** Windows paths are case-insensitive; fold both sides before the containment test. */
function foldCase(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/**
 * Normalises a win32 volume root (a drive letter or UNC share prefix) for
 * comparison: separators are folded to `/`, trailing separators stripped and
 * the result lowercased. `path.win32.parse` preserves the input separators, so
 * `C:/` and `C:\` would otherwise compare unequal after lowercasing (§60 mixed
 * separators). Only meaningful on win32.
 */
function normalizeVolume(vol: string): string {
  return vol.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * True when `target` is `root` itself or a descendant of it. The comparison is
 * performed on resolved paths (symlinks/junctions already expanded) and is
 * case-insensitive on win32. A target on a different volume yields an absolute
 * `relative()` result, which is rejected too.
 */
function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(foldCase(root), foldCase(target));
  if (rel === "") return true; // target is the root itself
  if (isAbsolute(rel)) return false; // different drive/volume
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

function isErrno(err: unknown, code: string): boolean {
  return (
    typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === code
  );
}

/**
 * Resolves the final target of a path that does not (yet) exist on disk:
 * realpath the nearest existing ancestor, then walk back DOWN through the
 * missing components verifying each with lstat. A component that exists but is
 * a symlink/junction is fully resolved; a dangling link fails closed, because
 * its target may be created outside the root later.
 */
function resolveMissingTarget(resolved: string): string {
  const missing: string[] = [];
  let existing = normalize(resolved);

  for (;;) {
    try {
      const real = realpathSync(existing);
      return missing.length === 0 ? real : walkDownExisting(real, missing);
    } catch (err) {
      if (!isErrno(err, "ENOENT")) throw err;
      const parent = dirname(existing);
      if (parent === existing) {
        // No real ancestor — e.g. an unresolvable drive/UNC root. Fail closed.
        throw err;
      }
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
}

/** Verifies each previously-missing component below the realpath'd `anchor`. */
function walkDownExisting(anchor: string, missing: readonly string[]): string {
  let acc = anchor;
  for (let i = 0; i < missing.length; i++) {
    const comp = missing[i];
    if (comp === undefined) continue; // unreachable under noUncheckedIndexedAccess
    const candidate = join(acc, comp);
    let lst;
    try {
      lst = lstatSync(candidate);
    } catch (err) {
      if (isErrno(err, "ENOENT")) {
        // First not-yet-created component: append the rest verbatim. Nothing
        // past here can be a symlink because it does not exist.
        const rest = missing.slice(i + 1);
        return rest.length === 0 ? candidate : join(acc, comp, ...rest);
      }
      throw err;
    }
    if (lst.isSymbolicLink()) {
      try {
        acc = realpathSync(candidate);
      } catch (err) {
        if (isErrno(err, "ENOENT")) {
          throw new SandboxReject("a symlink/junction in the path points nowhere and may escape later");
        }
        throw err;
      }
    } else {
      acc = candidate;
    }
  }
  return acc;
}

/**
 * Resolves `requestedPath` inside the repository rooted at `repoRoot` and
 * returns the canonical absolute path of the target, or throws
 * {@link PathOutsideRepositoryError} if the target would escape the root.
 *
 * The target need not exist yet: paths whose parent exists inside the root are
 * allowed so callers can produce FILE_NOT_FOUND rather than a sandbox denial.
 *
 * @param repoRoot      Canonical root of the authorised repository.
 * @param requestedPath Path relative to `repoRoot` (forward or back slashes,
 *                      absolute paths, `..` and `.` segments are all handled).
 */
export function resolveRepositoryPath(repoRoot: string, requestedPath: string): string {
  if (requestedPath.includes("\0")) {
    throw new PathOutsideRepositoryError(repoRoot, requestedPath, "path contains a NUL byte");
  }

  let root: string;
  try {
    root = realpathSync(repoRoot);
  } catch {
    throw new PathOutsideRepositoryError(repoRoot, requestedPath, "repository root is not accessible");
  }

  // On Windows, an absolute request on a different volume (another drive, a UNC
  // share, or a root-relative `/foo`) can never be inside the repo root. Reject
  // before any filesystem call — a realpath attempt on a nonexistent UNC share
  // blocks for the SMB timeout and is an easy denial-of-service on this path.
  if (process.platform === "win32") {
    const requestedRoot = parse(requestedPath).root;
    const repoRootVolume = parse(root).root;
    // Separator-insensitive, case-insensitive volume comparison, so an absolute
    // in-repo path sent with forward slashes (`C:/…/repo/src/a.ts`) is not
    // falsely denied while its backslash twin is allowed (§60 mixed separators).
    if (requestedRoot !== "" && normalizeVolume(requestedRoot) !== normalizeVolume(repoRootVolume)) {
      throw new PathOutsideRepositoryError(
        repoRoot,
        requestedPath,
        "path is on a different volume than the repository",
      );
    }
  }

  const resolved = resolve(root, requestedPath);
  let target: string;
  try {
    target = realpathSync(resolved);
  } catch (err) {
    if (isErrno(err, "ENOENT")) {
      try {
        target = resolveMissingTarget(resolved);
      } catch (inner) {
        if (inner instanceof SandboxReject) {
          throw new PathOutsideRepositoryError(repoRoot, requestedPath, inner.reason);
        }
        // Any other failure while walking a non-existent target (EACCES on an
        // unreadable ancestor, ELOOP during the upward walk, ...) surfaces as a
        // structured denial so MCP callers never see raw OS errors.
        throw new PathOutsideRepositoryError(repoRoot, requestedPath, "cannot resolve the requested path");
      }
    } else {
      throw new PathOutsideRepositoryError(repoRoot, requestedPath, "cannot resolve the requested path");
    }
  }

  if (!isInsideRoot(root, target)) {
    throw new PathOutsideRepositoryError(repoRoot, requestedPath);
  }
  return target;
}
