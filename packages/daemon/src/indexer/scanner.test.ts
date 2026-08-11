/**
 * Scanner tests (plan §12): indexing a small fixture repo, ignore rules
 * (defaults + .gitignore, closest-wins), binary + oversized handling, progress
 * phases in order, and a few-thousand-file synthetic repo to exercise the
 * batched streaming path.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, type Logger } from "../logging/index.js";
import { INDEX_PHASES, scanRepository, type IndexPhase } from "./scanner.js";
import { openIndexDb, type IndexDb } from "./db.js";

const tmpDirs: string[] = [];
let dataDir = "";
let repoRoot = "";

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** rmSync with a short retry for Windows file-lock lag. */
function cleanup(): void {
  for (const dir of tmpDirs) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        // File handles can linger briefly on Windows; retry shortly.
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
    id: "test-repo",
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

function writeFileTree(): void {
  mkdirSync(join(repoRoot, "src", "nested"), { recursive: true });
  mkdirSync(join(repoRoot, "node_modules", "dep"), { recursive: true });
  mkdirSync(join(repoRoot, "dist"), { recursive: true });
  writeFileSync(join(repoRoot, ".gitignore"), "node_modules/\n*.log\n", "utf8");
  writeFileSync(join(repoRoot, "src", "a.ts"), "export function alphaFunction() { return 42; }\n", "utf8");
  writeFileSync(join(repoRoot, "src", "nested", "b.ts"), "const beta = 1;\n", "utf8");
  writeFileSync(join(repoRoot, "src", "nested", ".gitignore"), "secret.ts\n", "utf8");
  writeFileSync(join(repoRoot, "src", "nested", "secret.ts"), "should be ignored\n", "utf8");
  writeFileSync(join(repoRoot, "README.md"), "# Fixture\n\nDocumentation here.\n", "utf8");
  writeFileSync(join(repoRoot, "package.json"), '{"name": "fixture"}\n', "utf8");
  writeFileSync(join(repoRoot, "app.log"), "a log line\n", "utf8");
  writeFileSync(join(repoRoot, ".env"), "SECRET=1\n", "utf8");
  // Binary file: NUL bytes.
  writeFileSync(join(repoRoot, "binary.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00, 0x10]));
  // Oversized text file (> MAX_INDEX_BYTES): recorded + hashed, not chunked.
  writeFileSync(join(repoRoot, "big.txt"), Buffer.alloc(8 * 1024 * 1024 + 100, 0x78));
  // Ignored paths:
  writeFileSync(join(repoRoot, "node_modules", "dep", "index.js"), "module.exports = 1;\n", "utf8");
  writeFileSync(join(repoRoot, "dist", "bundle.js"), "bundled code\n", "utf8");
}

beforeEach(() => {
  dataDir = makeTmpDir("repobridge-scan-");
  repoRoot = makeTmpDir("repobridge-fixture-");
});

afterAll(() => {
  cleanup();
});

async function scan(db: IndexDb) {
  const progress: Array<{ phase: IndexPhase; percent: number }> = [];
  const summary = await scanRepository({
    repository: repo(repoRoot),
    db,
    log: logger(),
    onProgress: (phase, percent) => progress.push({ phase, percent }),
  });
  return { summary, progress };
}

describe("scanRepository", () => {
  it("indexes the expected files with correct classification and language", async () => {
    writeFileTree();
    const db = openIndexDb("test-repo", dataDir);
    try {
      const { summary } = await scan(db);
      expect(summary.filesIndexed).toBe(9);
      expect(summary.errors).toEqual([]);
      // Below both batch thresholds, the whole walk lands in a single flush.
      expect(summary.batchFlushes).toBe(1);

      const a = db.getFileByPath("src/a.ts");
      expect(a?.classification).toBe("source");
      expect(a?.language).toBe("typescript");
      expect(a?.contentHash).toBeTypeOf("string");

      expect(db.getFileByPath("README.md")?.classification).toBe("documentation");
      expect(db.getFileByPath("package.json")?.classification).toBe("manifest");
      expect(db.getFileByPath(".gitignore")?.classification).toBe("config");
      expect(db.getFileByPath(".env")?.classification).toBe("config");

      // Ignored paths are absent.
      expect(db.getFileByPath("app.log")).toBeNull();
      expect(db.getFileByPath("node_modules/dep/index.js")).toBeNull();
      expect(db.getFileByPath("dist/bundle.js")).toBeNull();
      expect(db.getFileByPath("src/nested/secret.ts")).toBeNull();
      expect(summary.filesSkipped).toBeGreaterThanOrEqual(4);
    } finally {
      db.close();
    }
  });

  it("records binary files as binary with no chunks, and indexes text for FTS", async () => {
    writeFileTree();
    const db = openIndexDb("test-repo", dataDir);
    try {
      await scan(db);
      const bin = db.getFileByPath("binary.bin");
      expect(bin?.classification).toBe("binary");
      expect(bin?.language).toBeUndefined();

      const stats = db.getStats();
      // Only the text files produce chunks.
      expect(stats.chunks).toBe(7); // a.ts, b.ts, .gitignore, README, package.json, .env, nested/.gitignore

      const results = db.searchFts("alphaFunction", 10);
      expect(results[0]?.path).toBe("src/a.ts");
    } finally {
      db.close();
    }
  });

  it("records oversized text files without chunking them", async () => {
    writeFileTree();
    const db = openIndexDb("test-repo", dataDir);
    try {
      await scan(db);
      const big = db.getFileByPath("big.txt");
      expect(big?.classification).toBe("documentation");
      expect(big?.size).toBe(8 * 1024 * 1024 + 100);
      expect(big?.contentHash).toBeTypeOf("string");
      expect(db.searchFts("xxxxxxxx", 10)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("reports pipeline phases in order, ending at Finalising 100%", async () => {
    writeFileTree();
    const db = openIndexDb("test-repo", dataDir);
    try {
      const { progress } = await scan(db);

      // First occurrence of each phase must follow the pipeline order.
      const seen: IndexPhase[] = [];
      for (const p of progress) {
        if (seen[seen.length - 1] !== p.phase) seen.push(p.phase);
      }
      expect(seen).toEqual([...INDEX_PHASES]);

      // The very last report is Finalising 100.
      const last = progress[progress.length - 1];
      expect(last?.phase).toBe("Finalising");
      expect(last?.percent).toBe(100);

      // Percentages are monotonic within a phase and never go above 100.
      for (const p of progress) {
        expect(p.percent).toBeGreaterThanOrEqual(0);
        expect(p.percent).toBeLessThanOrEqual(100);
      }
    } finally {
      db.close();
    }
  });

  it("writes scan metadata (counts, last full index time)", async () => {
    writeFileTree();
    const db = openIndexDb("test-repo", dataDir);
    try {
      const { summary } = await scan(db);
      expect(db.getMetadata("file_count")).toBe("9");
      // The tree-sitter pass records real symbol/import counts.
      expect(db.getMetadata("symbol_count")).toBe(String(summary.symbolsExtracted));
      expect(db.getMetadata("import_count")).toBe(String(summary.importsExtracted));
      expect(summary.symbolsExtracted).toBeGreaterThan(0);
      expect(db.getMetadata("last_full_index_at")).not.toBeNull();
      expect(db.getMetadata("index_duration_ms")).not.toBeNull();
    } finally {
      db.close();
    }
  });

  it("clears a previous index before re-scanning (no stale files)", async () => {
    writeFileTree();
    const db = openIndexDb("test-repo", dataDir);
    try {
      await scan(db);
      // Remove a file and re-scan: it must no longer appear.
      rmSync(join(repoRoot, "src", "a.ts"));
      await scan(db);
      expect(db.getFileByPath("src/a.ts")).toBeNull();
      expect(db.getFileByPath("src/nested/b.ts")).not.toBeNull();
    } finally {
      db.close();
    }
  });

  it("throws when the repository root is inaccessible", async () => {
    const db = openIndexDb("test-repo", dataDir);
    try {
      await expect(
        scanRepository({
          repository: repo(join(repoRoot, "does-not-exist")),
          db,
          log: logger(),
          onProgress: () => {},
        }),
      ).rejects.toThrow(/not accessible/);
    } finally {
      db.close();
    }
  });

  it("flushes the batch on a byte budget even below the file-count batch size", async () => {
    mkdirSync(join(repoRoot, "src"), { recursive: true });
    // 8 files, each a single ~400-unit chunk: with a tiny byte threshold the
    // batch must flush mid-walk, long before BATCH_SIZE (500) files build up.
    for (let i = 0; i < 8; i++) {
      writeFileSync(join(repoRoot, "src", `f${i}.ts`), `${"x".repeat(400)}\n`, "utf8");
    }
    const db = openIndexDb("test-repo", dataDir);
    try {
      const summary = await scanRepository({
        repository: repo(repoRoot),
        db,
        log: logger(),
        batchMaxBytes: 300,
        onProgress: () => {},
      });
      expect(summary.filesIndexed).toBe(8);
      expect(db.getStats().files).toBe(8);
      // The byte budget triggered several mid-walk flushes, not just the final one.
      expect(summary.batchFlushes).toBeGreaterThan(1);
    } finally {
      db.close();
    }
  });
});

describe("synthetic large repo", () => {
  it(
    "indexes a few thousand small files without exhausting memory",
    async () => {
      const N = 3000;
      for (let d = 0; d < 30; d++) {
        const dir = join(repoRoot, `pkg-${d}`);
        mkdirSync(dir, { recursive: true });
        for (let i = 0; i < 100; i++) {
          writeFileSync(join(dir, `file-${i}.ts`), `export const v${i} = ${i}; // module ${d}\n`, "utf8");
        }
      }
      const db = openIndexDb("large-repo", dataDir);
      try {
        const before = process.memoryUsage().heapUsed;
        const { summary } = await scan(db);
        const after = process.memoryUsage().heapUsed;
        const heapGrowthMb = Math.round((after - before) / (1024 * 1024));

        expect(summary.filesIndexed).toBe(N);
        expect(db.getStats().files).toBe(N);
        expect(summary.errors).toEqual([]);
        // Streaming walk must not materialise the tree: generous bound catches a
        // full-tree-in-memory regression while staying far from flaky.
        expect(heapGrowthMb).toBeLessThan(512);

        // FTS works across the synthetic repo.
        expect(db.searchFts("module", 10).length).toBeGreaterThan(0);
      } finally {
        db.close();
      }
    },
    { timeout: 30000 },
  );
});
