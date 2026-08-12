/**
 * Unified code search service (plan §14, §19.4, §50).
 *
 * The function the future `search_code` MCP tool calls. It:
 *
 *   1. **Sandboxes the optional subpath** through `resolveRepositoryPath`
 *      BEFORE any search runs — an escaping path rejects with
 *      `PATH_OUTSIDE_REPOSITORY`, never reaching ripgrep or the index.
 *   2. **Prefers ripgrep** (authoritative for exact source matches, §14.2).
 *      When ripgrep is unavailable the request falls back to the FTS index and
 *      the response is marked `engine: "fts"` so clients know results are
 *      discovery-grade.
 *   3. **Enforces the §50 budgets** (default 50, hard 200) on every path.
 *
 * Search semantics: default literal (non-regex), default case-insensitive,
 * optional file glob and language filters — all delegated to `buildRgArgs`.
 *
 * The response shape is `{ engine, query, results, totalResults, truncated,
 * limits }` per §19.4/§50.
 */
import { relative } from "node:path";
import { HARD_MAX_SEARCH_RESULTS, MAX_SEARCH_RESULTS } from "@repobridge/shared";
import type { Repository } from "@repobridge/shared";
import type { IndexDb } from "../indexer/db.js";
import type { Logger } from "../logging/index.js";
import { PathOutsideRepositoryError, resolveRepositoryPath } from "../security/path-sandbox.js";
import { searchIndexed, type FtsHit } from "./fts.js";
import { findRipgrepBinary, type RipgrepDiscovery } from "./rg-binary.js";
import { searchWithRipgrep } from "./rg.js";

/** §19.4 input shape (snake_case, exactly the shared MCP schema fields). */
export interface SearchCodeInput {
  repo_id: string;
  query: string;
  path?: string;
  regex?: boolean;
  case_sensitive?: boolean;
  glob?: string;
  language?: string;
  max_results?: number;
}

/** A single search hit. `line`/`column` are set by ripgrep, optional for FTS. */
export interface SearchResult {
  /** Repo-relative path, forward slashes. */
  path: string;
  line?: number;
  column?: number;
  /** Matched line text (rg) or snippet/symbol (FTS). */
  preview: string;
  /** Adjacent context lines (rg only, when requested). */
  context?: string[];
}

export interface SearchResponse {
  engine: "rg" | "fts";
  query: string;
  results: SearchResult[];
  totalResults: number;
  truncated: boolean;
  limits: { maxResults: number; hardMaxResults: number };
  warnings?: string[];
}

export interface SearchCodeDeps {
  /** The registered repository (root paths are already canonicalised). */
  repository: Pick<Repository, "id" | "canonicalRootPath">;
  /** Per-repository index; `null` when the repository is not indexed. */
  db: IndexDb | null;
  /** Config override path to ripgrep (discovery source 1). */
  rgPath?: string;
  /** Data directory; ripgrep may be bundled at `<dataDir>/bin`. */
  dataDir?: string;
  log: Logger;
  /**
   * Configured §50 search budgets (Task 19 settings). Omitted → shared
   * constants (default 50, hard 200), identical to the pre-settings behaviour.
   */
  limits?: SearchLimitsConfig;
  /** Injectable discovery for tests (defaults to `findRipgrepBinary`). */
  findRg?: (log: Logger) => Promise<RipgrepDiscovery>;
}

/** Configured search budgets (plan §49/§50). */
export interface SearchLimitsConfig {
  /** The daemon's default budget when the client omits `max_results`. */
  maxSearchResults: number;
  /** Absolute cap no request may exceed. */
  hardMaxSearchResults: number;
}

/**
 * Clamps the requested budget to `[1, hardMax]` (§50 default 50 / hard 200).
 * Malformed or non-finite input (`NaN`, a string from a lax MCP client, …)
 * degrades to the soft default instead of producing a `NaN` that would reach
 * ripgrep's `--max-count`. The soft default and hard cap are configurable;
 * when omitted they are the shared §50 constants.
 */
export function clampSearchLimit(
  maxResults: number | undefined,
  softDefault = MAX_SEARCH_RESULTS,
  hardMax = HARD_MAX_SEARCH_RESULTS,
): number {
  const requested =
    maxResults === undefined || !Number.isFinite(maxResults) ? softDefault : Math.floor(maxResults);
  return Math.min(Math.max(1, requested), hardMax);
}

/**
 * Runs a code search, preferring ripgrep with an FTS fallback. Throws
 * {@link PathOutsideRepositoryError} for an escaping `path` and the rg
 * `SearchFailedError` when ripgrep itself fails.
 */
export async function searchCode(deps: SearchCodeDeps, input: SearchCodeInput): Promise<SearchResponse> {
  const { repository, log } = deps;
  const query = input.query;
  const hardMaxResults = deps.limits?.hardMaxSearchResults ?? HARD_MAX_SEARCH_RESULTS;
  const maxResults = clampSearchLimit(
    input.max_results,
    deps.limits?.maxSearchResults,
    hardMaxResults,
  );
  const limits = { maxResults, hardMaxResults };

  // Sandbox the optional scope BEFORE any search — a resolved scope outside
  // the repository is a denial, never a query.
  const scopePath =
    input.path === undefined || input.path === ""
      ? repository.canonicalRootPath
      : resolveRepositoryPath(repository.canonicalRootPath, input.path);

  const discovery = deps.findRg
    ? await deps.findRg(log)
    : await findRipgrepBinary(log, { rgPath: deps.rgPath, dataDir: deps.dataDir });

  if (discovery.path !== null) {
    const outcome = await searchWithRipgrep({
      binary: discovery.path,
      repoRoot: repository.canonicalRootPath,
      scopePath,
      query,
      options: {
        regex: input.regex,
        caseSensitive: input.case_sensitive,
        glob: input.glob,
        language: input.language,
        maxResults,
      },
      log,
    });

    if (outcome.engine === "rg") {
      return {
        engine: "rg",
        query,
        results: outcome.results,
        totalResults: outcome.results.length,
        truncated: outcome.truncated,
        limits,
        warnings: outcome.warnings.length > 0 ? outcome.warnings : undefined,
      };
    }

    // rg was discovered but could not run — degrade to the index.
    log.warn("ripgrep search degraded to FTS", {
      repositoryId: repository.id,
      reason: outcome.reason,
    });
  }

  return ftsResponse(deps, input, query, maxResults, limits, scopePath);
}

/**
 * Builds the discovery-grade FTS response (also the no-ripgrep fallback). The
 * sandbox-resolved `scopePath` is honoured exactly like ripgrep's: results
 * whose repo-relative path is under it are returned, so a `path`-scoped query
 * never silently widens to the whole repository.
 */
function ftsResponse(
  deps: SearchCodeDeps,
  input: SearchCodeInput,
  query: string,
  maxResults: number,
  limits: SearchResponse["limits"],
  scopePath: string,
): SearchResponse {
  const warnings: string[] = [];
  let results: FtsHit[] = [];
  let truncated = false;

  if (deps.db !== null) {
    // FTS hits carry repo-relative paths; derive the repo-relative scope prefix
    // from the resolved absolute scope. The root itself needs no filtering.
    const rel = relative(deps.repository.canonicalRootPath, scopePath).replace(/\\/g, "/");
    const dir = rel === "." ? "" : rel;
    const outcome = searchIndexed({ db: deps.db, query, limit: maxResults, scope: "all", dir });
    results = outcome.results;
    truncated = outcome.truncated;
  } else {
    warnings.push("repository is not indexed; FTS fallback returned no results");
  }

  return {
    engine: "fts",
    query,
    results: results.map((r) => ({ path: r.path, line: r.line, preview: r.preview })),
    totalResults: results.length,
    truncated,
    limits,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

export { PathOutsideRepositoryError };
