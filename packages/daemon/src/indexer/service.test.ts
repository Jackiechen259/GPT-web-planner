/**
 * Index service tests (plan §13, §28): orchestration over registry + db +
 * scanner + watcher — startIndexing updates registry status, getIndexStatus
 * exposes the §28 field set, unknown repositories error cleanly, and
 * stopWatchers releases everything.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, type Logger } from "../logging/index.js";
import { createRepositoryRegistry, type RepositoryRegistry } from "../repository/registry.js";
import { createIndexService, type IndexService } from "./service.js";

const tmpDirs: string[] = [];
let dataDir = "";
let repoRoot = "";
let registry: RepositoryRegistry;
let service: IndexService;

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

async function waitFor(fn: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function buildService(): IndexService {
  return createIndexService({ dataDir, registry, logger: logger() });
}

beforeEach(() => {
  dataDir = makeTmpDir("repobridge-service-");
  repoRoot = makeTmpDir("repobridge-service-repo-");
  mkdirSync(join(repoRoot, "src"), { recursive: true });
  writeFileSync(join(repoRoot, "src", "a.ts"), "export function alpha() { return 1; }\n", "utf8");
  writeFileSync(join(repoRoot, "README.md"), "# Demo\n", "utf8");
  registry = createRepositoryRegistry(dataDir, logger());
  service = buildService();
});

afterAll(() => {
  cleanup();
});

describe("index service", () => {
  it("startIndexing runs a full scan, updates registry to ready with stats", async () => {
    const repo = registry.add({ name: "demo", rootPath: repoRoot });
    const summary = await service.startIndexing(repo.id);

    expect(summary.filesIndexed).toBe(2);
    const updated = registry.get(repo.id);
    expect(updated.indexStatus).toBe("ready");
    expect(updated.fileCount).toBe(2);
    expect(updated.lastIndexedAt).toBeDefined();
  });

  it("getIndexStatus returns the §28 field set", async () => {
    const repo = registry.add({ name: "demo", rootPath: repoRoot });
    await service.startIndexing(repo.id);

    const status = service.getIndexStatus(repo.id);
    expect(status.repositoryId).toBe(repo.id);
    expect(status.indexStatus).toBe("ready");
    expect(status.indexedFiles).toBe(2);
    expect(status.symbols).toBeGreaterThan(0); // tree-sitter pass stores symbols
    expect(status.dependencies).toBe(0);
    expect(status.lastIndexedAt).toBeDefined();
    expect(status.pendingUpdates).toBe(0);
    expect(status.supportedLanguages).toContain("typescript");
    expect(status.lastError).toBeUndefined();
  });

  it("getIndexStatus works before any indexing (not_indexed, zeroes)", () => {
    const repo = registry.add({ name: "demo", rootPath: repoRoot });
    const status = service.getIndexStatus(repo.id);
    expect(status.indexStatus).toBe("not_indexed");
    expect(status.indexedFiles).toBe(0);
    expect(status.supportedLanguages.length).toBeGreaterThan(0);
  });

  it("throws REPOSITORY_NOT_FOUND for an unknown repository", async () => {
    await expect(service.startIndexing("nope")).rejects.toThrow(/no repository with id nope/);
    expect(() => service.getIndexStatus("nope")).toThrow(/no repository with id nope/);
  });

  it("marks the repository as error when the root is inaccessible", async () => {
    const repo = registry.add({ name: "broken", rootPath: repoRoot });
    rmSync(repoRoot, { recursive: true, force: true });
    await expect(service.startIndexing(repo.id)).rejects.toThrow(/not accessible/);
    expect(registry.get(repo.id).indexStatus).toBe("error");
  });

  it("scheduleFullReindex reindexes and updates fileCount", async () => {
    const repo = registry.add({ name: "demo", rootPath: repoRoot });
    await service.scheduleFullReindex(repo.id);
    expect(registry.get(repo.id).fileCount).toBe(2);

    // Add a file, reindex again: count reflects the new state.
    writeFileSync(join(repoRoot, "src", "b.ts"), "export const b = 2;\n", "utf8");
    await service.scheduleFullReindex(repo.id);
    expect(registry.get(repo.id).fileCount).toBe(3);
  });

  it("stopWatchers releases watchers and index dbs", async () => {
    const repo = registry.add({ name: "demo", rootPath: repoRoot });
    await service.startIndexing(repo.id);
    await service.stopWatchers();
    // A second stop is a no-op and does not throw.
    await service.stopWatchers();
  });

  it("watcher does not index files under nested .gitignore rules the scan discovered", async () => {
    const repo = registry.add({ name: "demo", rootPath: repoRoot });
    // The nested `.gitignore` exists before the scan, so only the scan's
    // discovered rules (surfaced to the watcher) know about `*.gen.js`.
    mkdirSync(join(repoRoot, "nested"), { recursive: true });
    writeFileSync(join(repoRoot, "nested", ".gitignore"), "*.gen.js\n", "utf8");
    await service.startIndexing(repo.id);
    // a.ts + README.md + the nested/.gitignore config file itself.
    expect(service.getIndexStatus(repo.id).indexedFiles).toBe(3);

    // The control file proves the watcher is live; the generated file matches
    // the nested rule and must stay out of the index.
    writeFileSync(join(repoRoot, "nested", "y.ts"), "export const live = 1;\n", "utf8");
    writeFileSync(join(repoRoot, "nested", "x.gen.js"), "const generated = 1;\n", "utf8");

    await waitFor(() => service.getIndexStatus(repo.id).indexedFiles >= 4);
    await waitFor(() => service.getIndexStatus(repo.id).pendingUpdates === 0);
    // a.ts + README.md + nested/.gitignore + y.ts — x.gen.js was ignored.
    expect(service.getIndexStatus(repo.id).indexedFiles).toBe(4);
    await service.stopWatchers();
  });
});
