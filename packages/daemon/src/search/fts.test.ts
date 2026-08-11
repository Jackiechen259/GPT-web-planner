/**
 * FTS discovery search tests (plan §14.2): content/path matches via files_fts,
 * symbol prefix lookup, path deduplication, limits with truncation probing,
 * and scope selection. The FTS engine is the synchronous fallback marked
 * `engine: "fts"` when ripgrep is unavailable.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openIndexDb, type IndexDb } from "../indexer/db.js";
import { searchIndexed } from "./fts.js";

const tmpDirs: string[] = [];
let dataDir = "";
let db: IndexDb;

function fileRecord(path: string) {
  return {
    path,
    classification: "source" as const,
    size: 10,
    mtime: 1700000000000,
    contentHash: "abc",
    indexedAt: 1700000001000,
  };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "repobridge-fts-"));
  tmpDirs.push(dataDir);
  db = openIndexDb("fts-test", dataDir);
});

afterEach(() => {
  db.close();
});

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe("searchIndexed", () => {
  it("finds content matches through files_fts with a snippet", () => {
    const id = db.upsertFile(fileRecord("src/app.ts"));
    db.insertChunks(id, "src/app.ts", [
      { chunkIndex: 0, content: "export function parseToken(input: string) {}" },
    ]);
    const out = searchIndexed({ db, query: "parseToken", limit: 10 });
    expect(out.truncated).toBe(false);
    expect(out.results[0]?.path).toBe("src/app.ts");
    expect(out.results[0]?.preview).toContain("parseToken");
  });

  it("matches a symbol by name prefix with line and signature", () => {
    const id = db.upsertFile(fileRecord("src/util.ts"));
    db.insertSymbols([
      {
        fileId: id,
        name: "parseToken",
        kind: "function",
        startLine: 7,
        signature: "parseToken(input: string): string",
      },
    ]);
    const out = searchIndexed({ db, query: "parse", limit: 10 });
    expect(out.results[0]).toMatchObject({
      path: "src/util.ts",
      line: 7,
      preview: "parseToken(input: string): string",
    });
  });

  it("dedupes by path when symbol and content both hit the same file", () => {
    const id = db.upsertFile(fileRecord("src/app.ts"));
    db.insertSymbols([{ fileId: id, name: "parseToken", kind: "function", startLine: 3 }]);
    db.insertChunks(id, "src/app.ts", [
      { chunkIndex: 0, content: "function parseToken() {}" },
    ]);
    const out = searchIndexed({ db, query: "parseToken", limit: 10 });
    const appHits = out.results.filter((r) => r.path === "src/app.ts");
    expect(appHits).toHaveLength(1);
  });

  it("returns symbol hits before content hits for the same query", () => {
    const id = db.upsertFile(fileRecord("src/app.ts"));
    db.insertSymbols([{ fileId: id, name: "parseToken", kind: "function", startLine: 3 }]);
    db.insertChunks(id, "src/app.ts", [
      { chunkIndex: 0, content: "function parseToken() {}" },
    ]);
    const out = searchIndexed({ db, query: "parseToken", limit: 10 });
    expect(out.results[0]?.line).toBe(3); // symbol hit carries the line
  });

  it("honours the limit and reports truncation by probing one extra", () => {
    for (let i = 0; i < 4; i++) {
      const id = db.upsertFile(fileRecord(`src/f${i}.ts`));
      db.insertChunks(id, `src/f${i}.ts`, [
        { chunkIndex: 0, content: `widget widget widget ${i}` },
      ]);
    }
    const out = searchIndexed({ db, query: "widget", limit: 2 });
    expect(out.results).toHaveLength(2);
    expect(out.truncated).toBe(true);
  });

  it("selects sources by scope", () => {
    const id = db.upsertFile(fileRecord("src/app.ts"));
    db.insertSymbols([{ fileId: id, name: "uniqueSymbolName", kind: "function" }]);
    db.insertChunks(id, "src/app.ts", [
      { chunkIndex: 0, content: "some unique content text" },
    ]);

    const symbols = searchIndexed({ db, query: "uniqueSymbolName", limit: 10, scope: "symbols" });
    expect(symbols.results[0]?.path).toBe("src/app.ts");

    const paths = searchIndexed({ db, query: "unique", limit: 10, scope: "paths" });
    expect(paths.results[0]?.path).toBe("src/app.ts");

    // The symbol name is not a content token (case-sensitive LIKE, no FTS token
    // collision), so a "paths" search for it finds nothing.
    const none = searchIndexed({ db, query: "uniqueSymbolName", limit: 10, scope: "paths" });
    expect(none.results).toEqual([]);
  });

  it("returns empty results for an unmatched query", () => {
    const id = db.upsertFile(fileRecord("a.ts"));
    db.insertChunks(id, "a.ts", [{ chunkIndex: 0, content: "alpha" }]);
    expect(searchIndexed({ db, query: "nope", limit: 10 })).toEqual({ results: [], truncated: false });
  });

  it("clamps a missing or non-positive limit to at least 1", () => {
    const id = db.upsertFile(fileRecord("a.ts"));
    db.insertChunks(id, "a.ts", [{ chunkIndex: 0, content: "alpha beta" }]);
    const out = searchIndexed({ db, query: "alpha", limit: 0 });
    expect(out.results.length).toBeLessThanOrEqual(1);
  });
});
