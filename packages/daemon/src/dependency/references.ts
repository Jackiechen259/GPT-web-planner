/**
 * Symbol-reference lookup (plan §23) + a lightweight reference indexer.
 *
 * `findReferences` follows plan §23 exactly: use indexed references where
 * available, fall back to exact textual search, and clearly label approximate
 * results. Each hit carries an `approximate` flag:
 *
 *   - `approximate: false` — the hit came from the `symbol_references` index
 *     (populated during a full scan by `populateSymbolReferences`).
 *   - `approximate: true` — the hit came from the exact-textual fallback
 *     (FTS, or an injected ripgrep-backed search); the reference was not
 *     resolved against the symbol index.
 *
 * Honesty note: the indexer itself is a *name-match* scan (option (a) in the
 * task brief) — a token that matches a declared symbol name in another file is
 * recorded as a reference. Shadowed locals and coincidental name matches can
 * produce false positives, so `approximate: false` means "resolved through the
 * reference index", not "semantically resolved".
 */
import { HARD_MAX_SEARCH_RESULTS, MAX_SEARCH_RESULTS } from "@repobridge/shared";
import type { FileRow, IndexDb } from "../indexer/db.js";
import { normalizeRelPath } from "../security/ignore.js";
import { SYMBOL_MAX_BYTES } from "../symbols/index.js";
import { isSupportedLanguage } from "../symbols/registry.js";

export interface ReferenceHit {
  /** Repo-relative path of the referencing file. */
  path: string;
  /** 1-based line, when known (absent for the FTS fallback). */
  line?: number;
  /** 1-based column — not computed by the approximate indexer; reserved. */
  column?: number;
  /** The matched source line (or FTS snippet for the fallback). */
  preview: string;
  /** `false` = index-backed reference; `true` = textual fallback. */
  approximate: boolean;
}

export interface ReferenceResult {
  results: ReferenceHit[];
  /** Number of results returned (≤ maxResults). */
  total: number;
  truncated: boolean;
}

/** One raw hit from the fallback search; callers may supply ripgrep here. */
export interface ReferenceTextHit {
  path: string;
  line?: number;
  preview: string;
}

export interface FindReferencesOptions {
  db: IndexDb;
  /** Symbol name (or query) to look up. */
  symbolQuery: string;
  /** Repo-relative path prefix filter (a file or directory). */
  path?: string;
  /** Result budget, clamped to the §50 hard cap (default 50 / hard 200). */
  maxResults?: number;
  /**
   * When true (default), the indexed lookup requires an exact symbol-name
   * match; when false, a `%substring%` symbol-name match is used. Either way a
   * zero-result indexed lookup falls through to the textual fallback.
   */
  exactFirst?: boolean;
  /**
   * Injectable exact-textual search for the §23 fallback (defaults to FTS over
   * the index). Lets a future MCP layer pass ripgrep (plan §14.1) for exact
   * source matches while keeping this module filesystem-free.
   */
  textSearch?: (query: string, limit: number) => ReferenceTextHit[];
}

/** Clamps a requested result budget to `[1, hard]` (§50). */
export function clampReferenceLimit(maxResults: number | undefined): number {
  const requested =
    maxResults === undefined || !Number.isFinite(maxResults) ? MAX_SEARCH_RESULTS : Math.floor(maxResults);
  return Math.min(Math.max(1, requested), HARD_MAX_SEARCH_RESULTS);
}

/** True when `path` is `prefix` or lives under the `prefix` directory. */
function withinPath(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/** Maps an indexed `symbol_references` hit to a reference result with a preview. */
function indexedToHit(db: IndexDb, hit: { path: string; line?: number }): ReferenceHit {
  return {
    path: hit.path,
    line: hit.line,
    preview: hit.line === undefined ? "" : (db.getSourceLine(hit.path, hit.line) ?? ""),
    approximate: false,
  };
}

/**
 * Finds references to `symbolQuery`: index-backed hits when the scan recorded
 * any, otherwise the exact-textual fallback labeled `approximate: true`. Both
 * paths honor the optional `path` prefix filter and the §50 result budget.
 */
export function findReferences(options: FindReferencesOptions): ReferenceResult {
  const query = options.symbolQuery.trim();
  if (query === "") return { results: [], total: 0, truncated: false };

  const maxResults = clampReferenceLimit(options.maxResults);
  const pathPrefix =
    options.path === undefined || options.path.trim() === ""
      ? undefined
      : normalizeRelPath(options.path);
  const exactFirst = options.exactFirst !== false;

  // 1. Indexed references where available (plan §23).
  const indexed = options.db.searchSymbolReferences(query, !exactFirst, pathPrefix, maxResults + 1);
  if (indexed.length > 0) {
    const truncated = indexed.length > maxResults;
    const results = indexed.slice(0, maxResults).map((hit) => indexedToHit(options.db, hit));
    return { results, total: results.length, truncated };
  }

  // 2. Fall back to exact textual search; label approximate (plan §23).
  const search = options.textSearch ?? ((q: string, limit: number): ReferenceTextHit[] =>
    options.db.searchFts(q, limit).map((r) => ({ path: r.path, preview: r.snippet })));
  const hits = search(query, maxResults + 1).filter((h) => pathPrefix === undefined || withinPath(h.path, pathPrefix));
  const truncated = hits.length > maxResults;
  const results = hits.slice(0, maxResults).map((h) => ({
    path: h.path,
    line: h.line,
    preview: h.preview,
    approximate: true,
  }));
  return { results, total: results.length, truncated };
}

/** One `symbol_references` row to insert. */
export interface SymbolReferenceInput {
  symbolId: number;
  fileId: string;
  line: number;
}

export interface ReferencePassSummary {
  /** Reference rows stored. */
  references: number;
  /** Files scanned for references. */
  filesScanned: number;
  /** Unsupported / oversized / binary files skipped. */
  filesSkipped: number;
}

/** Files read per page during the reference pass. */
const REF_PAGE = 500;
/** References stored per transaction (bounded commits). */
const REF_STORE_BATCH = 500;

/** Identifier tokens in a line (the pragmatic name-match tokenizer). */
function lineTokens(line: string): string[] {
  return line.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
}

/**
 * Scans one file's source for uses of symbols declared in *other* files.
 * `byName` maps symbol name → declaring symbols; a token that matches a name
 * declared elsewhere becomes a reference at its line. Same-symbol-same-line
 * uses collapse to one row; self-references (the declaring file) are skipped.
 * Returns the number of new rows appended to `out`.
 */
function scanFileReferences(
  file: FileRow,
  source: string,
  byName: ReadonlyMap<string, { id: number; fileId: string }[]>,
  out: SymbolReferenceInput[],
): number {
  let added = 0;
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const tokens = lineTokens(lines[i] ?? "");
    if (tokens.length === 0) continue;
    const onLine = new Set<number>();
    for (const token of tokens) {
      const declarations = byName.get(token);
      if (declarations === undefined) continue;
      for (const declaration of declarations) {
        if (declaration.fileId === file.id) continue; // not "another file"
        if (onLine.has(declaration.id)) continue; // same symbol twice on a line
        onLine.add(declaration.id);
        out.push({ symbolId: declaration.id, fileId: file.id, line: i + 1 });
        added += 1;
      }
    }
  }
  return added;
}

/**
 * Lightweight reference indexer (plan §23 option a). Pages over every indexed
 * file, fast-skips non-source/oversized/binary files, and name-matches its
 * identifiers against all indexed symbol names declared in other files,
 * storing one `symbol_references` row per (symbol, file, line). Runs once per
 * full scan (after the symbol pass, so every symbol is stored first).
 */
export function populateSymbolReferences(options: {
  db: IndexDb;
  /** Number of indexed files, used to scale progress (0 disables). */
  total?: number;
  /** Receives 0..1 over the pass. */
  onProgress?: (fraction: number) => void;
}): ReferencePassSummary {
  const { db } = options;
  const total = options.total ?? 0;
  const onProgress = options.onProgress ?? (() => {});
  const summary: ReferencePassSummary = { references: 0, filesScanned: 0, filesSkipped: 0 };

  // name → declaring symbols, loaded once (the reference indexer's name map).
  const byName = new Map<string, { id: number; fileId: string }[]>();
  for (const symbol of db.getAllSymbols()) {
    const list = byName.get(symbol.name);
    if (list === undefined) byName.set(symbol.name, [{ id: symbol.id, fileId: symbol.fileId }]);
    else list.push({ id: symbol.id, fileId: symbol.fileId });
  }

  let offset = 0;
  let seen = 0;
  for (;;) {
    const files = db.getFiles(REF_PAGE, offset);
    if (files.length === 0) break;
    const batch: SymbolReferenceInput[] = [];
    let batchCount = 0;
    for (const file of files) {
      seen += 1;
      if (total > 0) onProgress(Math.min(1, seen / total));
      // Fast-skip: same gates as the symbol pass (source languages only).
      if (!isSupportedLanguage(file.language) || file.size > SYMBOL_MAX_BYTES) {
        summary.filesSkipped += 1;
        continue;
      }
      const chunks = db.getFileChunks(file.path);
      if (chunks.length === 0) {
        summary.filesSkipped += 1;
        continue;
      }
      const source = chunks.map((c) => c.content).join("\n");
      batchCount += scanFileReferences(file, source, byName, batch);
      summary.filesScanned += 1;
      if (batch.length >= REF_STORE_BATCH) {
        db.insertSymbolReferences(batch);
        batch.length = 0;
      }
    }
    if (batch.length > 0) db.insertSymbolReferences(batch);
    summary.references += batchCount;
    offset += files.length;
  }
  return summary;
}
