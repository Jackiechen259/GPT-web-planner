/**
 * Dependency graph tests (plan §16, §63): a full scan of a small fixture
 * produces correct, deduped `dependencies` rows with the resolved/external/
 * unresolved distinction intact; the graph builder dedupes multi-line imports;
 * per-file updates replace outgoing edges without stale rows; and
 * `extractAndStoreDependencies` / `getDependencyStats` behave per contract.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { Repository } from "@repobridge/shared";
import { createLogger, type Logger } from "../logging/index.js";
import { openIndexDb, pathId, type IndexDb, type FileRecord } from "../indexer/db.js";
import { scanRepository } from "../indexer/scanner.js";
import {
  buildDependencyGraph,
  classifyImport,
  getImportClassification,
  updateFileDependencies,
} from "./graph.js";
import { extractAndStoreDependencies, getDependencyStats } from "./index.js";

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
    id: "graph-repo",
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

function fileRecord(path: string): FileRecord {
  return {
    path,
    classification: "source",
    size: 10,
    mtime: 1700000000000,
    contentHash: "abc123",
    indexedAt: 1700000001000,
  };
}

/** Reads the `dependencies` table joined to paths, ordered deterministically. */
function readEdges(db: IndexDb): { source: string; target: string; kind: string }[] {
  const raw = new Database(db.path, { readonly: true });
  try {
    return raw
      .query(
        `SELECT s.path AS source, t.path AS target, d.kind AS kind
         FROM dependencies d
         JOIN files s ON s.id = d.source_file_id
         JOIN files t ON t.id = d.target_file_id
         ORDER BY source, target`,
      )
      .all() as { source: string; target: string; kind: string }[];
  } finally {
    raw.close();
  }
}

beforeEach(() => {
  dataDir = makeTmpDir("repobridge-graph-");
  repoRoot = makeTmpDir("repobridge-fixture-");
});

afterAll(() => {
  cleanup();
});

function writeFixture(): void {
  mkdirSync(join(repoRoot, "src"), { recursive: true });
  writeFileSync(
    join(repoRoot, "src", "app.ts"),
    [
      `import { z } from "zod";`,
      `import { helper } from "./helper";`,
      `import { helperAgain } from "./helper";`,
      `import { ghost } from "./missing";`,
      ``,
      `export function run(): number {`,
      `  return helper(z) + helperAgain() + ghost;`,
      `}`,
      ``,
    ].join("\n"),
    "utf8",
  );
  writeFileSync(join(repoRoot, "src", "helper.ts"), `import { util } from "./util";\nexport function helper(x: unknown): unknown {\n  return util(x);\n}\n`, "utf8");
  writeFileSync(join(repoRoot, "src", "util.ts"), `export function util(x: unknown): unknown {\n  return x;\n}\n`, "utf8");
  writeFileSync(join(repoRoot, "README.md"), "# Fixture\n", "utf8");
}

describe("scan → dependency graph", () => {
  it("stores deduped edges only for resolved local imports", async () => {
    writeFixture();
    const db = openIndexDb("graph-repo", dataDir);
    try {
      const summary = await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });

      expect(summary.dependenciesExtracted).toBeGreaterThan(0);
      expect(db.getStats().dependencies).toBe(summary.dependenciesExtracted);

      const edges = readEdges(db);
      // Two `./helper` imports collapse to one edge via UNIQUE(source, target).
      expect(edges.filter((e) => e.source === "src/app.ts")).toEqual([
        { source: "src/app.ts", target: "src/helper.ts", kind: "esm" },
      ]);
      expect(edges).toContainEqual({ source: "src/helper.ts", target: "src/util.ts", kind: "esm" });
      // No edge for the unresolved `./missing` or the external `zod`.
      expect(edges.some((e) => e.target === "src/missing.ts")).toBe(false);
      expect(edges.some((e) => e.source === "src/app.ts" && e.target === "src/app.ts")).toBe(false);
      expect(edges).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("classifies each import as resolved / external / unresolved", async () => {
    writeFixture();
    const db = openIndexDb("graph-repo", dataDir);
    try {
      await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });
      const app = db.getFileByPath("src/app.ts");
      const helper = db.getFileByPath("src/helper.ts");
      expect(app).not.toBeNull();
      expect(helper).not.toBeNull();
      if (app === null || helper === null) return;

      // Two ./helper statements resolve; `zod` is external; `./missing` unresolved.
      expect(getImportClassification(db, app.id)).toEqual({
        resolved: 2,
        external: 1,
        unresolved: 1,
        total: 4,
      });
      expect(getImportClassification(db, helper.id)).toEqual({
        resolved: 1,
        external: 0,
        unresolved: 0,
        total: 1,
      });
    } finally {
      db.close();
    }
  });

  it("getDependencyStats reads live edge count + cached cycle count", async () => {
    writeFixture();
    const db = openIndexDb("graph-repo", dataDir);
    try {
      await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });
      const before = getDependencyStats(db);
      expect(before.edges).toBe(2);
      expect(before.cycles).toBe(0);

      db.setMetadata("cycle_count", "3");
      expect(getDependencyStats(db).cycles).toBe(3);
    } finally {
      db.close();
    }
  });
});

describe("graph builder (direct DB)", () => {
  it("dedupes multi-line imports and leaves external/unresolved out of edges", () => {
    const db = openIndexDb("graph-repo", dataDir);
    try {
      const a = db.upsertFile(fileRecord("a.ts"));
      const b = db.upsertFile(fileRecord("b.ts"));
      db.insertImports([
        { sourceFileId: a, target: "./b", resolvedFileId: b, importKind: "esm", line: 1 },
        { sourceFileId: a, target: "./b", resolvedFileId: b, importKind: "esm", line: 3 },
        { sourceFileId: a, target: "./missing", importKind: "esm", line: 4 },
        { sourceFileId: a, target: "react", importKind: "esm", line: 5 },
      ]);

      const summary = buildDependencyGraph({ db });
      expect(summary).toMatchObject({ edges: 1, filesProcessed: 1, resolvedImports: 1 });
      expect(readEdges(db)).toEqual([{ source: "a.ts", target: "b.ts", kind: "esm" }]);

      // Classification counts import STATEMENTS (not deduped edges).
      expect(getImportClassification(db, a)).toEqual({
        resolved: 2,
        external: 1,
        unresolved: 1,
        total: 4,
      });
    } finally {
      db.close();
    }
  });

  it("classifyImport follows the resolved/external/unresolved contract", () => {
    const b = pathId("b.ts");
    expect(classifyImport({ target: "./b", resolvedFileId: b, importKind: "esm" })).toBe("resolved");
    expect(classifyImport({ target: "react", importKind: "esm" })).toBe("external");
    expect(classifyImport({ target: "./missing", importKind: "esm" })).toBe("unresolved");
    expect(classifyImport({ target: ".local", importKind: "python" })).toBe("unresolved");
    expect(classifyImport({ target: "crate::missing", importKind: "rust" })).toBe("unresolved");
    expect(classifyImport({ target: "os", importKind: "python" })).toBe("external");
    expect(classifyImport({ target: "github.com/foo/bar", importKind: "go" })).toBe("external");
    expect(classifyImport({ target: "com.example.Widget", importKind: "java" })).toBe("external");
  });

  it("updateFileDependencies replaces a file's outgoing edges without stale rows", () => {
    const db = openIndexDb("graph-repo", dataDir);
    try {
      const a = db.upsertFile(fileRecord("a.ts"));
      const b = db.upsertFile(fileRecord("b.ts"));
      const c = db.upsertFile(fileRecord("c.ts"));
      db.insertImports([
        { sourceFileId: a, target: "./b", resolvedFileId: b, importKind: "esm" },
        { sourceFileId: a, target: "./c", resolvedFileId: c, importKind: "esm" },
      ]);
      buildDependencyGraph({ db });
      expect(readEdges(db)).toHaveLength(2);

      // a now imports only ./b — the ./c edge must be replaced, not added to.
      db.replaceFileSymbols(a, [], [{ sourceFileId: a, target: "./b", resolvedFileId: b, importKind: "esm" }]);
      const written = updateFileDependencies(db, a);
      expect(written).toBe(1);
      expect(readEdges(db).filter((e) => e.source === "a.ts").map((e) => e.target)).toEqual(["b.ts"]);
    } finally {
      db.close();
    }
  });

  it("extractAndStoreDependencies updates edges from freshly extracted imports", () => {
    const db = openIndexDb("graph-repo", dataDir);
    try {
      db.upsertFile(fileRecord("a.ts"));
      db.upsertFile(fileRecord("b.ts"));
      db.upsertFile(fileRecord("c.ts"));

      const first = extractAndStoreDependencies({
        db,
        fileRecord: db.getFileByPath("a.ts") ?? fileRecord("a.ts"),
        imports: [{ target: "./b", kind: "esm", line: 1 }],
      });
      expect(first).toMatchObject({ ok: true, edges: 1 });
      expect(readEdges(db)).toEqual([{ source: "a.ts", target: "b.ts", kind: "esm" }]);

      // Unknown file → ok:false, nothing written.
      const missing = extractAndStoreDependencies({
        db,
        fileRecord: fileRecord("nope.ts"),
        imports: [{ target: "./b", kind: "esm", line: 1 }],
      });
      expect(missing).toEqual({ ok: false, edges: 0 });

      // Removing all imports removes all outgoing edges.
      const cleared = extractAndStoreDependencies({
        db,
        fileRecord: db.getFileByPath("a.ts") ?? fileRecord("a.ts"),
        imports: [],
      });
      expect(cleared).toEqual({ ok: true, edges: 0 });
      expect(readEdges(db)).toEqual([]);
    } finally {
      db.close();
    }
  });
});
