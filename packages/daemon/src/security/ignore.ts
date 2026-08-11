/**
 * Ignore system (plan §9).
 *
 * `createIgnoreMatcher` unions three rule sources, in precedence order (later
 * rules win, matching git's "last matching pattern decides"):
 *
 *   1. the shared default ignore patterns (`node_modules/`, `dist/`, …);
 *   2. `.gitignore` files loaded from the repository — root first, then
 *      per-directory files, so the closest `.gitignore` wins for any given
 *      path; each file's patterns are scoped to its own directory;
 *   3. user custom rules (`extraPatterns`), which therefore override both
 *      defaults and repository `.gitignore` files.
 *
 * Per-directory scoping follows gitignore semantics: a pattern without a slash
 * (`foo.js`) matches at any depth below the `.gitignore`'s directory, while a
 * pattern with a slash (`/foo.js`, `foo/bar.js`) is anchored to it. The
 * `ignore` package supplies real gitignore semantics (negation `!`, dir-only
 * trailing-slash patterns, anchored patterns, and the rule that a file under an
 * ignored directory cannot be re-included by negation).
 */
import { readFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import ignore from "ignore";
import { DEFAULT_IGNORE_PATTERNS } from "@repobridge/shared";

/** One parsed `.gitignore` file, scoped to a repository-relative directory. */
export interface GitignoreRule {
  /** Repo-relative directory containing the file (`""` for the root). */
  dir: string;
  /** Raw, non-empty, non-comment pattern lines from the file. */
  patterns: string[];
}

export interface IgnoreMatcherOptions {
  /**
   * Repository root. When given, `gitignorePaths` are interpreted as paths
   * under it and scoped accordingly; when omitted, `gitignorePaths` must be
   * already repo-relative (e.g. `.gitignore`, `src/.gitignore`).
   */
  repoRoot?: string;
  /** `.gitignore` file paths, outermost first (root `.gitignore` first). */
  gitignorePaths?: string[];
  /** User custom rules, added last so they override defaults and repo rules. */
  extraPatterns?: string[];
  /** Additional rules, added after defaults but before `.gitignore` files. */
  additionalRules?: string[];
}

export interface IgnoreMatcher {
  /** True when the repo-relative path is ignored. `isDir` marks directories. */
  isIgnored(relPath: string, isDir: boolean): boolean;
}

const NOT_PATTERN = /^\s*$/;

function validPatterns(patterns: readonly string[]): string[] {
  return patterns.filter((p) => !NOT_PATTERN.test(p) && !p.startsWith("#"));
}

function isErrno(err: unknown, code: string): boolean {
  return (
    typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === code
  );
}

/** Reads a `.gitignore` file, dropping comments and blank lines. */
export function loadGitignorePatterns(filePath: string): string[] {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    // A missing `.gitignore` is not an error — git simply applies no rules from
    // a file that is absent. Other failures (permission denied, ...) still
    // propagate: they signal a real problem worth surfacing.
    if (isErrno(err, "ENOENT")) return [];
    throw err;
  }
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

/**
 * True when a pattern is anchored to its `.gitignore`'s directory (contains a
 * slash in the middle). A trailing slash (dir-only pattern) does not anchor.
 */
export function isAnchoredPattern(pattern: string): boolean {
  return pattern.replace(/\/+$/, "").includes("/");
}

/**
 * Rewrites a pattern from a `.gitignore` in `dir` so the `ignore` package
 * evaluates it with the correct directory scope. Leading `/` marks a
 * root-anchored pattern; everything else matches at any depth below `dir`.
 */
export function scopePatternsForDir(dir: string, patterns: readonly string[]): string[] {
  const prefix = dir.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (prefix === "") return [...patterns];
  const out: string[] = [];
  for (const raw of validPatterns(patterns)) {
    let negative = false;
    let core = raw;
    if (core.startsWith("!")) {
      negative = true;
      core = core.slice(1);
    }
    // A `\#` or `\!` escape keeps the literal character.
    if (core.startsWith("\\")) core = core.slice(1);
    if (core === "") continue;
    const rewritten = isAnchoredPattern(core)
      ? `${prefix}/${core.replace(/^\/+/, "")}`
      : `${prefix}/**/${core}`;
    out.push(negative ? `!${rewritten}` : rewritten);
  }
  return out;
}

/** Sorts rules outermost-directory-first so the closest `.gitignore` wins. */
function sortByDepth(a: GitignoreRule, b: GitignoreRule): number {
  return depthOf(a.dir) - depthOf(b.dir);
}

function depthOf(dir: string): number {
  if (dir === "" || dir === ".") return 0;
  return dir.replace(/\\/g, "/").split("/").filter((s) => s.length > 0).length;
}

/** Normalises a repo-relative path for matching: `/`, no leading `./` or `/`. */
export function normalizeRelPath(relPath: string): string {
  return relPath
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

/**
 * Builds an ignore matcher from default patterns, `.gitignore` files and user
 * rules. `gitignorePaths` are read synchronously; per-directory files are
 * scoped by the directory they live in relative to `repoRoot`.
 */
export function createIgnoreMatcher(options: IgnoreMatcherOptions = {}): IgnoreMatcher {
  const ig = ignore();
  ig.add(DEFAULT_IGNORE_PATTERNS);
  ig.add(validPatterns(options.additionalRules ?? []));

  const rules: GitignoreRule[] = [];
  for (const path of options.gitignorePaths ?? []) {
    const patterns = loadGitignorePatterns(path);
    if (patterns.length === 0) continue;
    const dir = scopeDirFor(path, options.repoRoot);
    rules.push({ dir, patterns });
  }
  // Deepest-last so the closest `.gitignore` wins regardless of input order.
  for (const rule of rules.sort(sortByDepth)) {
    ig.add(scopePatternsForDir(rule.dir, rule.patterns));
  }

  ig.add(validPatterns(options.extraPatterns ?? []));

  return {
    isIgnored(relPath: string, isDir: boolean): boolean {
      const norm = normalizeRelPath(relPath);
      if (norm === "") return false;
      // Directory-only patterns (`node_modules/`) need a trailing slash on the
      // probed path; files are probed as-is.
      const probe = isDir ? `${norm}/` : norm;
      return ig.ignores(probe);
    },
  };
}

/** Derives a `.gitignore`'s repo-relative scope directory from its path. */
function scopeDirFor(gitignorePath: string, repoRoot?: string): string {
  const dir = dirname(gitignorePath);
  if (!repoRoot) return dir === "." || dir === "" ? "" : dir;
  const rel = relative(repoRoot, dir).replace(/\\/g, "/");
  return rel === "" || rel === "." || rel.startsWith("..") ? "" : rel;
}

/**
 * Pure variant of {@link createIgnoreMatcher} for callers that have already
 * parsed `.gitignore` files into scoped rules (e.g. indexers that read them
 * during a single traversal).
 */
export function createGitignoreRuleMatcher(
  rules: readonly GitignoreRule[],
  extraPatterns: readonly string[] = [],
): IgnoreMatcher {
  const ig = ignore();
  ig.add(DEFAULT_IGNORE_PATTERNS);
  for (const rule of [...rules].sort(sortByDepth)) {
    ig.add(scopePatternsForDir(rule.dir, rule.patterns));
  }
  ig.add(validPatterns(extraPatterns));
  return {
    isIgnored(relPath: string, isDir: boolean): boolean {
      const norm = normalizeRelPath(relPath);
      if (norm === "") return false;
      return ig.ignores(isDir ? `${norm}/` : norm);
    },
  };
}

/** A matcher that ignores nothing — the default when no rules are configured. */
export function neverIgnoreMatcher(): IgnoreMatcher {
  return {
    isIgnored(): boolean {
      return false;
    },
  };
}
