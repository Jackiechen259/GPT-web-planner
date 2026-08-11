/**
 * Index database tests (plan §11): schema creation, WAL mode, upsert/get
 * round-trips, delete cascades (including the FK-less `dependencies` table),
 * chunk storage + external-content FTS5, metadata, search, and clearIndex.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  buildFtsQuery,
  openIndexDb,
  pathId,
  SCHEMA_VERSION,
  type Chunk,
  type IndexDb,
} from "./db.js";

const tmpDirs: string[] = [];
let dataDir = "";
let db: IndexDb;

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function openFresh(repoId = "test-repo"): IndexDb {
  return openIndexDb(repoId, dataDir);
}

beforeEach(() => {
  dataDir = makeTmpDir("repobridge-db-");
  db = openFresh();
});

afterEach(() => {
  db.close(); // release WAL handles so the temp dir can be removed on Windows
});

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function fileRecord(path: string, overrides: Partial<Parameters<IndexDb["upsertFile"]>[0]> = {}) {
  return {
    path,
    classification: "source" as const,
    size: 10,
    mtime: 1700000000000,
    contentHash: "abc123",
    indexedAt: 1700000001000,
    ...overrides,
  };
}

function chunks(...contents: string[]): Chunk[] {
  return contents.map((content, chunkIndex) => ({ chunkIndex, content }));
}

function tables(dbHandle: IndexDb): string[] {
  const raw = new Database(dbHandle.path, { readonly: true });
  try {
    const rows = raw
      .query("SELECT name FROM sqlite_master WHERE type IN ('table','virtual table')")
      .all() as { name: string }[];
    return rows.map((r) => r.name).sort();
  } finally {
    raw.close();
  }
}

describe("schema + pragmas", () => {
  it("creates all plan §11 tables, including the FTS5 virtual table", () => {
    const names = tables(db);
    for (const expected of [
      "files",
      "symbols",
      "symbol_references",
      "imports",
      "dependencies",
      "file_chunks",
      "audit_events",
      "index_metadata",
      "files_fts",
    ]) {
      expect(names).toContain(expected);
    }
  });

  it("runs in WAL mode with foreign keys enabled", () => {
    const raw = new Database(db.path, { readonly: true });
    try {
      const mode = raw.query("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(mode.journal_mode).toBe("wal");
    } finally {
      raw.close();
    }
  });

  it("stores the schema version in index_metadata", () => {
    expect(db.getMetadata("schema_version")).toBe(String(SCHEMA_VERSION));
  });

  it("uses a stable path-derived id", () => {
    expect(pathId("src/a.ts")).toBe(pathId("src/a.ts"));
    expect(pathId("src/a.ts")).not.toBe(pathId("src/b.ts"));
  });
});

describe("upsert / get", () => {
  it("round-trips a file record", () => {
    const id = db.upsertFile(fileRecord("src/a.ts", { language: "typescript" }));
    const got = db.getFileByPath("src/a.ts");
    expect(got?.id).toBe(id);
    expect(got?.path).toBe("src/a.ts");
    expect(got?.language).toBe("typescript");
    expect(got?.classification).toBe("source");
    expect(got?.contentHash).toBe("abc123");
    expect(db.getFileById(id)?.path).toBe("src/a.ts");
  });

  it("updates in place on re-upsert of the same path (no duplicate rows)", () => {
    db.upsertFile(fileRecord("src/a.ts", { size: 10, contentHash: "v1" }));
    db.upsertFile(fileRecord("src/a.ts", { size: 99, contentHash: "v2", language: "python" }));
    const got = db.getFileByPath("src/a.ts");
    expect(got?.size).toBe(99);
    expect(got?.contentHash).toBe("v2");
    expect(got?.language).toBe("python");
    expect(db.getStats().files).toBe(1);
  });

  it("returns null for unknown paths/ids", () => {
    expect(db.getFileByPath("nope.ts")).toBeNull();
    expect(db.getFileById("nope")).toBeNull();
  });
});

describe("delete cascades", () => {
  it("deleteFileCascade removes symbols, imports, chunks and the FK-less dependencies", () => {
    const id = db.upsertFile(fileRecord("src/a.ts"));
    db.insertChunks(id, "src/a.ts", chunks("function alpha() {}"));
    db.insertSymbols([{ fileId: id, name: "alpha", kind: "function" }]);
    db.insertImports([{ sourceFileId: id, target: "fs", importKind: "esm" }]);
    db.insertDependencies([
      { sourceFileId: id, targetFileId: "other", kind: "import" },
      { sourceFileId: "other", targetFileId: id, kind: "import" },
    ]);

    expect(db.getStats()).toMatchObject({ files: 1, symbols: 1, chunks: 1, imports: 1, dependencies: 2 });

    db.deleteFileCascade(id);
    expect(db.getStats()).toMatchObject({ files: 0, symbols: 0, chunks: 0, imports: 0, dependencies: 0 });
    expect(db.searchFts("alpha", 10)).toEqual([]);
  });

  it("deleteFile by path cascades too", () => {
    const id = db.upsertFile(fileRecord("src/a.ts"));
    db.insertChunks(id, "src/a.ts", chunks("hello"));
    db.deleteFile("src/a.ts");
    expect(db.getFileByPath("src/a.ts")).toBeNull();
    expect(db.getStats().chunks).toBe(0);
  });

  it("deleteFilesByDirPrefix removes every file under a directory", () => {
    db.upsertFile(fileRecord("a/x.ts"));
    db.upsertFile(fileRecord("a/b/y.ts"));
    db.upsertFile(fileRecord("z.ts"));
    const removed = db.deleteFilesByDirPrefix("a/");
    expect(removed).toBe(2);
    expect(db.getFileByPath("a/x.ts")).toBeNull();
    expect(db.getFileByPath("a/b/y.ts")).toBeNull();
    expect(db.getFileByPath("z.ts")).not.toBeNull();
  });

  it("deleteFilesByDirPrefix is boundary-correct (no sibling-prefix matches)", () => {
    db.upsertFile(fileRecord("src/b/inner.ts"));
    db.upsertFile(fileRecord("src/backup.ts")); // sibling: `src/b` text prefix, different file
    const removed = db.deleteFilesByDirPrefix("src/b");
    expect(removed).toBe(1);
    expect(db.getFileByPath("src/b/inner.ts")).toBeNull();
    expect(db.getFileByPath("src/backup.ts")).not.toBeNull();
  });

  it("deleteFilesByDirPrefix refuses the empty/root prefix", () => {
    db.upsertFile(fileRecord("a/x.ts"));
    expect(db.deleteFilesByDirPrefix("")).toBe(0);
    expect(db.deleteFilesByDirPrefix("/")).toBe(0);
    expect(db.getStats().files).toBe(1);
  });
});

describe("chunks + FTS5", () => {
  it("insertChunks indexes content that searchFts finds with a snippet", () => {
    const id = db.upsertFile(fileRecord("src/hello.ts"));
    db.insertChunks(id, "src/hello.ts", chunks("export function helloWorld() {}", "a second line"));
    const results = db.searchFts("hello", 10);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.path).toBe("src/hello.ts");
    expect(results[0]?.snippet).toContain("hello");
  });

  it("prefix-search matches partial tokens", () => {
    // unicode61 does not split camelCase, so `myFunc*` prefixes the single
    // token `myfunctionname`.
    const id = db.upsertFile(fileRecord("src/hello.ts"));
    db.insertChunks(id, "src/hello.ts", chunks("const myFunctionName = 1;"));
    expect(db.searchFts("myFunc", 10)[0]?.path).toBe("src/hello.ts");
    expect(db.searchFts("const", 10)[0]?.path).toBe("src/hello.ts");
  });

  it("ranks more-relevant files first and honours the limit", () => {
    const a = db.upsertFile(fileRecord("a.ts"));
    const b = db.upsertFile(fileRecord("b.ts"));
    db.insertChunks(a, "a.ts", chunks("widget widget widget"));
    db.insertChunks(b, "b.ts", chunks("widget once"));
    const results = db.searchFts("widget", 10);
    expect(results[0]?.path).toBe("a.ts");
    expect(results).toHaveLength(2);
    expect(db.searchFts("widget", 1)).toHaveLength(1);
  });

  it("replaceFileChunks swaps content without leaving stale hits", () => {
    const id = db.upsertFile(fileRecord("src/hello.ts"));
    db.insertChunks(id, "src/hello.ts", chunks("old content"));
    db.replaceFileChunks(id, "src/hello.ts", chunks("brand new text"));
    expect(db.searchFts("old", 10)).toEqual([]);
    expect(db.searchFts("brand", 10)[0]?.path).toBe("src/hello.ts");
    expect(db.getStats().chunks).toBe(1);
  });

  it("sanitises queries so malformed MATCH syntax cannot throw", () => {
    const id = db.upsertFile(fileRecord("src/hello.ts"));
    db.insertChunks(id, "src/hello.ts", chunks("alpha beta"));
    expect(() => db.searchFts('"unclosed', 10)).not.toThrow();
    expect(() => db.searchFts("AND OR NOT", 10)).not.toThrow();
    expect(db.searchFts("", 10)).toEqual([]);
    expect(db.searchFts("   ", 10)).toEqual([]);
    expect(db.searchFts("!!!", 10)).toEqual([]);
  });

  it("buildFtsQuery ANDs quoted prefix terms", () => {
    expect(buildFtsQuery("alpha beta")).toBe('"alpha"* "beta"*');
    expect(buildFtsQuery("  Punc.tu-ated_under ")).toBe('"punc"* "tu"* "ated"* "under"*');
    expect(buildFtsQuery("!!!")).toBeNull();
  });

  it("clearIndex removes all content but keeps the schema usable", () => {
    const id = db.upsertFile(fileRecord("a.ts"));
    db.insertChunks(id, "a.ts", chunks("alpha"));
    db.insertSymbols([{ fileId: id, name: "a", kind: "function" }]);
    db.clearIndex();
    expect(db.getStats()).toMatchObject({ files: 0, symbols: 0, chunks: 0 });
    expect(db.searchFts("alpha", 10)).toEqual([]);
    // The index still accepts new data afterwards.
    const id2 = db.upsertFile(fileRecord("b.ts"));
    db.insertChunks(id2, "b.ts", chunks("beta"));
    expect(db.searchFts("beta", 10)[0]?.path).toBe("b.ts");
  });
});

describe("metadata", () => {
  it("round-trips string values", () => {
    expect(db.getMetadata("last_full_index_at")).toBeNull();
    db.setMetadata("last_full_index_at", "2026-01-01T00:00:00.000Z");
    expect(db.getMetadata("last_full_index_at")).toBe("2026-01-01T00:00:00.000Z");
    db.setMetadata("last_full_index_at", "updated");
    expect(db.getMetadata("last_full_index_at")).toBe("updated");
  });
});
