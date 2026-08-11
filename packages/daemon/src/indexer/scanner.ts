/**
 * Streaming repository scanner (plan §12, §52).
 *
 * Walks `repository.canonicalRootPath` depth-first with `fs/promises.readdir`,
 * so memory stays bounded by the breadth of a single directory rather than the
 * total tree size. `.gitignore` files are discovered during the walk and the
 * ignore matcher is rebuilt incrementally (closest-wins), so nested rules apply
 * to the directories beneath them without a second pass.
 *
 * For each non-ignored file: stat → classify (`classifyFile`, reusing the
 * security layer) → sha-256 content hash → chunk text (≤200 lines each) →
 * upsert `files` row + `file_chunks`/`files_fts` rows, batched into
 * transactions of {@link BATCH_SIZE} files. Binary files are recorded but not
 * chunked (§51). Files above {@link MAX_INDEX_BYTES} are recorded + hashed
 * (streamed) but not chunked, keeping single-file memory bounded.
 *
 * Symlinks are never followed (sandbox §7) — symlinked entries are skipped.
 *
 * Progress phases (plan §12): "Scanning files" climbs during the walk,
 * "Parsing source" is reported at its completion point, "Building symbols"
 * runs the tree-sitter pass (`runSymbolPass`, plan §15/§16), and "Building
 * dependencies" remains plumbing-only in this task.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Repository } from "@repobridge/shared";
import type { Logger } from "../logging/index.js";
import { BINARY_SNIFF_BYTES, classifyFile } from "../security/classify.js";
import {
  createGitignoreRuleMatcher,
  loadGitignorePatterns,
  type GitignoreRule,
  type IgnoreMatcher,
} from "../security/ignore.js";
import {
  MAX_INDEX_BYTES,
  SCHEMA_VERSION,
  type Chunk,
  type FileRecord,
  type IndexDb,
} from "./db.js";
import { runSymbolPass } from "../symbols/index.js";
import { buildDependencyGraph, findCycles, populateSymbolReferences } from "../dependency/index.js";

/** Number of files written per transaction batch. */
export const BATCH_SIZE = 500;
/**
 * Upper bound on the buffered chunk content per batch, in UTF-16 units. The
 * batch can also fill on bytes well before {@link BATCH_SIZE} files when a repo
 * has data-heavy files (large JSON/locale files), keeping memory bounded
 * (plan §52). `content.length` approximates the string memory retained in the
 * batch more closely than UTF-8 byte length.
 */
export const BATCH_MAX_BYTES = 32 * 1024 * 1024;
/** Report scan progress every N files. */
export const PROGRESS_EVERY = 100;
/** "Scanning files" percent cap (parsing/symbols/deps phases own the rest). */
export const SCAN_PHASE_MAX_PERCENT = 50;
/** "Parsing source" is reported at its completion point in this task. */
export const PARSE_PHASE_PERCENT = 70;
/** "Building symbols" phase percent range (climbs as files are processed). */
export const SYMBOL_PHASE_START_PERCENT = 74;
export const SYMBOL_PHASE_END_PERCENT = 87;
/** "Building dependencies" phase percent range (graph, then references). */
export const DEPENDENCY_PHASE_START_PERCENT = 88;
export const DEPENDENCY_PHASE_END_PERCENT = 90;
/** Cap on collected per-file errors (keeps memory bounded on broken trees). */
export const MAX_ERRORS = 1000;
/** Text chunks per file: 200 lines, no overlap (documented in the report). */
export const LINES_PER_CHUNK = 200;

/** Index pipeline phases, in order (plan §12). */
export const INDEX_PHASES = [
  "Scanning files",
  "Parsing source",
  "Building symbols",
  "Building dependencies",
  "Finalising",
] as const;
export type IndexPhase = (typeof INDEX_PHASES)[number];
export type ProgressCallback = (phase: IndexPhase, percent: number) => void;

export interface ScanRepositoryOptions {
  repository: Repository;
  db: IndexDb;
  log: Logger;
  /** User custom ignore rules, applied after repository `.gitignore` files. */
  extraPatterns?: readonly string[];
  /**
   * Bytes of buffered chunk content that trigger a batch flush (default
   * {@link BATCH_MAX_BYTES}); tests pass a tiny value to exercise the byte path.
   */
  batchMaxBytes?: number;
  onProgress: ProgressCallback;
}

export interface ScanError {
  path: string;
  message: string;
}

export interface ScanSummary {
  /** Files written to the `files` table. */
  filesIndexed: number;
  /** Ignored, symlinked, non-file, or failed entries. */
  filesSkipped: number;
  /** Total bytes of the files written to the index. */
  bytesIndexed: number;
  durationMs: number;
  errors: ScanError[];
  /**
   * The `.gitignore` rules discovered during the walk (closest-wins order),
   * surfaced so the incremental watcher can honor the same rules the scan did.
   */
  gitignoreRules: GitignoreRule[];
  /** Number of transaction batches flushed (count + byte triggers + final). */
  batchFlushes: number;
  /** Symbols stored by the "Building symbols" pass (0 when grammars unavailable). */
  symbolsExtracted: number;
  /** Import statements stored by the "Building symbols" pass. */
  importsExtracted: number;
  /** Dependency edges stored by the "Building dependencies" phase. */
  dependenciesExtracted: number;
  /** Symbol-reference rows stored by the "Building dependencies" phase. */
  symbolReferencesExtracted: number;
}

/** Result of reading + classifying a single file, shared with the watcher. */
export type IndexFileResult =
  | { ok: true; record: FileRecord; chunks: Chunk[] }
  | { ok: false; message: string };

export interface FileIndexMeta {
  record: FileRecord;
  chunks: Chunk[];
}

/** Splits text into bounded line chunks (no overlap, no empty-chunk for ""). */
export function chunkText(content: string, linesPerChunk: number = LINES_PER_CHUNK): string[] {
  if (content === "") return [];
  const lines = content.split("\n");
  if (lines.length <= linesPerChunk) return [content];
  const chunks: string[] = [];
  for (let i = 0; i < lines.length; i += linesPerChunk) {
    chunks.push(lines.slice(i, i + linesPerChunk).join("\n"));
  }
  return chunks;
}

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Reads up to `n` bytes from the start of a file without loading the whole file. */
async function readFirstBytes(absPath: string, n: number): Promise<Buffer> {
  const handle = await open(absPath, "r");
  try {
    const buf = Buffer.allocUnsafe(n);
    const { bytesRead } = await handle.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Streams a file through sha-256 in 64 KiB chunks (bounded memory). */
function hashFileStream(absPath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(absPath, { highWaterMark: 64 * 1024 });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * Stats + classifies + hashes + chunks one file. Reused by the scanner (full
 * index) and the watcher (incremental updates) so both stay consistent.
 */
export async function indexFile(absPath: string, relPath: string): Promise<IndexFileResult> {
  let st;
  try {
    st = await stat(absPath);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  if (!st.isFile()) return { ok: false, message: "not a regular file" };

  let sample: Buffer | null = null;
  let content: Buffer | null = null;
  if (st.size <= BINARY_SNIFF_BYTES) {
    try {
      content = await readFile(absPath);
      sample = content;
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  } else {
    try {
      sample = await readFirstBytes(absPath, BINARY_SNIFF_BYTES);
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }

  const cls = classifyFile(relPath, { size: st.size, sample: sample ?? undefined });
  let hash: string;
  try {
    if (content !== null) {
      hash = sha256Hex(content);
    } else if (cls.isBinary || st.size > MAX_INDEX_BYTES) {
      hash = await hashFileStream(absPath);
    } else {
      content = await readFile(absPath);
      hash = sha256Hex(content);
    }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }

  const chunks: Chunk[] =
    cls.isBinary || content === null
      ? []
      : chunkText(content.toString("utf8")).map((text, chunkIndex) => ({ chunkIndex, content: text }));

  return {
    ok: true,
    record: {
      path: relPath,
      language: cls.language,
      classification: cls.classification,
      size: st.size,
      mtime: Math.round(st.mtimeMs),
      contentHash: hash,
      indexedAt: Date.now(),
    },
    chunks,
  };
}

/**
 * Tracks `.gitignore` rules discovered during the walk and rebuilds the ignore
 * matcher incrementally so the closest `.gitignore` wins.
 */
class GitignoreTracker {
  private readonly rules: { dir: string; patterns: string[] }[] = [];
  private cached: IgnoreMatcher | null = null;

  constructor(private readonly extraPatterns: readonly string[]) {}

  add(relDir: string, patterns: string[]): void {
    if (patterns.length === 0) return;
    this.rules.push({ dir: relDir, patterns });
    this.cached = null;
  }

  matcher(): IgnoreMatcher {
    if (this.cached === null) {
      this.cached = createGitignoreRuleMatcher(this.rules, this.extraPatterns);
    }
    return this.cached;
  }

  /** The discovered rules (a defensive copy), for the watcher's matcher. */
  snapshot(): GitignoreRule[] {
    return this.rules.map((r) => ({ dir: r.dir, patterns: [...r.patterns] }));
  }
}

interface BatchItem {
  record: FileRecord;
  chunks: Chunk[];
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Full index of a repository: clears the database, streams the tree, batches
 * inserts, reports pipeline progress, and returns a summary.
 */
export async function scanRepository(options: ScanRepositoryOptions): Promise<ScanSummary> {
  const { repository, db, log, onProgress } = options;
  const batchMaxBytes = options.batchMaxBytes ?? BATCH_MAX_BYTES;
  const started = Date.now();
  const root = repository.canonicalRootPath;
  const summary: ScanSummary = {
    filesIndexed: 0,
    filesSkipped: 0,
    bytesIndexed: 0,
    durationMs: 0,
    errors: [],
    gitignoreRules: [],
    batchFlushes: 0,
    symbolsExtracted: 0,
    importsExtracted: 0,
    dependenciesExtracted: 0,
    symbolReferencesExtracted: 0,
  };

  try {
    await stat(root);
  } catch {
    throw new Error(`repository root not accessible: ${root}`);
  }

  db.clearIndex();
  onProgress("Scanning files", 0);

  const tracker = new GitignoreTracker(options.extraPatterns ?? []);
  let matcher: IgnoreMatcher = tracker.matcher();

  let batch: BatchItem[] = [];
  let batchBytes = 0;
  let inserted = 0;
  let filesSeen = 0;

  const flushBatch = (): void => {
    if (batch.length === 0) return;
    db.withTransaction(() => {
      for (const item of batch) {
        const id = db.upsertFile(item.record);
        if (item.chunks.length > 0) db.insertChunks(id, item.record.path, item.chunks);
      }
    });
    inserted += batch.length;
    summary.batchFlushes += 1;
    batch = [];
    batchBytes = 0;
  };

  const maybeProgress = (): void => {
    if (filesSeen % PROGRESS_EVERY === 0) {
      const percent = Math.min(SCAN_PHASE_MAX_PERCENT, Math.floor(filesSeen / 200));
      onProgress("Scanning files", percent);
    }
  };

  const recordError = (relPath: string, message: string): void => {
    if (summary.errors.length < MAX_ERRORS) summary.errors.push({ path: relPath, message });
    summary.filesSkipped += 1;
  };

  async function processFile(absPath: string, relPath: string): Promise<void> {
    const result = await indexFile(absPath, relPath);
    if (!result.ok) {
      recordError(relPath, result.message);
      return;
    }
    batch.push({ record: result.record, chunks: result.chunks });
    batchBytes += result.chunks.reduce((n, c) => n + c.content.length, 0);
    summary.bytesIndexed += result.record.size;
    filesSeen += 1;
    if (batch.length >= BATCH_SIZE || batchBytes >= batchMaxBytes) flushBatch();
    maybeProgress();
  }

  async function walk(dirAbs: string, dirRel: string): Promise<void> {
    // A `.gitignore` in this directory applies to everything beneath it.
    const patterns = loadGitignorePatterns(join(dirAbs, ".gitignore"));
    if (patterns.length > 0) {
      tracker.add(dirRel, patterns);
      matcher = tracker.matcher();
    }

    let entries;
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch (err) {
      recordError(dirRel === "" ? "/" : dirRel, errMessage(err));
      return;
    }

    for (const entry of entries) {
      const name = entry.name;
      if (name === ".git") continue; // belt-and-suspenders; also in DEFAULT_IGNORE_PATTERNS
      const rel = dirRel === "" ? name : `${dirRel}/${name}`;

      if (entry.isSymbolicLink()) {
        // Sandbox §7: never follow symlinks (dir or file) — skip silently.
        summary.filesSkipped += 1;
        continue;
      }
      if (entry.isDirectory()) {
        if (matcher.isIgnored(rel, true)) {
          summary.filesSkipped += 1;
          continue;
        }
        await walk(join(dirAbs, name), rel);
      } else if (entry.isFile()) {
        if (matcher.isIgnored(rel, false)) {
          summary.filesSkipped += 1;
          continue;
        }
        await processFile(join(dirAbs, name), rel);
      } else {
        // Sockets, FIFOs, device nodes — not indexable.
        summary.filesSkipped += 1;
      }
    }
  }

  try {
    await walk(root, "");
    flushBatch();
  } catch (err) {
    db.setMetadata("last_error", errMessage(err));
    throw err;
  }

  // The streaming pass above fused discovery + classification + chunking +
  // insertion, so "Parsing source" is reported at its completion point.
  onProgress("Parsing source", PARSE_PHASE_PERCENT);

  // === "Building symbols" (tree-sitter pass, plan §15/§16) ===================
  // Pages over every indexed file, skips unsupported/oversized/binary files,
  // extracts symbols + imports, and batch-stores them. Best-effort: a file that
  // fails extraction is skipped; a missing grammar just yields zero symbols.
  // Progress climbs the phase's percent range as files are processed.
  onProgress("Building symbols", SYMBOL_PHASE_START_PERCENT);
  const symbolPass = await runSymbolPass({
    db,
    total: inserted,
    onProgress: (fraction) =>
      onProgress(
        "Building symbols",
        SYMBOL_PHASE_START_PERCENT +
          Math.floor(fraction * (SYMBOL_PHASE_END_PERCENT - SYMBOL_PHASE_START_PERCENT)),
      ),
  });
  summary.symbolsExtracted = symbolPass.symbolsExtracted;
  summary.importsExtracted = symbolPass.importsExtracted;
  log.info("symbol pass complete", {
    repository: repository.id,
    filesProcessed: symbolPass.filesProcessed,
    filesSkipped: symbolPass.filesSkipped,
    symbolsExtracted: summary.symbolsExtracted,
    importsExtracted: summary.importsExtracted,
  });

  // === "Building dependencies" (graph + references, plan §16/§23) ============
  // Two bounded sub-passes climb the phase's percent range: the dependency
  // graph is derived from the stored resolved imports, then the lightweight
  // symbol-reference indexer name-matches every file against all symbols. Both
  // are best-effort/approximate by design (see the dependency module docs).
  const dependencyPhaseSpan = DEPENDENCY_PHASE_END_PERCENT - DEPENDENCY_PHASE_START_PERCENT;
  const graphHalf = Math.max(1, Math.floor(dependencyPhaseSpan / 2));
  const graph = buildDependencyGraph({
    db,
    total: inserted,
    onProgress: (fraction) =>
      onProgress(
        "Building dependencies",
        DEPENDENCY_PHASE_START_PERCENT + Math.floor(fraction * graphHalf),
      ),
  });
  const refs = populateSymbolReferences({
    db,
    total: inserted,
    onProgress: (fraction) =>
      onProgress(
        "Building dependencies",
        DEPENDENCY_PHASE_START_PERCENT + graphHalf + Math.floor(fraction * (dependencyPhaseSpan - graphHalf)),
      ),
  });
  const cycles = findCycles(db);
  summary.dependenciesExtracted = graph.edges;
  summary.symbolReferencesExtracted = refs.references;
  db.setMetadata("dependency_count", String(graph.edges));
  db.setMetadata("symbol_reference_count", String(refs.references));
  db.setMetadata("cycle_count", String(cycles.length));
  log.info("dependency pass complete", {
    repository: repository.id,
    edges: graph.edges,
    filesWithEdges: graph.filesProcessed,
    symbolReferences: refs.references,
    cycles: cycles.length,
  });

  // Finalise: persist counts + timing metadata.
  onProgress("Finalising", 90);
  summary.filesIndexed = inserted;
  summary.durationMs = Date.now() - started;
  summary.gitignoreRules = tracker.snapshot();
  db.setMetadata("schema_version", String(SCHEMA_VERSION));
  db.setMetadata("last_full_index_at", new Date().toISOString());
  db.setMetadata("index_duration_ms", String(summary.durationMs));
  db.setMetadata("file_count", String(summary.filesIndexed));
  db.setMetadata("symbol_count", String(summary.symbolsExtracted));
  db.setMetadata("import_count", String(summary.importsExtracted));
  db.setMetadata("bytes_indexed", String(summary.bytesIndexed));
  onProgress("Finalising", 100);

  log.info("index scan complete", {
    repository: repository.id,
    filesIndexed: summary.filesIndexed,
    filesSkipped: summary.filesSkipped,
    bytesIndexed: summary.bytesIndexed,
    durationMs: summary.durationMs,
    errors: summary.errors.length,
  });

  return summary;
}
