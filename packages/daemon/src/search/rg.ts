/**
 * ripgrep-backed exact/regex search (plan §14.1, §32, §50).
 *
 * The command is built from a FIXED template — never a shell string. User text
 * (the query and the sandbox-resolved scope path) appears ONLY as positional
 * arguments after a literal `--` separator, so a query like `--help` or
 * `; rm -rf` is a *pattern*, never a flag or a command. `buildRgArgs` is a
 * pure function and is the unit-testable contract for the arg template.
 *
 * Two deliberate additions to the plan's §14.1 template flags
 * (`--line-number --column --no-heading --color=never`):
 *
 *   - `--json`: ripgrep emits one JSON object per line. Text output is
 *     ambiguous to parse on Windows — absolute paths carry a drive colon
 *     (`C:/…\file`) and context lines use a `path-line:content` separator that
 *     collides with colons and digits in real content. JSON gives structured
 *     `path`/`line_number`/`submatches`/`context` fields, so matches and
 *     surrounding context are parsed unambiguously.
 *   - `--` before the positional pattern: without it ripgrep would treat a
 *     dash-prefixed query (`--help`) as a flag and never search for it.
 *
 * Results are hard-capped (§50: default 50, hard 200). The template passes
 * `--max-count (cap + 1)` — one above the cap, not the cap — so a single file
 * with more than `cap` matches still emits a `cap+1`-th line and truncation
 * is detected. The streaming reader stops at the cap, kills ripgrep early, and
 * reports `truncated`. A process that ends naturally with `<= cap` lines is
 * never reported truncated.
 *
 * Exit codes: 0 (matches) and 1 (no matches) are normal; anything else is a
 * structured {@link SearchFailedError}. If the binary cannot be started the
 * function returns `{ engine: "fallback" }` and the caller falls back to FTS.
 *
 * Spawning uses `node:child_process` `spawn` with argument arrays (plan §32).
 */
import { spawn } from "node:child_process";
import { isAbsolute, relative } from "node:path";
import { HARD_MAX_SEARCH_RESULTS, MAX_SEARCH_RESULTS } from "@repobridge/shared";
import type { Logger } from "../logging/index.js";
import { normalizeRelPath } from "../security/ignore.js";
import { LANGUAGES } from "../security/classify.js";

/** §58-style error code for a failed ripgrep run. */
export const SEARCH_FAILED = "SEARCH_FAILED" as const;

/** Thrown when ripgrep itself fails (non 0/1 exit, timeout, ...). */
export class SearchFailedError extends Error {
  readonly code = SEARCH_FAILED;
  constructor(
    message: string,
    /** ripgrep's captured stderr, when available. */
    readonly stderr = "",
  ) {
    super(message);
    this.name = "SearchFailedError";
  }
}

export interface RgSearchOptions {
  /** Treat the query as a regex (default: literal). */
  regex?: boolean;
  /** Case-sensitive matching (default: case-insensitive). */
  caseSensitive?: boolean;
  /** A ripgrep file glob, e.g. `"*.ts"` (verbatim, one `--glob`). */
  glob?: string;
  /** Filter by canonical language name (mapped to `--type` or glob fallback). */
  language?: string;
  /** Soft result budget; clamped to the §50 hard cap. */
  maxResults?: number;
  /** Number of surrounding context lines per match (`-C N`). */
  contextLines?: number;
}

/** One match hit. `path` is repo-relative with forward slashes. */
export interface SearchResult {
  path: string;
  line: number;
  column: number;
  /** The full matched line, trailing newline stripped. */
  preview: string;
  /** Adjacent context lines (when `contextLines` was requested). */
  context?: string[];
}

/** Successful rg search outcome. */
export interface RgOkResult {
  engine: "rg";
  results: SearchResult[];
  truncated: boolean;
  /** Non-fatal notes, e.g. an unsupported language filter that was ignored. */
  warnings: string[];
}

/** rg could not run (binary missing/unspawnable) — caller falls back to FTS. */
export interface RgFallbackResult {
  engine: "fallback";
  reason: string;
}

export type RgResult = RgOkResult | RgFallbackResult;

/** Default/hard result budgets (§50), injectable for tests. */
export interface RgLimits {
  defaultMaxResults?: number;
  hardMaxResults?: number;
}

/**
 * Clamps a requested result budget to `[1, hard]` (§50: default 50, hard 200).
 * Pure, so tests can assert the cap without spawning ripgrep. Malformed or
 * non-finite input (`NaN`, a string from a lax MCP client, …) degrades to the
 * default instead of producing a `NaN` that would reach `--max-count` and make
 * ripgrep exit 2.
 */
export function clampMaxResults(maxResults: number | undefined, limits: RgLimits = {}): number {
  const soft = limits.defaultMaxResults ?? MAX_SEARCH_RESULTS;
  const hard = limits.hardMaxResults ?? HARD_MAX_SEARCH_RESULTS;
  const requested =
    maxResults === undefined || !Number.isFinite(maxResults) ? soft : Math.floor(maxResults);
  return Math.min(Math.max(1, requested), hard);
}

/**
 * Canonical language (from the classifier's `LANGUAGES`) → ripgrep `--type`
 * name. Languages ripgrep lacks fall back to glob filters.
 */
const RG_TYPE: Readonly<Record<string, string>> = {
  typescript: "ts",
  javascript: "js",
  tsx: "ts",
  jsx: "js",
  python: "py",
  rust: "rust",
  go: "go",
  java: "java",
  c: "c",
  cpp: "cpp",
  csharp: "csharp",
  json: "json",
  yaml: "yaml",
  toml: "toml",
  markdown: "markdown",
  html: "html",
  vue: "vue",
  svelte: "svelte",
  css: "css",
  less: "less",
  sql: "sql",
  shell: "sh",
  kotlin: "kotlin",
  swift: "swift",
  ruby: "ruby",
  php: "php",
  elixir: "elixir",
  erlang: "erlang",
  haskell: "haskell",
  scala: "scala",
  dart: "dart",
  lua: "lua",
  perl: "perl",
  graphql: "graphql",
  protobuf: "protobuf",
  xml: "xml",
  ini: "config",
  text: "txt",
  svg: "svg",
  dockerfile: "docker",
  make: "make",
};

/** Extensions (from `LANGUAGES`) that map to a canonical language. */
function extensionsForLanguage(language: string): string[] {
  const exts: string[] = [];
  for (const [ext, lang] of Object.entries(LANGUAGES)) {
    if (lang === language && !exts.includes(ext)) exts.push(ext);
  }
  return exts.sort();
}

export interface LanguageFilterResult {
  /** Extra argv entries (`--type ts` or `--glob *.ext`); empty when unsupported. */
  args: string[];
  supported: boolean;
}

/**
 * Maps a canonical language name to ripgrep args: a `--type` when ripgrep has
 * one, otherwise a glob-per-extension fallback from the classifier's
 * `LANGUAGES` table. Unsupported languages yield no args (caller warns).
 */
export function resolveLanguageFilter(language: string): LanguageFilterResult {
  const rgType = RG_TYPE[language];
  if (rgType !== undefined) return { args: ["--type", rgType], supported: true };
  const exts = extensionsForLanguage(language);
  if (exts.length > 0) {
    return { args: exts.flatMap((e) => ["--glob", `*.${e}`]), supported: true };
  }
  return { args: [], supported: false };
}

/**
 * Builds the ripgrep argv from a FIXED template. Pure — never spawns. The
 * query and `scopePath` are always the final two positional arguments after
 * `--`, so no user-controlled text can become a flag or a command.
 */
export function buildRgArgs(
  binary: string,
  scopePath: string,
  query: string,
  options: RgSearchOptions = {},
  limits: RgLimits = {},
): string[] {
  const maxResults = clampMaxResults(options.maxResults, limits);
  const languageArgs =
    options.language === undefined || options.language === ""
      ? []
      : resolveLanguageFilter(options.language).args;
  const contextArgs =
    options.contextLines !== undefined && options.contextLines > 0
      ? ["--context", String(options.contextLines)]
      : [];
  const globArgs = options.glob !== undefined && options.glob.trim() !== "" ? ["--glob", options.glob] : [];

  return [
    binary,
    "--line-number",
    "--column",
    "--no-heading",
    "--color=never",
    "--json",
    options.caseSensitive ? "--case-sensitive" : "--ignore-case",
    ...(options.regex ? [] : ["--fixed-strings"]),
    ...languageArgs,
    ...globArgs,
    "--max-count",
    // One above the cap so a single file with more matches still signals truncation.
    String(maxResults + 1),
    ...contextArgs,
    "--",
    query,
    scopePath,
  ];
}

/** One JSON event line from ripgrep's `--json` output. */
interface RgJsonEvent {
  type: string;
  data?: {
    path?: { text?: string };
    lines?: { text?: string };
    line_number?: number;
    submatches?: { start: number }[];
    /** Present on binary matches; those are skipped. */
    binary_offset?: number | null;
  };
}

/** Parses one `--json` line; null when the line is not a usable JSON event. */
export function parseRgEvent(line: string): RgJsonEvent | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null) return null;
    if (typeof (parsed as { type?: unknown }).type !== "string") return null;
    return parsed as RgJsonEvent;
  } catch {
    return null;
  }
}

export interface RgInterpretInput {
  exitCode: number | null;
  killedByUs: boolean;
  sawMore: boolean;
  stderr: string;
  results: SearchResult[];
}

/**
 * Classifies a finished rg run into a result set. Pure — the exit-code
 * contract (0 = matches, 1 = no matches, otherwise failure) is asserted here.
 * A run we deliberately killed at the cap is always `truncated`.
 */
export function interpretRgOutcome(input: RgInterpretInput): {
  results: SearchResult[];
  truncated: boolean;
} {
  if (input.killedByUs) return { results: input.results, truncated: true };
  if (input.exitCode === 0) return { results: input.results, truncated: input.sawMore };
  if (input.exitCode === 1) {
    // ripgrep convention: exit 1 = no match found (normal, not an error).
    return { results: input.results, truncated: false };
  }
  throw new SearchFailedError(
    `ripgrep exited with code ${input.exitCode ?? "unknown"}`,
    input.stderr,
  );
}

/** Guard: every result path must stay under the repository root. */
function toRepoRelative(repoRoot: string, absolute: string): string | null {
  const rel = normalizeRelPath(
    relative(repoRoot.replace(/\\/g, "/"), absolute.replace(/\\/g, "/")),
  );
  if (rel === "" || rel === ".") return ".";
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel;
}

/** How long a search may run before it is aborted as a failure. */
export const SEARCH_TIMEOUT_MS = 30_000;

export interface SearchWithRipgrepInput {
  /** Resolved binary (absolute path, or `"rg"` for the PATH source). */
  binary: string | null;
  /** Canonical repository root, for making result paths repo-relative. */
  repoRoot: string;
  /** Sandbox-resolved absolute scope (repo root or an in-repo subpath). */
  scopePath: string;
  query: string;
  options?: RgSearchOptions;
  log: Logger;
}

/**
 * Runs ripgrep with argument arrays, streams `--json` output, caps results at
 * the §50 budget and returns repo-relative hits. Never throws for "no
 * matches"; throws {@link SearchFailedError} when ripgrep itself fails.
 */
export async function searchWithRipgrep(
  input: SearchWithRipgrepInput,
): Promise<RgResult> {
  const { binary, repoRoot, query, log } = input;
  const options = input.options ?? {};
  if (!binary) return { engine: "fallback", reason: "ripgrep binary is not available" };

  const maxResults = clampMaxResults(options.maxResults);
  const warnings: string[] = [];
  if (options.language !== undefined && options.language !== "") {
    const filter = resolveLanguageFilter(options.language);
    if (!filter.supported) {
      warnings.push(
        `language "${options.language}" is not supported by ripgrep; language filter ignored`,
      );
    }
  }

  const argv = buildRgArgs(binary, input.scopePath, query, options);
  log.debug("spawning ripgrep", { argv });

  const child = spawn(argv[0] as string, argv.slice(1), { windowsHide: true });

  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  // A stderr stream error must never surface as an uncaught exception in the
  // long-lived daemon; it is non-fatal (exit handling below decides outcomes).
  child.stderr.on("error", () => {});

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const exited = new Promise<{ code: number | null; spawnError: Error | null }>((resolve) => {
    child.on("error", (err) => {
      resolve({ code: null, spawnError: err });
    });
    child.on("close", (code) => resolve({ code, spawnError: null }));
  });
  const abort = new Promise<null>((resolve) => {
    timeoutHandle = setTimeout(() => {
      child.kill();
      // Destroying stdout unblocks the streaming loop below; without this a
      // hung ripgrep would keep the loop awaiting and the timeout would never
      // be reached.
      child.stdout.destroy();
      resolve(null);
    }, SEARCH_TIMEOUT_MS);
  });

  const results: SearchResult[] = [];
  let sawMore = false;
  let killedByUs = false;
  let last: SearchResult | null = null;
  let pendingContext: string[] = [];

  /** Assigns trailing context lines to the most recent match. */
  const flushContext = (): void => {
    if (pendingContext.length === 0) return;
    if (last !== null) {
      last.context = [...(last.context ?? []), ...pendingContext];
    }
    pendingContext = [];
  };

  const stop = (): void => {
    killedByUs = true;
    child.kill();
    child.stdout.destroy();
  };

  const onMatch = (data: RgJsonEvent["data"]): void => {
    const pending = pendingContext;
    pendingContext = [];
    if (results.length >= maxResults) {
      sawMore = true;
      stop();
      return;
    }
    const absPath = data?.path?.text ?? "";
    const rel = toRepoRelative(repoRoot, absPath);
    if (rel === null) {
      // Defense-in-depth: a result that resolves outside the root is dropped.
      log.warn("dropping ripgrep result outside the repository root", { path: absPath });
      return;
    }
    const hit: SearchResult = {
      path: rel,
      line: data?.line_number ?? 0,
      column: (data?.submatches?.[0]?.start ?? 0) + 1,
      preview: (data?.lines?.text ?? "").replace(/\r?\n$/, ""),
    };
    if (last === null) {
      if (pending.length > 0) hit.context = pending;
    } else if (pending.length > 0) {
      last.context = [...(last.context ?? []), ...pending];
    }
    results.push(hit);
    last = hit;
  };

  const onContext = (data: RgJsonEvent["data"]): void => {
    pendingContext.push((data?.lines?.text ?? "").replace(/\r?\n$/, ""));
  };

  const handleLine = (line: string): boolean => {
    const event = parseRgEvent(line);
    if (event === null) return false;
    if (event.type === "match") {
      if (event.data?.binary_offset !== undefined && event.data.binary_offset !== null) return false;
      onMatch(event.data);
      return sawMore;
    }
    if (event.type === "context") {
      onContext(event.data);
      return false;
    }
    if (event.type === "begin" || event.type === "end") {
      flushContext();
      return false;
    }
    return false;
  };

  let buffer = "";
  let shouldStop = false;
  try {
    for await (const chunk of child.stdout) {
      if (shouldStop) break;
      buffer += chunk.toString();
      let newline: number;
      while (!shouldStop && (newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim() === "") continue;
        shouldStop = handleLine(line);
      }
    }
  } catch (err) {
    // stdout closed before a clean end: a failed spawn, our cap-kill or the
    // timeout all destroy the stream mid-iteration. The exit handling below
    // decides whether that is an error or a normal stop.
    log.debug("ripgrep stdout closed early", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const outcome = await Promise.race<
    { code: number | null; spawnError: Error | null } | null
  >([exited, abort]).catch(() => null);
  clearTimeout(timeoutHandle);

  if (outcome !== null && outcome.spawnError !== null) {
    const spawnError = outcome.spawnError;
    log.debug("ripgrep could not be started; falling back to FTS", {
      error: spawnError.message,
    });
    return { engine: "fallback", reason: `ripgrep could not be started: ${spawnError.message}` };
  }

  const exitCode = outcome === null ? null : outcome.code;
  const interpret = interpretRgOutcome({ exitCode, killedByUs, sawMore, stderr, results });
  log.debug("ripgrep search complete", { engine: "rg", hits: interpret.results.length, truncated: interpret.truncated });
  return { engine: "rg", ...interpret, warnings };
}
