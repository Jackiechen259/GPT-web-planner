/**
 * Per-repository SQLite index (plan §11, §12, §52).
 *
 * Each registered repository gets its own SQLite database at
 * `<dataDir>/indexes/<repositoryId>.sqlite`, opened in WAL mode with foreign
 * keys enabled and `synchronous=NORMAL`. The schema mirrors plan §11 exactly:
 * the symbol/import/dependency tables are created now (they are exercised by
 * Phase 4) so later extraction work plugs in without a schema migration.
 *
 * Text search uses an FTS5 virtual table (`files_fts`) in **external content**
 * mode over `file_chunks`. The FTS index stores no copy of the chunk text —
 * only the inverted index — which keeps storage flat for large repositories
 * (plan §52). `file_id`, `path` and `content` live in `file_chunks` (one row
 * per chunk), and FTS rowids alias `file_chunks.id`.
 *
 * That design forces a strict update order, handled by this module:
 *   - insert: insert the `file_chunks` row first, then the `files_fts` row
 *     (FTS reads the content back out of `file_chunks` by rowid);
 *   - delete: remove the `files_fts` rows first (the content rows still
 *     exist, so FTS can un-index them), then let the `files` FK cascade
 *     remove `file_chunks`. `dependencies` has no FK (per §11) and is cleared
 *     explicitly.
 * `DELETE FROM files_fts` (whole-table) is avoided — it corrupts an external
 * content table; `clearIndex()` instead rebuilds the index from the emptied
 * content table via FTS5's `'rebuild'` command.
 */
import { createHash } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { FileClassification } from "@repobridge/shared";
import { normalizeRelPath } from "../security/ignore.js";

/** Bumped whenever the schema changes; future tasks add migrations. */
export const SCHEMA_VERSION = 1;

/**
 * Files above this many bytes are indexed for metadata + content hash but not
 * chunked for FTS. Bounds single-file memory to ~8 MiB regardless of repo size.
 */
export const MAX_INDEX_BYTES = 8 * 1024 * 1024;

/** Column index of `content` within `files_fts`, used by `snippet()`. */
const FTS_CONTENT_COLUMN = 2;

export interface FileRecord {
  /** Repo-relative path, forward slashes, no leading `./`. */
  path: string;
  language?: string;
  classification: FileClassification;
  /** Size in bytes. */
  size: number;
  /** mtime in epoch milliseconds. */
  mtime: number;
  /** sha-256 of the full file content (hex). */
  contentHash?: string;
  /** Epoch ms when this record was (re)indexed. */
  indexedAt: number;
}

/** A `files` row, i.e. {@link FileRecord} plus its stable `id`. */
export interface FileRow extends FileRecord {
  id: string;
}

export interface SymbolRecord {
  fileId: string;
  name: string;
  kind: string;
  startLine?: number;
  endLine?: number;
  signature?: string;
  parentSymbol?: string;
}

export interface SymbolReferenceRecord {
  symbolId: number;
  fileId?: string;
  line?: number;
  resolvedSymbolId?: number;
}

export interface ImportRecord {
  sourceFileId: string;
  target: string;
  resolvedFileId?: string;
  importKind?: string;
  line?: number;
}

export interface DependencyRecord {
  sourceFileId: string;
  targetFileId: string;
  kind: string;
}

/** One text chunk of a file, as stored in `file_chunks` and `files_fts`. */
export interface Chunk {
  chunkIndex: number;
  content: string;
}

export interface FtsResult {
  path: string;
  snippet: string;
}

/** A symbol matching a name-prefix lookup (used by discovery search). */
export interface SymbolSearchResult {
  /** Repo-relative path of the file declaring the symbol. */
  path: string;
  name: string;
  kind: string;
  /** 1-based start line, when the extractor recorded one. */
  line?: number;
  signature?: string;
}

/** One `imports` row of a file (used by the dependency graph builder). */
export interface FileImportRow {
  target: string;
  /** Set when best-effort local resolution succeeded (id of the resolved file). */
  resolvedFileId?: string;
  importKind?: string;
  /** 1-based line of the import statement. */
  line?: number;
}

/** A dependency neighbor (the file on the other side of an edge). */
export interface DependencyNeighbor {
  id: string;
  path: string;
}

/** One `symbol_references` hit (path + line of the referencing file). */
export interface SymbolRefRow {
  path: string;
  /** 1-based line, when the reference indexer recorded one. */
  line?: number;
}

/** One symbol row of a file, as returned by `getSymbolsForFile`. */
export interface FileSymbolRow {
  name: string;
  kind: string;
  /** 1-based start line. */
  startLine?: number;
  endLine?: number;
  signature?: string;
  parentSymbol?: string;
}

export interface IndexStats {
  files: number;
  symbols: number;
  symbolReferences: number;
  imports: number;
  dependencies: number;
  chunks: number;
  /** Sum of `files.size`. */
  totalBytes: number;
  /** On-disk size of the index database itself. */
  dbBytes: number;
}

export interface IndexDb {
  readonly repositoryId: string;
  /** Path of the `.sqlite` file on disk. */
  readonly path: string;

  /** Inserts or updates the file's metadata row; returns the file id. */
  upsertFile(record: FileRecord): string;
  getFileByPath(path: string): FileRow | null;
  getFileById(id: string): FileRow | null;
  /** Deletes a file by path (cascades symbols/imports/chunks, clears FTS). */
  deleteFile(path: string): void;
  /** Deletes a file by id with full cascade + FTS cleanup. */
  deleteFileCascade(fileId: string): void;
  /** Deletes every file under a repo-relative directory (watcher unlinkDir). */
  deleteFilesByDirPrefix(relDir: string): number;

  /** Phase-4 extension points: batch symbol/import/dependency insertion. */
  insertSymbols(batch: readonly SymbolRecord[]): void;
  insertImports(batch: readonly ImportRecord[]): void;
  insertDependencies(batch: readonly DependencyRecord[]): void;

  /**
   * Replaces a file's symbols AND imports in one transaction (delete-then-insert,
   * so re-extraction on content change never leaves duplicates).
   */
  replaceFileSymbols(fileId: string, symbols: readonly SymbolRecord[], imports: readonly ImportRecord[]): void;
  /** All symbols of one file, ordered by start line (then name). */
  getSymbolsForFile(filePath: string): FileSymbolRow[];
  /**
   * Substring search over symbol names (`LIKE '%query%'`, ESCAPE-aware), with an
   * optional kind filter. Empty queries return []. Used by `find_symbol`.
   */
  findSymbols(query: string, kind?: string, maxResults?: number): SymbolSearchResult[];
  /** Page of all files ordered by path (used by the post-walk symbol pass). */
  getFiles(limit: number, offset: number): FileRow[];

  /** Phase-4c dependency/reference extension points (plan §16, §23). */
  /** The file's import rows (resolution + kind + line), ordered by line. */
  getImportsForFile(fileId: string): FileImportRow[];
  /** Files this file imports (outgoing dependency edges). */
  getOutgoingDependencies(fileId: string): DependencyNeighbor[];
  /** Files that import this file (incoming dependency edges). */
  getIncomingDependencies(fileId: string): DependencyNeighbor[];
  /** Removes a file's outgoing dependency edges (watcher edge rebuild). */
  deleteOutgoingDependencies(fileId: string): void;
  /** Empties the whole `dependencies` table (full-graph build is delete-then-insert). */
  clearDependencies(): void;
  /** All dependency edges as repo-relative paths (bounded cycle detection). */
  getAllDependencyEdges(): { sourcePath: string; targetPath: string }[];
  /** Every symbol (id/name/fileId) — feeds the reference indexer's name map. */
  getAllSymbols(): { id: number; name: string; fileId: string }[];
  /** Batch-inserts `symbol_references` rows (caller dedupes in memory). */
  insertSymbolReferences(batch: readonly { symbolId: number; fileId: string; line?: number }[]): void;
  /** Removes references where the *referencing* file is `fileId`. */
  deleteReferencesByFile(fileId: string): void;
  /**
   * Indexed reference lookup by symbol name (exact or `%substring%`), with an
   * optional repo-relative path prefix filter, ordered by path then line.
   */
  searchSymbolReferences(
    name: string,
    substring: boolean,
    pathPrefix: string | undefined,
    limit: number,
  ): SymbolRefRow[];
  /** Reads a single source line (1-based) from a file's stored chunks. */
  getSourceLine(filePath: string, line: number): string | undefined;

  /** Appends chunks + FTS rows for a file (the file row must exist). */
  insertChunks(fileId: string, path: string, chunks: readonly Chunk[]): void;
  /** Replaces a file's chunks + FTS rows (used on content change). */
  replaceFileChunks(fileId: string, path: string, chunks: readonly Chunk[]): void;
  /** Reads a file's chunks in order (used to reconstruct source for symbol extraction). */
  getFileChunks(filePath: string): Chunk[];

  setMetadata(key: string, value: string): void;
  getMetadata(key: string): string | null;

  getStats(): IndexStats;
  /** FTS search; returns matching paths + snippets, empty for empty/invalid queries. */
  searchFts(query: string, limit: number): FtsResult[];
  /**
   * Prefix search over symbol names (`LIKE 'prefix%'`, ESCAPE-aware). Empty or
   * punctuation-only prefixes return []. Used by discovery search (§14.2).
   */
  searchSymbols(prefix: string, limit: number): SymbolSearchResult[];

  /** Runs `fn` inside a transaction (reentrant; nested calls join the outer one). */
  withTransaction<T>(fn: () => T): T;
  /** Removes all indexed content (files, chunks, symbols, deps, FTS index). */
  clearIndex(): void;
  close(): void;
}

/** Schema DDL, exactly plan §11 plus the `path` column `file_chunks` needs. */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  path TEXT UNIQUE NOT NULL,
  language TEXT,
  classification TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  content_hash TEXT,
  indexed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  start_line INTEGER,
  end_line INTEGER,
  signature TEXT,
  parent_symbol TEXT
);
CREATE TABLE IF NOT EXISTS symbol_references (
  id INTEGER PRIMARY KEY,
  symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  file_id TEXT,
  line INTEGER,
  resolved_symbol_id INTEGER
);
CREATE TABLE IF NOT EXISTS imports (
  id INTEGER PRIMARY KEY,
  source_file_id TEXT REFERENCES files(id) ON DELETE CASCADE,
  target TEXT NOT NULL,
  resolved_file_id TEXT,
  import_kind TEXT,
  line INTEGER
);
CREATE TABLE IF NOT EXISTS dependencies (
  id INTEGER PRIMARY KEY,
  source_file_id TEXT NOT NULL,
  target_file_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  UNIQUE(source_file_id, target_file_id)
);
CREATE TABLE IF NOT EXISTS file_chunks (
  id INTEGER PRIMARY KEY,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  UNIQUE(file_id, chunk_index)
);
CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp INTEGER NOT NULL,
  tool TEXT NOT NULL,
  repository TEXT NOT NULL,
  input_summary TEXT,
  files_accessed TEXT,
  lines_accessed INTEGER,
  bytes_returned INTEGER,
  duration_ms INTEGER,
  result TEXT NOT NULL,
  denied_reason TEXT
);
CREATE TABLE IF NOT EXISTS index_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
  file_id UNINDEXED,
  path,
  content,
  content='file_chunks',
  content_rowid='id'
);
`;

/** Stable id for a repo-relative path: sha-256 hex (unique per repository). */
export function pathId(relPath: string): string {
  return createHash("sha256").update(normalizeRelPath(relPath)).digest("hex");
}

/** Sanitises a FTS MATCH query: ANDs prefix-quoted terms so input cannot break the query grammar. */
export function buildFtsQuery(query: string): string | null {
  // unicode61 (default FTS5 tokenizer) treats non-alphanumerics — including `_`
  // and camelCase boundaries — as separators, so the query is split the same way.
  const terms = query.toLowerCase().match(/[a-z0-9]+/g);
  if (!terms || terms.length === 0) return null;
  return terms.map((t) => `"${t}"*`).join(" ");
}

/** Opens (creating) the index database for a repository and applies the schema. */
export function openIndexDb(repositoryId: string, dataDir: string): IndexDb {
  const safeId = repositoryId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const indexesDir = join(dataDir, "indexes");
  mkdirSync(indexesDir, { recursive: true });
  const dbPath = join(indexesDir, `${safeId}.sqlite`);
  const db = new Database(dbPath);
  db.run("PRAGMA journal_mode=WAL");
  db.run("PRAGMA foreign_keys=ON");
  db.run("PRAGMA synchronous=NORMAL");
  db.exec(SCHEMA_SQL);

  // --- prepared statements (created once, reused across batches) ---
  // Every statement is tracked so `close()` can finalize them all. bun:sqlite's
  // `db.close()` does not always release statements synchronously — once more
  // than ~20 are outstanding it defers finalization to the GC, leaving the
  // `.sqlite` file open. On Windows that makes rmSync of the data dir fail with
  // EBUSY. Explicitly finalizing each statement before closing fixes the leak.
  const statements: ReturnType<typeof db.query>[] = [];
  const prepare = (sql: string): ReturnType<typeof db.query> => {
    const stmt = db.query(sql);
    statements.push(stmt);
    return stmt;
  };

  const stmtInsertFile = prepare(
    `INSERT INTO files (id, path, language, classification, size, mtime, content_hash, indexed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET
       language = excluded.language,
       classification = excluded.classification,
       size = excluded.size,
       mtime = excluded.mtime,
       content_hash = excluded.content_hash,
       indexed_at = excluded.indexed_at`,
  );
  const stmtGetFileByPath = prepare("SELECT * FROM files WHERE path = ?");
  const stmtGetFileById = prepare("SELECT * FROM files WHERE id = ?");
  const stmtInsertChunk = prepare(
    "INSERT INTO file_chunks (file_id, path, chunk_index, content) VALUES (?, ?, ?, ?)",
  );
  const stmtInsertFtsRow = prepare(
    "INSERT INTO files_fts (rowid, file_id, path, content) VALUES (?, ?, ?, ?)",
  );
  const stmtLastRowId = prepare("SELECT last_insert_rowid() AS id");
  const stmtDeleteFtsByFile = prepare(
    "DELETE FROM files_fts WHERE rowid IN (SELECT id FROM file_chunks WHERE file_id = ?)",
  );
  const stmtDeleteChunksByFile = prepare("DELETE FROM file_chunks WHERE file_id = ?");
  const stmtDeleteDepsByFile = prepare(
    "DELETE FROM dependencies WHERE source_file_id = ? OR target_file_id = ?",
  );
  const stmtDeleteFileById = prepare("DELETE FROM files WHERE id = ?");
  const stmtInsertSymbol = prepare(
    `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, parent_symbol)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const stmtInsertImport = prepare(
    `INSERT INTO imports (source_file_id, target, resolved_file_id, import_kind, line)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const stmtInsertDependency = prepare(
    // OR IGNORE: multi-line imports of the same module collapse to one edge via
    // the UNIQUE(source_file_id, target_file_id) constraint (plan §16).
    "INSERT OR IGNORE INTO dependencies (source_file_id, target_file_id, kind) VALUES (?, ?, ?)",
  );
  const stmtInsertSymbolReference = prepare(
    "INSERT INTO symbol_references (symbol_id, file_id, line) VALUES (?, ?, ?)",
  );
  const stmtDeleteReferencesByFile = prepare("DELETE FROM symbol_references WHERE file_id = ?");
  const stmtGetImportsByFile = prepare(
    "SELECT target, resolved_file_id, import_kind, line FROM imports WHERE source_file_id = ? ORDER BY line, target",
  );
  const stmtGetOutgoingDeps = prepare(
    "SELECT f.id AS id, f.path AS path FROM dependencies d JOIN files f ON f.id = d.target_file_id WHERE d.source_file_id = ? ORDER BY f.path",
  );
  const stmtGetIncomingDeps = prepare(
    "SELECT f.id AS id, f.path AS path FROM dependencies d JOIN files f ON f.id = d.source_file_id WHERE d.target_file_id = ? ORDER BY f.path",
  );
  const stmtDeleteOutgoingDeps = prepare("DELETE FROM dependencies WHERE source_file_id = ?");
  const stmtGetAllDeps = prepare(
    `SELECT s.path AS source_path, t.path AS target_path
     FROM dependencies d
     JOIN files s ON s.id = d.source_file_id
     JOIN files t ON t.id = d.target_file_id
     ORDER BY s.path, t.path`,
  );
  const stmtGetAllSymbols = prepare("SELECT id, name, file_id FROM symbols ORDER BY id");
  const stmtSearchSymbolRefsExact = prepare(
    `SELECT DISTINCT f.path AS path, sr.line AS line
     FROM symbol_references sr
     JOIN symbols s ON s.id = sr.symbol_id
     JOIN files f ON f.id = sr.file_id
     WHERE s.name = ? AND (? IS NULL OR f.path = ? OR f.path LIKE ? ESCAPE '\\')
     ORDER BY f.path, sr.line
     LIMIT ?`,
  );
  const stmtSearchSymbolRefsSubstring = prepare(
    `SELECT DISTINCT f.path AS path, sr.line AS line
     FROM symbol_references sr
     JOIN symbols s ON s.id = sr.symbol_id
     JOIN files f ON f.id = sr.file_id
     WHERE s.name LIKE ? ESCAPE '\\' AND (? IS NULL OR f.path = ? OR f.path LIKE ? ESCAPE '\\')
     ORDER BY f.path, sr.line
     LIMIT ?`,
  );
  const stmtSetMetadata = prepare(
    "INSERT INTO index_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  const stmtGetMetadata = prepare("SELECT value FROM index_metadata WHERE key = ?");
  const stmtGetFileIdsByPrefix = prepare(
    "SELECT id FROM files WHERE path = ? OR path LIKE ? ESCAPE '\\'",
  );
  const stmtSearchSymbols = prepare(
    `SELECT f.path AS path, s.name AS name, s.kind AS kind,
            s.start_line AS start_line, s.signature AS signature
     FROM symbols s JOIN files f ON f.id = s.file_id
     WHERE s.name LIKE ? ESCAPE '\\'
     ORDER BY s.name
     LIMIT ?`,
  );
  const stmtSearchSymbolsByKind = prepare(
    `SELECT f.path AS path, s.name AS name, s.kind AS kind,
            s.start_line AS start_line, s.signature AS signature
     FROM symbols s JOIN files f ON f.id = s.file_id
     WHERE s.name LIKE ? ESCAPE '\\' AND s.kind = ?
     ORDER BY s.name
     LIMIT ?`,
  );
  const stmtDeleteSymbolsByFile = prepare("DELETE FROM symbols WHERE file_id = ?");
  const stmtDeleteImportsByFile = prepare("DELETE FROM imports WHERE source_file_id = ?");
  const stmtGetSymbolsByFile = prepare(
    `SELECT name, kind, start_line, end_line, signature, parent_symbol
     FROM symbols WHERE file_id = ?
     ORDER BY start_line, name`,
  );
  const stmtGetChunksByFile = prepare(
    "SELECT chunk_index, content FROM file_chunks WHERE file_id = ? ORDER BY chunk_index",
  );
  const stmtGetFilesPage = prepare("SELECT * FROM files ORDER BY path LIMIT ? OFFSET ?");
  // getStats / searchFts are hot (status polling, discovery search) — created
  // once here so they don't accumulate tracked statements per call.
  const stmtGetStats = prepare(
    `SELECT
       (SELECT COUNT(*) FROM files) AS files,
       (SELECT COUNT(*) FROM symbols) AS symbols,
       (SELECT COUNT(*) FROM symbol_references) AS symbolReferences,
       (SELECT COUNT(*) FROM imports) AS imports,
       (SELECT COUNT(*) FROM dependencies) AS dependencies,
       (SELECT COUNT(*) FROM file_chunks) AS chunks,
       (SELECT COALESCE(SUM(size), 0) FROM files) AS totalBytes`,
  );
  const stmtSearchFts = prepare(
    `SELECT f.path AS path, snippet(files_fts, ${FTS_CONTENT_COLUMN}, '<em>', '</em>', '…', 40) AS snippet
     FROM files_fts
     JOIN files f ON f.id = files_fts.file_id
     WHERE files_fts MATCH ?
     ORDER BY bm25(files_fts)
     LIMIT ?`,
  );

  // Record the schema version on open so future migrations can detect stale
  // indexes. Only written when absent — a scan also writes it, but an index
  // that was never scanned still needs the version recorded.
  if (stmtGetMetadata.get("schema_version") === null) {
    stmtSetMetadata.run("schema_version", String(SCHEMA_VERSION));
  }

  let inTransaction = false;
  let closed = false;

  const withTransaction = <T>(fn: () => T): T => {
    if (inTransaction) return fn(); // join the outer transaction
    inTransaction = true;
    db.exec("BEGIN");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ROLLBACK can itself fail if the transaction already ended.
      }
      throw err;
    } finally {
      inTransaction = false;
    }
  };

  const rowToFile = (row: Record<string, unknown>): FileRow => ({
    id: row.id as string,
    path: row.path as string,
    language: row.language === null ? undefined : (row.language as string),
    classification: row.classification as FileClassification,
    size: row.size as number,
    mtime: row.mtime as number,
    contentHash: row.content_hash === null ? undefined : (row.content_hash as string),
    indexedAt: row.indexed_at as number,
  });

  const deleteFileCascadeInner = (fileId: string): void => {
    // Order matters for external-content FTS: un-index while content rows exist.
    stmtDeleteFtsByFile.run(fileId);
    stmtDeleteDepsByFile.run(fileId, fileId);
    stmtDeleteFileById.run(fileId); // FK cascades symbols/imports/file_chunks
  };

  const insertChunksInner = (fileId: string, path: string, chunks: readonly Chunk[]): void => {
    if (chunks.length === 0) return;
    for (const chunk of chunks) {
      stmtInsertChunk.run(fileId, path, chunk.chunkIndex, chunk.content);
      const rowid = Number((stmtLastRowId.get() as { id: number }).id);
      stmtInsertFtsRow.run(rowid, fileId, path, chunk.content);
    }
  };

  const dbHandle: IndexDb = {
    repositoryId,
    path: dbPath,

    upsertFile(record: FileRecord): string {
      const id = pathId(record.path);
      stmtInsertFile.run(
        id,
        record.path,
        record.language ?? null,
        record.classification,
        record.size,
        record.mtime,
        record.contentHash ?? null,
        record.indexedAt,
      );
      return id;
    },

    getFileByPath(path: string): FileRow | null {
      const row = stmtGetFileByPath.get(normalizeRelPath(path)) as Record<string, unknown> | null;
      return row === null ? null : rowToFile(row);
    },

    getFileById(id: string): FileRow | null {
      const row = stmtGetFileById.get(id) as Record<string, unknown> | null;
      return row === null ? null : rowToFile(row);
    },

    deleteFile(path: string): void {
      const existing = dbHandle.getFileByPath(path);
      if (existing) withTransaction(() => deleteFileCascadeInner(existing.id));
    },

    deleteFileCascade(fileId: string): void {
      withTransaction(() => deleteFileCascadeInner(fileId));
    },

    deleteFilesByDirPrefix(relDir: string): number {
      const prefix = normalizeRelPath(relDir);
      if (prefix === "") return 0;
      const escaped = prefix.replace(/[\\%_]/g, (m) => `\\${m}`);
      // Boundary-correct: exact dir, or paths under `<dir>/` — a sibling like
      // `src/backup.ts` must not be removed for the `src/b` directory.
      const rows = stmtGetFileIdsByPrefix.all(prefix, `${escaped}/%`) as { id: string }[];
      if (rows.length === 0) return 0;
      withTransaction(() => {
        for (const r of rows) deleteFileCascadeInner(r.id);
      });
      return rows.length;
    },

    insertSymbols(batch: readonly SymbolRecord[]): void {
      if (batch.length === 0) return;
      withTransaction(() => {
        for (const s of batch) {
          stmtInsertSymbol.run(
            s.fileId,
            s.name,
            s.kind,
            s.startLine ?? null,
            s.endLine ?? null,
            s.signature ?? null,
            s.parentSymbol ?? null,
          );
        }
      });
    },

    insertImports(batch: readonly ImportRecord[]): void {
      if (batch.length === 0) return;
      withTransaction(() => {
        for (const im of batch) {
          stmtInsertImport.run(
            im.sourceFileId,
            im.target,
            im.resolvedFileId ?? null,
            im.importKind ?? null,
            im.line ?? null,
          );
        }
      });
    },

    insertDependencies(batch: readonly DependencyRecord[]): void {
      if (batch.length === 0) return;
      withTransaction(() => {
        for (const d of batch) {
          stmtInsertDependency.run(d.sourceFileId, d.targetFileId, d.kind);
        }
      });
    },

    replaceFileSymbols(fileId: string, symbols: readonly SymbolRecord[], imports: readonly ImportRecord[]): void {
      withTransaction(() => {
        // Delete-then-insert: re-extraction on change must not accumulate rows.
        stmtDeleteSymbolsByFile.run(fileId);
        stmtDeleteImportsByFile.run(fileId);
        dbHandle.insertSymbols(symbols);
        dbHandle.insertImports(imports);
      });
    },

    getSymbolsForFile(filePath: string): FileSymbolRow[] {
      const file = dbHandle.getFileByPath(filePath);
      if (file === null) return [];
      const rows = stmtGetSymbolsByFile.all(file.id) as {
        name: string;
        kind: string;
        start_line: number | null;
        end_line: number | null;
        signature: string | null;
        parent_symbol: string | null;
      }[];
      return rows.map((r) => ({
        name: r.name,
        kind: r.kind,
        startLine: r.start_line === null ? undefined : r.start_line,
        endLine: r.end_line === null ? undefined : r.end_line,
        signature: r.signature === null ? undefined : r.signature,
        parentSymbol: r.parent_symbol === null ? undefined : r.parent_symbol,
      }));
    },

    findSymbols(query: string, kind?: string, maxResults?: number): SymbolSearchResult[] {
      const trimmed = query.trim();
      if (trimmed === "") return [];
      const limit = Math.max(1, Math.floor(maxResults ?? 50));
      const escaped = trimmed.replace(/[\\%_]/g, (m) => `\\${m}`);
      const like = `%${escaped}%`;
      const rows = (
        kind === undefined || kind === ""
          ? (stmtSearchSymbols.all(like, limit) as { path: string; name: string; kind: string; start_line: number | null; signature: string | null }[])
          : (stmtSearchSymbolsByKind.all(like, kind, limit) as { path: string; name: string; kind: string; start_line: number | null; signature: string | null }[])
      );
      return rows.map((r) => ({
        path: r.path,
        name: r.name,
        kind: r.kind,
        line: r.start_line === null ? undefined : r.start_line,
        signature: r.signature === null ? undefined : r.signature,
      }));
    },

    getFiles(limit: number, offset: number): FileRow[] {
      const rows = stmtGetFilesPage.all(Math.max(1, Math.floor(limit)), Math.max(0, Math.floor(offset))) as Record<
        string,
        unknown
      >[];
      return rows.map(rowToFile);
    },

    getImportsForFile(fileId: string): FileImportRow[] {
      const rows = stmtGetImportsByFile.all(fileId) as {
        target: string;
        resolved_file_id: string | null;
        import_kind: string | null;
        line: number | null;
      }[];
      return rows.map((r) => ({
        target: r.target,
        resolvedFileId: r.resolved_file_id === null ? undefined : r.resolved_file_id,
        importKind: r.import_kind === null ? undefined : r.import_kind,
        line: r.line === null ? undefined : r.line,
      }));
    },

    getOutgoingDependencies(fileId: string): DependencyNeighbor[] {
      return stmtGetOutgoingDeps.all(fileId) as DependencyNeighbor[];
    },

    getIncomingDependencies(fileId: string): DependencyNeighbor[] {
      return stmtGetIncomingDeps.all(fileId) as DependencyNeighbor[];
    },

    deleteOutgoingDependencies(fileId: string): void {
      stmtDeleteOutgoingDeps.run(fileId);
    },

    clearDependencies(): void {
      db.run("DELETE FROM dependencies");
    },

    getAllDependencyEdges(): { sourcePath: string; targetPath: string }[] {
      const rows = stmtGetAllDeps.all() as { source_path: string; target_path: string }[];
      return rows.map((r) => ({ sourcePath: r.source_path, targetPath: r.target_path }));
    },

    getAllSymbols(): { id: number; name: string; fileId: string }[] {
      const rows = stmtGetAllSymbols.all() as { id: number; name: string; file_id: string }[];
      return rows.map((r) => ({ id: r.id, name: r.name, fileId: r.file_id }));
    },

    insertSymbolReferences(batch: readonly { symbolId: number; fileId: string; line?: number }[]): void {
      if (batch.length === 0) return;
      withTransaction(() => {
        for (const ref of batch) {
          stmtInsertSymbolReference.run(ref.symbolId, ref.fileId, ref.line ?? null);
        }
      });
    },

    deleteReferencesByFile(fileId: string): void {
      stmtDeleteReferencesByFile.run(fileId);
    },

    searchSymbolReferences(
      name: string,
      substring: boolean,
      pathPrefix: string | undefined,
      limit: number,
    ): SymbolRefRow[] {
      const stmt = substring ? stmtSearchSymbolRefsSubstring : stmtSearchSymbolRefsExact;
      const rows = stmt.all(
        substring ? `%${name.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : name,
        pathPrefix ?? null,
        pathPrefix ?? null,
        pathPrefix === undefined ? null : `${pathPrefix.replace(/[\\%_]/g, (m) => `\\${m}`)}/%`,
        Math.max(1, Math.floor(limit)),
      ) as { path: string; line: number | null }[];
      return rows.map((r) => ({ path: r.path, line: r.line === null ? undefined : r.line }));
    },

    getSourceLine(filePath: string, line: number): string | undefined {
      if (!Number.isFinite(line) || line < 1) return undefined;
      const chunks = dbHandle.getFileChunks(filePath);
      let consumed = 0;
      for (const chunk of chunks) {
        const lines = chunk.content.split("\n");
        if (consumed + lines.length >= line) {
          return lines[line - consumed - 1];
        }
        consumed += lines.length;
      }
      return undefined;
    },

    insertChunks(fileId: string, path: string, chunks: readonly Chunk[]): void {
      withTransaction(() => insertChunksInner(fileId, path, chunks));
    },

    replaceFileChunks(fileId: string, path: string, chunks: readonly Chunk[]): void {
      withTransaction(() => {
        stmtDeleteFtsByFile.run(fileId);
        stmtDeleteChunksByFile.run(fileId);
        insertChunksInner(fileId, path, chunks);
      });
    },

    getFileChunks(filePath: string): Chunk[] {
      const file = dbHandle.getFileByPath(filePath);
      if (file === null) return [];
      const rows = stmtGetChunksByFile.all(file.id) as { chunk_index: number; content: string }[];
      return rows.map((r) => ({ chunkIndex: r.chunk_index, content: r.content }));
    },

    setMetadata(key: string, value: string): void {
      stmtSetMetadata.run(key, value);
    },

    getMetadata(key: string): string | null {
      const row = stmtGetMetadata.get(key) as { value: string } | null;
      return row === null ? null : row.value;
    },

    getStats(): IndexStats {
      const row = stmtGetStats.get() as {
        files: number;
        symbols: number;
        symbolReferences: number;
        imports: number;
        dependencies: number;
        chunks: number;
        totalBytes: number;
      };
      let dbBytes = 0;
      try {
        dbBytes = statSync(dbPath).size;
      } catch {
        // Index file may not exist yet (in-memory usage); leave at 0.
      }
      return { ...row, dbBytes };
    },

    searchFts(query: string, limit: number): FtsResult[] {
      const match = buildFtsQuery(query);
      if (match === null) return [];
      try {
        const rows = stmtSearchFts.all(match, Math.max(1, Math.floor(limit))) as { path: string; snippet: string }[];
        return rows;
      } catch {
        // An FTS query that escapes the sanitizer (or an index inconsistency)
        // must never take the daemon down — degrade to no results.
        return [];
      }
    },

    searchSymbols(prefix: string, limit: number): SymbolSearchResult[] {
      const trimmed = prefix.trim();
      if (trimmed === "") return [];
      const escaped = trimmed.replace(/[\\%_]/g, (m) => `\\${m}`);
      const rows = stmtSearchSymbols.all(`${escaped}%`, Math.max(1, Math.floor(limit))) as {
        path: string;
        name: string;
        kind: string;
        start_line: number | null;
        signature: string | null;
      }[];
      return rows.map((r) => ({
        path: r.path,
        name: r.name,
        kind: r.kind,
        line: r.start_line === null ? undefined : r.start_line,
        signature: r.signature === null ? undefined : r.signature,
      }));
    },

    withTransaction,

    clearIndex(): void {
      withTransaction(() => {
        db.run("DELETE FROM files"); // FK cascades symbols/imports/file_chunks
        db.run("DELETE FROM dependencies"); // no FK on this table
        // Rebuild the FTS index from the (now empty) content table.
        db.run("INSERT INTO files_fts(files_fts) VALUES('rebuild')");
      });
    },

    close(): void {
      if (closed) return;
      closed = true;
      // Finalize every prepared statement before closing the connection so the
      // runtime releases the file handle synchronously (see `prepare` above).
      for (const stmt of statements) {
        try {
          stmt.finalize();
        } catch {
          // A statement may already have been finalized by the runtime.
        }
      }
      db.close();
    },
  };

  return dbHandle;
}
