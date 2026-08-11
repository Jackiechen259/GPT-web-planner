/**
 * Symbol extraction — indexer integration (plan §15, §16, §21).
 *
 * Bridges the pure tree-sitter extractors (`extract.ts`/`imports.ts`) to the
 * per-repository SQLite index and the scan/watcher pipelines:
 *   - `extractAndStoreSymbols` — per-file extract + delete-then-insert store
 *     (idempotent; used by the watcher on every content change).
 *   - `runSymbolPass` — the scanner's "Building symbols" phase: pages over all
 *     indexed files, skips unsupported languages / files over
 *     {@link SYMBOL_MAX_BYTES} / chunkless (binary) files, and batch-stores
 *     extracted symbols + imports in bounded transactions.
 *   - `getSymbolsForFile` / `findSymbol` — the DB queries behind `get_file_symbols`
 *     / `find_symbol` (thin delegations to the IndexDb methods).
 *
 * Graceful contract: nothing here throws for a bad parse or missing grammar —
 * a file that fails extraction is simply skipped. `extractAndStoreSymbols`
 * returns `ok:false` rather than propagating.
 */
import { pathId, type FileRecord, type FileRow, type FileSymbolRow, type ImportRecord, type IndexDb, type SymbolRecord, type SymbolSearchResult } from "../indexer/db.js";
import { extractSymbolsAndImports } from "./extract.js";
import { resolveLocalImport } from "./imports.js";
import { isSupportedLanguage } from "./registry.js";
import type { IndexedImport, IndexedSymbol } from "./types.js";

/**
 * Files above this size are not parsed for symbols (documented in the report).
 * Deliberately well below MAX_INDEX_BYTES so symbol extraction never re-reads a
 * multi-megabyte file — the tree-sitter walk is the costliest step per file.
 */
export const SYMBOL_MAX_BYTES = 1024 * 1024;

/** Symbol-pass page size (files read per iteration, bounds the batch). */
const SYMBOL_PASS_PAGE = 500;

/** How many files' records to store per transaction (bounded commits). */
const SYMBOL_STORE_BATCH = 500;

/** Pure: extracted symbols → `symbols` table rows. */
export function toSymbolRecords(fileId: string, symbols: readonly IndexedSymbol[]): SymbolRecord[] {
  return symbols.map((s) => ({
    fileId,
    name: s.name,
    kind: s.kind,
    startLine: s.startLine,
    endLine: s.endLine,
    signature: s.signature,
    parentSymbol: s.parent,
  }));
}

/**
 * Pure-ish: extracted imports → `imports` table rows, resolving local targets
 * against the index via `db.getFileByPath` (no filesystem access).
 */
export function toImportRecords(file: FileRow, imports: readonly IndexedImport[], db: IndexDb): ImportRecord[] {
  const exists = (rel: string): boolean => db.getFileByPath(rel) !== null;
  return imports.map((im) => {
    const resolvedPath = resolveLocalImport({ target: im.target, kind: im.kind, fromRelPath: file.path, exists });
    return {
      sourceFileId: file.id,
      target: im.target,
      importKind: im.kind,
      line: im.line,
      resolvedFileId: resolvedPath === undefined ? undefined : pathId(resolvedPath),
    };
  });
}

export interface ExtractAndStoreSymbolsArgs {
  db: IndexDb;
  /** The file row (already upserted) whose symbols are being (re)built. */
  fileRecord: FileRecord;
  /** Full source text of the file. */
  source: string;
  /** Classifier language name (e.g. `typescript`). */
  language: string;
}

/** Result of a per-file extraction + store. */
export interface ExtractAndStoreResult {
  symbols: number;
  imports: number;
  /** `false` when extraction was skipped/failed — nothing was stored. */
  ok: boolean;
}

/**
 * Extracts and stores a single file's symbols + imports (delete-then-insert).
 * Used by the watcher on every content change. Never throws; a skipped or
 * failed extraction returns `{ ok:false, symbols:0, imports:0 }`.
 */
export async function extractAndStoreSymbols(args: ExtractAndStoreSymbolsArgs): Promise<ExtractAndStoreResult> {
  const { db, fileRecord, source, language } = args;
  if (fileRecord.size > SYMBOL_MAX_BYTES) return { symbols: 0, imports: 0, ok: false };
  const existing = db.getFileByPath(fileRecord.path);
  if (existing === null) return { symbols: 0, imports: 0, ok: false };
  const res = await extractSymbolsAndImports(source, language);
  if (!res.ok) return { symbols: 0, imports: 0, ok: false };
  db.replaceFileSymbols(existing.id, toSymbolRecords(existing.id, res.symbols), toImportRecords(existing, res.imports, db));
  return { symbols: res.symbols.length, imports: res.imports.length, ok: true };
}

export interface SymbolPassSummary {
  symbolsExtracted: number;
  importsExtracted: number;
  /** Files whose symbols were extracted and stored. */
  filesProcessed: number;
  /** Unsupported / oversized / unparseable / binary files skipped. */
  filesSkipped: number;
}

/**
 * The scanner's "Building symbols" pass: pages over every indexed file, skips
 * ineligible files (language unsupported, > {@link SYMBOL_MAX_BYTES}, or no
 * chunks — binary/oversized), reconstructs the source from chunks (lossless
 * `\n`-join), extracts, and stores in bounded transactions.
 *
 * `onProgress` receives 0..1 over the pass (callers map it onto their phase
 * range); `total` is the number of indexed files, used to scale progress.
 */
export async function runSymbolPass(options: {
  db: IndexDb;
  total: number;
  onProgress?: (fraction: number) => void;
}): Promise<SymbolPassSummary> {
  const { db, total } = options;
  const onProgress = options.onProgress ?? (() => {});
  const summary: SymbolPassSummary = { symbolsExtracted: 0, importsExtracted: 0, filesProcessed: 0, filesSkipped: 0 };

  let offset = 0;
  let seen = 0;
  for (;;) {
    const files = db.getFiles(SYMBOL_PASS_PAGE, offset);
    if (files.length === 0) break;
    const pending: { fileId: string; symbols: SymbolRecord[]; imports: ImportRecord[] }[] = [];

    for (const file of files) {
      seen += 1;
      if (total > 0) onProgress(Math.min(1, seen / total));
      // Fast-skip before any chunk read / source reconstruction: languages the
      // classifier marks outside the 14 supported grammars (markdown, html,
      // shell, sql, kotlin, …) have no rule table — `isSupportedLanguage` also
      // covers `undefined` (unknown-language files).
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
      const res = await extractSymbolsAndImports(source, file.language);
      if (!res.ok) {
        summary.filesSkipped += 1;
        continue;
      }
      summary.symbolsExtracted += res.symbols.length;
      summary.importsExtracted += res.imports.length;
      summary.filesProcessed += 1;
      pending.push({
        fileId: file.id,
        symbols: toSymbolRecords(file.id, res.symbols),
        imports: toImportRecords(file, res.imports, db),
      });
    }

    // Store in bounded sync transactions (withTransaction is sync-only, so the
    // async extraction above must complete before any transaction opens).
    for (let i = 0; i < pending.length; i += SYMBOL_STORE_BATCH) {
      const slice = pending.slice(i, i + SYMBOL_STORE_BATCH);
      db.withTransaction(() => {
        for (const p of slice) db.replaceFileSymbols(p.fileId, p.symbols, p.imports);
      });
    }

    offset += files.length;
  }

  return summary;
}

/** All symbols of one file (ordered by start line) — backs `get_file_symbols`. */
export function getSymbolsForFile(db: IndexDb, filePath: string): FileSymbolRow[] {
  return db.getSymbolsForFile(filePath);
}

/** Name-substring symbol lookup, optional kind filter — backs `find_symbol`. */
export function findSymbol(db: IndexDb, query: string, kind?: string, maxResults?: number): SymbolSearchResult[] {
  return db.findSymbols(query, kind, maxResults);
}
