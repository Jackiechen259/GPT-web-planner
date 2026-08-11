/**
 * Approximate local dependency graph (plan §16).
 *
 * Built exclusively from the `imports` table's RESOLVED rows: an import whose
 * `resolved_file_id` is set becomes a `dependencies` edge source→target. The
 * `imports` table stays the source of truth for external (package) and
 * unresolved references, so the graph can report them separately via
 * `getImportClassification` — the plan's distinction contract
 * (resolved / external / unresolved) is preserved and never overstated.
 *
 * The graph is approximate by design: resolution is best-effort local path
 * mapping (see `symbols/imports.ts`), and multi-line imports of the same module
 * dedupe through the `dependencies` UNIQUE(source_file_id, target_file_id)
 * constraint (INSERT OR IGNORE).
 */
import type { IndexDb, DependencyRecord } from "../indexer/db.js";
import type { ImportKind } from "../symbols/types.js";

/** Edge `kind` when an import row carries no import_kind. */
export const DEPENDENCY_KIND_DEFAULT = "import";
/** Files read per page during the full-graph build. */
export const GRAPH_PAGE = 500;
/** Files' edges stored per transaction (bounded commits). */
export const GRAPH_STORE_BATCH = 500;

/** Plan §16 classification of a single import. */
export type ImportClassification = "resolved" | "external" | "unresolved";

export interface ImportClassificationCounts {
  resolved: number;
  external: number;
  unresolved: number;
  /** Total import statements of the file. */
  total: number;
}

/**
 * True when an import target is *relative to the repo* for its kind. JS/TS use
 * `./`/`../`; Python relative imports start with `.`; Rust `crate::`/`super::`/
 * `self::` refer inside the crate. Go and Java targets are absolute package
 * paths, so nothing is relative for them. Unknown/absent kinds are treated as
 * external (never relative).
 */
export function isRelativeImportTarget(target: string, kind: ImportKind | undefined): boolean {
  switch (kind) {
    case "esm":
    case "commonjs":
      return target.startsWith("./") || target.startsWith("../");
    case "python":
      return target.startsWith(".");
    case "rust":
      return target.startsWith("crate::") || target.startsWith("super::") || target.startsWith("self::");
    case "go":
    case "java":
      return false;
    default:
      return false;
  }
}

/**
 * Classifies an import row per plan §16. A set `resolvedFileId` is RESOLVED; a
 * relative target that failed resolution is UNRESOLVED; anything else is an
 * EXTERNAL package reference.
 */
export function classifyImport(row: {
  target: string;
  resolvedFileId?: string;
  importKind?: string;
}): ImportClassification {
  if (row.resolvedFileId !== undefined && row.resolvedFileId !== "") return "resolved";
  return isRelativeImportTarget(row.target, row.importKind as ImportKind | undefined) ? "unresolved" : "external";
}

/** Dedupes a file's resolved imports into edges: targetFileId → kind (first wins). */
function edgesFromImports(sourceFileId: string, imports: readonly { resolvedFileId?: string; importKind?: string }[]): DependencyRecord[] {
  const byTarget = new Map<string, string>();
  for (const im of imports) {
    if (im.resolvedFileId === undefined || im.resolvedFileId === "") continue;
    if (!byTarget.has(im.resolvedFileId)) byTarget.set(im.resolvedFileId, im.importKind ?? DEPENDENCY_KIND_DEFAULT);
  }
  return [...byTarget].map(([targetFileId, kind]) => ({ sourceFileId, targetFileId, kind }));
}

export interface BuildDependencyGraphOptions {
  db: IndexDb;
  /** Number of indexed files, used to scale progress (0 disables). */
  total?: number;
  /** Receives 0..1 over the build. */
  onProgress?: (fraction: number) => void;
}

export interface DependencyGraphSummary {
  /** Dependency edges stored. */
  edges: number;
  /** Files with at least one resolved import (i.e. an outgoing edge). */
  filesProcessed: number;
  /** Resolved import rows that became edges (after per-file dedupe). */
  resolvedImports: number;
}

/**
 * One-shot full graph build for the scanner's "Building dependencies" phase.
 * Pages over every indexed file, derives edges from its resolved imports,
 * dedupes per file, and batch-stores them (INSERT OR IGNORE keeps the
 * UNIQUE(source, target) constraint happy). Assumes a clean `dependencies`
 * table — the phase calls `clearDependencies` first, so a rebuild never leaves
 * stale edges for files whose imports disappeared.
 */
export function buildDependencyGraph(options: BuildDependencyGraphOptions): DependencyGraphSummary {
  const { db } = options;
  const total = options.total ?? 0;
  const onProgress = options.onProgress ?? (() => {});
  db.clearDependencies();
  const summary: DependencyGraphSummary = { edges: 0, filesProcessed: 0, resolvedImports: 0 };

  let offset = 0;
  let seen = 0;
  for (;;) {
    const files = db.getFiles(GRAPH_PAGE, offset);
    if (files.length === 0) break;
    const pending: DependencyRecord[] = [];
    for (const file of files) {
      seen += 1;
      if (total > 0) onProgress(Math.min(1, seen / total));
      const edges = edgesFromImports(file.id, db.getImportsForFile(file.id));
      if (edges.length > 0) {
        summary.filesProcessed += 1;
        summary.resolvedImports += edges.length;
        pending.push(...edges);
      }
      if (pending.length >= GRAPH_STORE_BATCH) {
        db.insertDependencies(pending);
        summary.edges += pending.length;
        pending.length = 0;
      }
    }
    if (pending.length > 0) {
      db.insertDependencies(pending);
      summary.edges += pending.length;
    }
    offset += files.length;
  }
  return summary;
}

/**
 * Rebuilds one file's outgoing edges from its stored imports (delete-then-
 * insert). Used by the watcher's per-file update after `replaceFileSymbols`
 * refreshed the file's imports; rename/delete cascades remove the rest via
 * `deleteFileCascade`. Returns the number of edges written.
 */
export function updateFileDependencies(db: IndexDb, fileId: string): number {
  const edges = edgesFromImports(fileId, db.getImportsForFile(fileId));
  db.deleteOutgoingDependencies(fileId);
  if (edges.length > 0) db.insertDependencies(edges);
  return edges.length;
}

/**
 * Per-file import classification counts (resolved/external/unresolved) —
 * the plan §16 distinction contract, used by overview tooling later.
 */
export function getImportClassification(db: IndexDb, fileId: string): ImportClassificationCounts {
  const imports = db.getImportsForFile(fileId);
  const counts: ImportClassificationCounts = { resolved: 0, external: 0, unresolved: 0, total: imports.length };
  for (const im of imports) {
    const cls = classifyImport(im);
    if (cls === "resolved") counts.resolved += 1;
    else if (cls === "external") counts.external += 1;
    else counts.unresolved += 1;
  }
  return counts;
}
