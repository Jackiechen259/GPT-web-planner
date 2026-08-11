/**
 * Indexed discovery search (plan §14.2).
 *
 * Queries the per-repository SQLite index for discovery-grade results: symbol
 * names, file paths, imports/config keys and source chunks. It is the
 * **fallback engine** when ripgrep is unavailable — results are explicitly
 * marked `engine: "fts"` so clients know they are discovery-grade, not
 * exhaustive exact matches.
 *
 * Two sources are unioned (documented, pragmatic — each is bounded by
 * `limit + 1` to detect truncation):
 *
 *   1. **Content/path FTS** via the indexer's `files_fts` (external-content
 *      FTS5 over `file_chunks`, plus the indexed `path` column). Matches file
 *      contents and file paths; ranked by `bm25`.
 *   2. **Symbol prefix lookup** via `LIKE 'prefix%'` on the `symbols` table
 *      (case-sensitive, matching identifier case). Symbol hits are returned
 *      first because an exact name match is higher-signal for discovery than a
 *      content snippet.
 *
 * `scope` selects the sources: `"symbols"` (names only), `"paths"`
 * (content/path FTS only) or `"all"` (default — both, deduped by path).
 * `dir` narrows hits to a repo-relative directory (path-prefix filter).
 *
 * The function is synchronous (bun:sqlite calls are synchronous); the service
 * layer stays `async` for ripgrep.
 */
import type { IndexDb } from "../indexer/db.js";
import { MAX_SEARCH_RESULTS } from "@repobridge/shared";

export type FtsScope = "symbols" | "paths" | "all";

export interface SearchIndexedOptions {
  db: IndexDb;
  query: string;
  /** Soft budget; truncation is detected by probing one extra result. */
  limit?: number;
  scope?: FtsScope;
  /**
   * Repo-relative directory scope (forward slashes, e.g. `"src/lib"`). When
   * set, only hits whose path is this file or a descendant directory are
   * returned — mirroring ripgrep's `scopePath`. Omitted/empty means the whole
   * repository (no filtering).
   */
  dir?: string;
}

/** A discovery hit. `line` is present for symbol matches. */
export interface FtsHit {
  /** Repo-relative path, forward slashes. */
  path: string;
  /** 1-based start line, when known (symbol matches). */
  line?: number;
  /** The FTS snippet, or the symbol's signature/name. */
  preview: string;
}

export interface FtsSearchOutcome {
  results: FtsHit[];
  truncated: boolean;
}

/** Collects up to `want` deduped-by-path hits from the two sources. */
export function searchIndexed(options: SearchIndexedOptions): FtsSearchOutcome {
  const { db, query } = options;
  const limit = Math.max(1, Math.floor(options.limit ?? MAX_SEARCH_RESULTS));
  const scope = options.scope ?? "all";
  const dir = options.dir;
  const dirActive = dir !== undefined && dir !== "";
  const inScope = (path: string): boolean => !dirActive || path === dir || path.startsWith(`${dir}/`);

  // When a directory scope filters hits, probe extra candidates per source so
  // out-of-scope matches cannot starve the budget (truncation stays a probe).
  const want = dirActive ? (limit + 1) * 4 : limit + 1;

  const content =
    scope === "all" || scope === "paths" ? db.searchFts(query, want) : [];
  const symbols =
    scope === "all" || scope === "symbols" ? db.searchSymbols(query, want) : [];

  const results: FtsHit[] = [];
  const seen = new Set<string>();
  const add = (hit: FtsHit): void => {
    if (!inScope(hit.path)) return;
    if (seen.has(hit.path)) return;
    seen.add(hit.path);
    results.push(hit);
  };

  // Symbols first (precise), then ranked content matches.
  for (const s of symbols) {
    if (results.length > limit) break;
    add({ path: s.path, line: s.line, preview: s.signature ?? s.name });
  }
  for (const c of content) {
    if (results.length > limit) break;
    add({ path: c.path, preview: c.snippet });
  }

  const truncated = results.length > limit;
  return { results: results.slice(0, limit), truncated };
}
