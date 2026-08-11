/**
 * Symbol-reference tests (plan §23, §63): a full scan populates the reference
 * index, findReferences returns index-backed hits (approximate: false) where
 * available, falls back to exact textual search labeled approximate, honors
 * maxResults + truncation and the per-path filter, and supports substring
 * symbol matching via exactFirst: false.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Repository } from "@repobridge/shared";
import { createLogger, type Logger } from "../logging/index.js";
import { openIndexDb } from "../indexer/db.js";
import { scanRepository } from "../indexer/scanner.js";
import { findReferences, populateSymbolReferences } from "./references.js";

const tmpDirs: string[] = [];
let dataDir = "";
let repoRoot = "";

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function cleanup(): void {
  for (const dir of tmpDirs) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        Bun.sleepSync(50);
      }
    }
  }
}

function logger(): Logger {
  return createLogger({ level: "error", console: false });
}

function repo(repoRootPath: string): Repository {
  return {
    id: "refs-repo",
    name: "fixture",
    rootPath: repoRootPath,
    canonicalRootPath: repoRootPath,
    enabled: true,
    mcpEnabled: false,
    indexStatus: "not_indexed",
    fileCount: 0,
    symbolCount: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

beforeEach(() => {
  dataDir = makeTmpDir("repobridge-refs-");
  repoRoot = makeTmpDir("repobridge-fixture-");
});

afterAll(() => {
  cleanup();
});

/** `foo` declared in a.ts and used in b.ts; `widget` appears only in a text file. */
function writeFixture(): void {
  mkdirSync(join(repoRoot, "src"), { recursive: true });
  writeFileSync(join(repoRoot, "src", "a.ts"), `export function foo(x: number): number {\n  return x * 2;\n}\n`, "utf8");
  writeFileSync(
    join(repoRoot, "src", "b.ts"),
    `import { foo } from "./a";\nexport function run(): number {\n  return foo(21);\n}\n`,
    "utf8",
  );
  writeFileSync(join(repoRoot, "src", "notes.txt"), `The widget rig is off today.\n`, "utf8");
}

describe("findReferences — indexed", () => {
  it("returns index-backed hits (approximate: false) with a source preview", async () => {
    writeFixture();
    const db = openIndexDb("refs-repo", dataDir);
    try {
      const summary = await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });
      expect(summary.symbolReferencesExtracted).toBeGreaterThan(0);
      expect(db.getStats().symbolReferences).toBe(summary.symbolReferencesExtracted);

      const refs = findReferences({ db, symbolQuery: "foo" });
      expect(refs.total).toBeGreaterThan(0);
      const hit = refs.results.find((r) => r.path === "src/b.ts");
      expect(hit).toBeDefined();
      expect(hit?.approximate).toBe(false);
      expect(hit?.line).toBeDefined();
      expect(hit?.preview).toContain("foo");
    } finally {
      db.close();
    }
  });

  it("honors the per-path filter", async () => {
    writeFixture();
    const db = openIndexDb("refs-repo", dataDir);
    try {
      await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });
      const refs = findReferences({ db, symbolQuery: "foo", path: "src/b.ts" });
      expect(refs.total).toBeGreaterThan(0);
      expect(refs.results.every((r) => r.path === "src/b.ts")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("path filter is boundary-correct (no sibling-prefix matches)", async () => {
    mkdirSync(join(repoRoot, "src", "b"), { recursive: true });
    writeFileSync(join(repoRoot, "src", "a.ts"), `export function foo(): void {}\n`, "utf8");
    writeFileSync(join(repoRoot, "src", "backup.ts"), `import { foo } from "./a";\nfoo();\n`, "utf8");
    writeFileSync(join(repoRoot, "src", "b", "c.ts"), `import { foo } from "../a";\nfoo();\n`, "utf8");
    const db = openIndexDb("refs-repo", dataDir);
    try {
      await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });
      // `src/b` is a directory; `src/backup.ts` shares the `src/b` TEXT prefix
      // but lives outside the directory and must not match the indexed filter.
      const refs = findReferences({ db, symbolQuery: "foo", path: "src/b" });
      expect(refs.total).toBeGreaterThan(0);
      expect(refs.results.some((r) => r.path === "src/b/c.ts")).toBe(true);
      expect(refs.results.some((r) => r.path === "src/backup.ts")).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("findReferences — fallback", () => {
  it("falls back to exact textual search labeled approximate when no indexed refs", async () => {
    writeFixture();
    const db = openIndexDb("refs-repo", dataDir);
    try {
      await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });

      // `widget` is real source text but never a declared symbol → no indexed
      // refs, so the FTS fallback returns the textual hit marked approximate.
      const refs = findReferences({ db, symbolQuery: "widget" });
      expect(refs.total).toBeGreaterThan(0);
      expect(refs.results.every((r) => r.approximate)).toBe(true);
      expect(refs.results.some((r) => r.path === "src/notes.txt")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("returns an empty result for a query that matches nothing", async () => {
    writeFixture();
    const db = openIndexDb("refs-repo", dataDir);
    try {
      await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });
      const refs = findReferences({ db, symbolQuery: "zzzz_no_such_token_zzzz" });
      expect(refs).toEqual({ results: [], total: 0, truncated: false });
      expect(findReferences({ db, symbolQuery: "   " })).toEqual({ results: [], total: 0, truncated: false });
    } finally {
      db.close();
    }
  });
});

describe("findReferences — budgets + matching", () => {
  /** `shared` declared in lib.ts, referenced from `count` files. */
  function writeSharedFixture(count: number): void {
    mkdirSync(join(repoRoot, "src"), { recursive: true });
    writeFileSync(join(repoRoot, "src", "lib.ts"), `export function shared(): void {}\n`, "utf8");
    for (let i = 0; i < count; i += 1) {
      writeFileSync(
        join(repoRoot, "src", `use${i}.ts`),
        `import { shared } from "./lib";\nshared();\n`,
        "utf8",
      );
    }
  }

  it("caps results at maxResults with truncation metadata", async () => {
    writeSharedFixture(5);
    const db = openIndexDb("refs-repo", dataDir);
    try {
      await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });

      const all = findReferences({ db, symbolQuery: "shared" });
      expect(all.total).toBeGreaterThan(3);

      const capped = findReferences({ db, symbolQuery: "shared", maxResults: 3 });
      expect(capped.total).toBe(3);
      expect(capped.truncated).toBe(true);
    } finally {
      db.close();
    }
  });

  it("supports substring symbol matching with exactFirst: false", async () => {
    writeSharedFixture(1);
    const db = openIndexDb("refs-repo", dataDir);
    try {
      await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });

      // "shar" is not a declared symbol → exact lookup falls through to FTS.
      const exact = findReferences({ db, symbolQuery: "shar" });
      expect(exact.results.some((r) => r.approximate)).toBe(true);

      // exactFirst: false matches the `shared` symbol by substring (indexed).
      const sub = findReferences({ db, symbolQuery: "shar", exactFirst: false });
      expect(sub.total).toBeGreaterThan(0);
      expect(sub.results.every((r) => r.approximate === false)).toBe(true);
      expect(sub.results.some((r) => r.path === "src/use0.ts")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("accepts an injected exact-textual search for the fallback", async () => {
    writeFixture();
    const db = openIndexDb("refs-repo", dataDir);
    try {
      await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });

      // `widget` has no indexed refs, so the fallback runs with the injectable.
      const refs = findReferences({
        db,
        symbolQuery: "widget",
        textSearch: () => [{ path: "src/fake.ts", line: 7, preview: "const widget = 1;" }],
      });
      expect(refs.results).toContainEqual({
        path: "src/fake.ts",
        line: 7,
        preview: "const widget = 1;",
        approximate: true,
      });
    } finally {
      db.close();
    }
  });
});

describe("populateSymbolReferences", () => {
  it("records references only to symbols declared in other files", async () => {
    const db = openIndexDb("refs-repo", dataDir);
    try {
      const a = db.upsertFile({
        path: "a.ts",
        language: "typescript",
        classification: "source",
        size: 10,
        mtime: 1,
        contentHash: "h",
        indexedAt: 1,
      });
      const b = db.upsertFile({
        path: "b.ts",
        language: "typescript",
        classification: "source",
        size: 10,
        mtime: 1,
        contentHash: "h",
        indexedAt: 1,
      });
      // a declares `alpha`; b's source references it on two lines.
      db.insertSymbols([{ fileId: a, name: "alpha", kind: "function", startLine: 1 }]);
      db.insertChunks(a, "a.ts", [{ chunkIndex: 0, content: "export function alpha() {}\n" }]);
      db.insertChunks(b, "b.ts", [
        { chunkIndex: 0, content: "alpha();\nnotAlpha();\nalpha(2);\n" },
      ]);

      const summary = populateSymbolReferences({ db });
      expect(summary).toMatchObject({ filesScanned: 2, filesSkipped: 0 });
      expect(summary.references).toBe(2); // lines 1 and 3 in b.ts

      const refs = findReferences({ db, symbolQuery: "alpha" });
      expect(refs.results).toEqual([
        { path: "b.ts", line: 1, preview: "alpha();", approximate: false },
        { path: "b.ts", line: 3, preview: "alpha(2);", approximate: false },
      ]);
    } finally {
      db.close();
    }
  });
});
