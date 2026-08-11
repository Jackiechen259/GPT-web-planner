/**
 * Dependency analysis — indexer integration (plan §16, §23, §24).
 *
 * The public surface of the dependency module: the graph builder, bounded
 * traversal, reference lookup, plus the watcher-facing
 * `extractAndStoreDependencies` and the status-facing `getDependencyStats`.
 *
 * The scanner's "Building dependencies" phase drives `buildDependencyGraph`
 * and `populateSymbolReferences` (see `indexer/scanner.ts`); the watcher keeps
 * a changed file's edges fresh via `updateFileDependencies` (built from the
 * imports it already stored).
 */
import { pathId, type IndexDb, type FileRecord } from "../indexer/db.js";
import { resolveLocalImport } from "../symbols/imports.js";
import type { IndexedImport } from "../symbols/types.js";

export * from "./graph.js";
export * from "./traverse.js";
export * from "./references.js";

export interface ExtractAndStoreDependenciesArgs {
  db: IndexDb;
  /** The file row (already upserted) whose edges are being rebuilt. */
  fileRecord: FileRecord;
  /** The freshly extracted import statements (not yet necessarily stored). */
  imports: readonly IndexedImport[];
}

export interface ExtractAndStoreDependenciesResult {
  /** `false` when the file is not in the index — nothing was stored. */
  ok: boolean;
  /** Dependency edges written. */
  edges: number;
}

/**
 * Updates one file's outgoing dependency edges from freshly extracted imports
 * (delete-then-insert, idempotent). Best-effort LOCAL resolution only —
 * external and unresolved targets produce no edge and are left to the
 * `imports` table (plan §16).
 *
 * This is the API for callers that hold freshly extracted RAW imports and want
 * resolution done here (each target is re-resolved via `resolveLocalImport`).
 * The watcher deliberately does NOT use it: `extractAndStoreSymbols` has
 * already resolved the imports and stored them with `resolved_file_id`, so the
 * watcher rebuilds a changed file's edges from those stored rows via
 * `updateFileDependencies` (graph.ts) — avoiding a second, redundant
 * resolution pass over the same targets.
 */
export function extractAndStoreDependencies(args: ExtractAndStoreDependenciesArgs): ExtractAndStoreDependenciesResult {
  const { db, fileRecord, imports } = args;
  const file = db.getFileByPath(fileRecord.path);
  if (file === null) return { ok: false, edges: 0 };

  const exists = (rel: string): boolean => db.getFileByPath(rel) !== null;
  const byTarget = new Map<string, string>(); // resolved path → kind
  for (const im of imports) {
    const resolved = resolveLocalImport({ target: im.target, kind: im.kind, fromRelPath: file.path, exists });
    if (resolved === undefined) continue;
    if (!byTarget.has(resolved)) byTarget.set(resolved, im.kind);
  }

  db.deleteOutgoingDependencies(file.id);
  if (byTarget.size > 0) {
    db.insertDependencies([...byTarget].map(([resolvedPath, kind]) => ({
      sourceFileId: file.id,
      targetFileId: pathId(resolvedPath),
      kind,
    })));
  }
  return { ok: true, edges: byTarget.size };
}

/**
 * Dependency graph counts for `get_index_status` (plan §16): edges are read
 * live from the table; the cycle count is computed once per full scan and
 * cached in metadata by the scanner's dependency phase.
 */
export function getDependencyStats(db: IndexDb): { edges: number; cycles: number } {
  const edges = db.getStats().dependencies;
  const cyclesMeta = db.getMetadata("cycle_count");
  const cycles = cyclesMeta === null ? 0 : Number(cyclesMeta);
  return { edges, cycles };
}
