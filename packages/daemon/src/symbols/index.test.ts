/**
 * Symbol/import indexer integration tests (plan §15/§16, §63): a full scan of a
 * small fixture repo populates the `symbols` and `imports` tables, local
 * imports resolve to indexed files, `getSymbolsForFile` / `findSymbol` answer
 * the plan §21/§22 queries, and re-extraction never duplicates rows.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createLogger, type Logger } from "../logging/index.js";
import { openIndexDb, pathId } from "../indexer/db.js";
import { scanRepository } from "../indexer/scanner.js";
import { extractAndStoreSymbols, findSymbol, getSymbolsForFile } from "./index.js";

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

function repo(repoRootPath: string) {
  return {
    id: "symbols-repo",
    name: "fixture",
    rootPath: repoRootPath,
    canonicalRootPath: repoRootPath,
    enabled: true,
    mcpEnabled: false,
    indexStatus: "not_indexed" as const,
    fileCount: 0,
    symbolCount: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function writeFixture(): void {
  mkdirSync(join(repoRoot, "src"), { recursive: true });
  writeFileSync(
    join(repoRoot, "src", "app.ts"),
    [
      `import { z } from "zod";`,
      `import { helper } from "./helper";`,
      ``,
      `export class App {`,
      `  run(input: unknown): string {`,
      `    return helper(z.string().parse(input));`,
      `  }`,
      `}`,
      ``,
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(repoRoot, "src", "helper.ts"),
    `export function helper(x: unknown): string {\n  return String(x);\n}\n`,
    "utf8",
  );
  writeFileSync(
    join(repoRoot, "app.py"),
    [
      `import os`,
      `from pathlib import Path`,
      `def main():`,
      `    return Path(".")`,
      ``,
    ].join("\n"),
    "utf8",
  );
  writeFileSync(join(repoRoot, "README.md"), "# Fixture\n", "utf8");
}

beforeEach(() => {
  dataDir = makeTmpDir("repobridge-syms-");
  repoRoot = makeTmpDir("repobridge-fixture-");
});

afterAll(() => {
  cleanup();
});

describe("scan → symbols/imports", () => {
  it("stores extracted symbols and imports for every eligible file", async () => {
    writeFixture();
    const db = openIndexDb("symbols-repo", dataDir);
    try {
      const summary = await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });

      expect(summary.symbolsExtracted).toBeGreaterThan(0);
      expect(summary.importsExtracted).toBeGreaterThan(0);
      expect(db.getMetadata("symbol_count")).toBe(String(summary.symbolsExtracted));
      expect(db.getMetadata("import_count")).toBe(String(summary.importsExtracted));

      const appSymbols = getSymbolsForFile(db, "src/app.ts");
      expect(appSymbols.map((s) => s.name)).toEqual(["zod", "./helper", "App", "run"]);
      expect(appSymbols.map((s) => s.kind)).toEqual(["import", "import", "class", "method"]);
      // Ordered by start line.
      expect(appSymbols.map((s) => s.startLine)).toEqual([1, 2, 4, 5]);
      expect(appSymbols.find((s) => s.name === "run")).toMatchObject({
        kind: "method",
        parentSymbol: "App",
        startLine: 5,
        endLine: 7,
      });
      // Signature is the trimmed first line.
      expect(appSymbols.find((s) => s.name === "App")?.signature).toBe("class App {");

      const pySymbols = getSymbolsForFile(db, "app.py");
      expect(pySymbols.map((s) => s.name)).toEqual(["os", "pathlib", "main"]);

      // Documentation file has no symbols.
      expect(getSymbolsForFile(db, "README.md")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("resolves local imports to indexed files and leaves external ones unresolved", async () => {
    writeFixture();
    const db = openIndexDb("symbols-repo", dataDir);
    try {
      await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });

      const stats = db.getStats();
      expect(stats.symbols).toBeGreaterThan(0);
      expect(stats.imports).toBeGreaterThan(0);

      // Query the imports table directly (via the underlying sqlite file):
      // ./helper must resolve to helper.ts; zod (external) stays unresolved.
      const raw = new Database(db.path);
      const imports = raw
        .query(`SELECT target, resolved_file_id, import_kind FROM imports ORDER BY target`)
        .all() as { target: string; resolved_file_id: string | null; import_kind: string }[];
      raw.close();
      const helper = imports.find((i) => i.target === "./helper");
      expect(helper?.resolved_file_id).toBe(pathId("src/helper.ts"));
      const zod = imports.find((i) => i.target === "zod");
      expect(zod?.resolved_file_id).toBeNull();
      const os = imports.find((i) => i.target === "os");
      expect(os?.import_kind).toBe("python");
    } finally {
      db.close();
    }
  });

  it("answers findSymbol with optional kind filter", async () => {
    writeFixture();
    const db = openIndexDb("symbols-repo", dataDir);
    try {
      await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });

      const app = findSymbol(db, "App");
      expect(app.some((s) => s.path === "src/app.ts" && s.kind === "class" && s.line === 4)).toBe(true);

      const helpers = findSymbol(db, "helper", "function");
      expect(helpers.some((s) => s.path === "src/helper.ts" && s.kind === "function")).toBe(true);

      // Kind filter excludes the import named ./helper.
      const importsOnly = findSymbol(db, "helper", "import");
      expect(importsOnly.some((s) => s.path === "src/app.ts")).toBe(true);
      expect(importsOnly.some((s) => s.path === "src/helper.ts")).toBe(false);

      expect(findSymbol(db, " ")).toEqual([]);
      expect(findSymbol(db, "zzzz-no-match")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("re-extraction on content change never duplicates rows", async () => {
    writeFixture();
    const db = openIndexDb("symbols-repo", dataDir);
    try {
      await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });
      const before = db.getStats();

      // Simulate the watcher's per-file hook: same source re-extracted.
      const file = db.getFileByPath("src/app.ts");
      expect(file).not.toBeNull();
      if (file === null) return;
      const result = await extractAndStoreSymbols({
        db,
        fileRecord: file,
        source: [
          `import { z } from "zod";`,
          `import { helper } from "./helper";`,
          `export class App {`,
          `  run(input: unknown): string {`,
          `    return helper(z.string().parse(input));`,
          `  }`,
          `}`,
        ].join("\n"),
        language: "typescript",
      });
      expect(result.ok).toBe(true);

      const after = db.getStats();
      expect(after.symbols).toBe(before.symbols);
      expect(after.imports).toBe(before.imports);
      expect(getSymbolsForFile(db, "src/app.ts").filter((s) => s.name === "App")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("a rescan rebuilds symbols from scratch (clearIndex + delete-then-insert)", async () => {
    writeFixture();
    const db = openIndexDb("symbols-repo", dataDir);
    try {
      const first = await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });
      expect(first.symbolsExtracted).toBeGreaterThan(0);

      // Change a file's content and rescan.
      writeFileSync(join(repoRoot, "src", "app.ts"), `export class Renamed {}\n`, "utf8");
      const second = await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });

      expect(getSymbolsForFile(db, "src/app.ts").map((s) => s.name)).toEqual(["Renamed"]);
      expect(db.getStats().symbols).toBe(second.symbolsExtracted);
    } finally {
      db.close();
    }
  });

  it("a deeply nested file that overflows the tree walk does not abort the full scan", async () => {
    writeFixture();
    // ~400 KB of nested brackets: the parse succeeds but the tree walk overflows
    // the call stack. Under the 1 MiB symbol cap, so the symbol pass reads it
    // (one chunk, no newlines) and must skip it gracefully instead of crashing
    // the whole scan after clearIndex() has wiped the index.
    const depth = 200_000;
    writeFileSync(join(repoRoot, "deep.json"), "[".repeat(depth) + "]".repeat(depth), "utf8");

    const db = openIndexDb("symbols-repo", dataDir);
    try {
      const summary = await scanRepository({ repository: repo(repoRoot), db, log: logger(), onProgress: () => {} });

      // The scan completes; every file is indexed (5 total), no recorded errors.
      expect(summary.errors).toEqual([]);
      expect(db.getStats().files).toBe(5);

      // The pathological file contributed no symbols; healthy files still extract.
      expect(getSymbolsForFile(db, "src/app.ts").map((s) => s.name)).toEqual(["zod", "./helper", "App", "run"]);
      expect(getSymbolsForFile(db, "deep.json")).toEqual([]);
      expect(summary.symbolsExtracted).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });
});
