/**
 * Default sensitive-file denylist (plan §8).
 *
 * Files matching `DEFAULT_SENSITIVE_PATTERNS` are never read, listed or
 * searched by MCP tools. Matching uses gitignore semantics via the `ignore`
 * package, which gives exactly the §8 behaviour for free:
 *
 *   - a filename pattern with no slash (`.env`, `*.pem`, `id_rsa`, …) matches
 *     that basename at any depth of the tree;
 *   - a directory pattern with a trailing slash (`.aws/`, `.ssh/`, `.gnupg/`)
 *     matches the directory and everything under it at any depth;
 *   - matching is case-insensitive on Windows.
 *
 * The check is cheap and dependency-free of the filesystem: it runs against the
 * repo-relative path, so it works for paths that do not exist yet.
 */
import ignore from "ignore";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { DEFAULT_SENSITIVE_PATTERNS } from "@repobridge/shared";

/** Message attached to every sensitive-file denial (§8). */
export const SENSITIVE_FILE_DENIED_MESSAGE =
  "This file is protected by RepoBridge security policy.";

/** §8 denial shape returned to MCP clients. */
export interface SensitiveFileDenial {
  error: "sensitive_file_denied";
  /** The requested path exactly as provided by the caller. */
  path: string;
  message: string;
}

/** The `error` discriminator for a sensitive-file denial (§8). */
export const SENSITIVE_FILE_DENIED = "sensitive_file_denied" as const;

const SENSITIVE_MATCHER = ignore({
  ignorecase: process.platform === "win32",
}).add(DEFAULT_SENSITIVE_PATTERNS);

/** Normalises a path for pattern matching: `/` separators, no `./` prefix. */
function normalizeForMatch(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/**
 * Reduces a requested path to the string the denylist matches against.
 *
 * Relative requests are matched as-is. Absolute requests that resolve inside
 * the root are folded to their repo-relative form (so a repo that happens to
 * live under a directory named `.aws` is not wholesale denied); absolute
 * requests that fall outside the root have any volume prefix stripped and are
 * matched on the remaining segments as a belt-and-braces measure — the path
 * sandbox rejects those anyway, and the `ignore` matcher requires a relative
 * path.
 */
function matchTarget(repoRoot: string, requestedPath: string): string {
  const raw = requestedPath.trim();
  if (raw === "" || raw === ".") return "";
  const rel = relative(repoRoot, resolve(repoRoot, raw));
  if (rel === "") return "";
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) {
    return normalizeForMatch(rel);
  }
  // Outside the repo: drop any drive/UNC root and leading separators.
  return normalizeForMatch(raw).replace(/^[A-Za-z]:/, "").replace(/^[/\\]+/, "");
}

/** Probes both the file and directory forms, tolerating non-relative input. */
function probe(target: string): string | null {
  try {
    const asFile = SENSITIVE_MATCHER.test(target);
    if (asFile.ignored) return asFile.rule?.pattern ?? "";
    const asDir = SENSITIVE_MATCHER.test(`${target}/`);
    if (asDir.ignored) return asDir.rule?.pattern ?? "";
  } catch {
    // Input the matcher refuses (e.g. still-absolute) — the sandbox rejects it.
  }
  return null;
}

/**
 * Returns the first §8 pattern that matches `requestedPath`, or null when the
 * path is not sensitive. Both the file form and the directory form (trailing
 * slash) are probed so a directory request like `.aws` is caught by `.aws/`.
 */
export function matchSensitivePattern(repoRoot: string, requestedPath: string): string | null {
  const target = matchTarget(repoRoot, requestedPath);
  if (target === "") return null;
  return probe(target);
}

/** True when the requested path is on the §8 sensitive-file denylist. */
export function isSensitivePath(repoRoot: string, requestedPath: string): boolean {
  return matchSensitivePattern(repoRoot, requestedPath) !== null;
}

/** Builds the exact §8 denial JSON shape for a sensitive file. */
export function deniedSensitiveResponse(_repoRoot: string, requestedPath: string): SensitiveFileDenial {
  return {
    error: SENSITIVE_FILE_DENIED,
    path: requestedPath,
    message: SENSITIVE_FILE_DENIED_MESSAGE,
  };
}
