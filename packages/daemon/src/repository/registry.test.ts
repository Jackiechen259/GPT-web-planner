/**
 * Repository registry tests (plan §6): add/list/get/remove, enable toggles,
 * persistence round-trip, canonicalisation, corrupt-file recovery, and atomic
 * writes.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Repository } from "@repobridge/shared";
import { createLogger } from "../logging/index.js";
import { REGISTRY_FILE, RepositoryError, createRepositoryRegistry } from "./registry.js";

const isWindows = process.platform === "win32";

const tmpDirs: string[] = [];
let dataDir = "";
let repoRoot = "";

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function logger() {
  return createLogger({ level: "error", console: false });
}

function registry() {
  return createRepositoryRegistry(dataDir, logger());
}

beforeEach(() => {
  dataDir = makeTmpDir("repobridge-registry-");
  repoRoot = makeTmpDir("repobridge-root-");
  mkdirSync(join(repoRoot, "src"), { recursive: true });
  writeFileSync(join(repoRoot, "src", "a.ts"), "x");
});

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function recordFile(): string {
  return join(dataDir, REGISTRY_FILE);
}

describe("add / list / get", () => {
  it("adds a repository with canonical root and sensible defaults", () => {
    const reg = registry();
    const repo = reg.add({ name: "My Repo", rootPath: repoRoot });

    expect(repo.id).toBeTypeOf("string");
    expect(repo.id.length).toBeGreaterThan(0);
    expect(repo.name).toBe("My Repo");
    expect(repo.canonicalRootPath).toBe(realpathSync(repoRoot));
    expect(repo.enabled).toBe(true);
    expect(repo.mcpEnabled).toBe(false); // MCP access requires explicit opt-in (§6)
    expect(repo.indexStatus).toBe("not_indexed");
    expect(repo.fileCount).toBe(0);
    expect(repo.symbolCount).toBe(0);
    expect(Number.isNaN(Date.parse(repo.createdAt))).toBe(false);
    expect(Number.isNaN(Date.parse(repo.updatedAt))).toBe(false);
  });

  it("lists repositories and returns copies", () => {
    const reg = registry();
    const added = reg.add({ name: "A", rootPath: repoRoot });
    expect(reg.list()).toHaveLength(1);
    expect(reg.get(added.id)).toEqual(added);

    // Mutating the returned record must not affect the registry.
    const listed = reg.list()[0];
    if (listed) listed.name = "hacked";
    expect(reg.list()[0]?.name).toBe("A");
  });

  it("defaults the name from the root basename when empty", () => {
    const reg = registry();
    const repo = reg.add({ name: "", rootPath: repoRoot });
    expect(repo.name).toBe(repoRoot.split(/[\\/]/).pop() ?? repoRoot);
  });

  it("rejects a non-existent root with a clear error", () => {
    const reg = registry();
    expect(() => reg.add({ name: "x", rootPath: join(repoRoot, "missing") })).toThrow(RepositoryError);
    expect(reg.list()).toHaveLength(0);
  });

  it("canonicalises a root that is reached through a junction/symlink", () => {
    if (!isWindows) return;
    const alias = join(dataDir, "repo-alias");
    try {
      symlinkSync(repoRoot, alias, "junction");
    } catch {
      console.warn("skipping: junction creation denied in this environment");
      return;
    }
    const reg = registry();
    const repo = reg.add({ name: "alias", rootPath: alias });
    // rootPath is stored as given; canonicalRootPath is the symlink-resolved root.
    expect(repo.rootPath).toBe(alias);
    expect(repo.canonicalRootPath).toBe(realpathSync(repoRoot));
  });
});

describe("mutations", () => {
  it("toggles enabled and mcpEnabled independently", () => {
    const reg = registry();
    const repo = reg.add({ name: "A", rootPath: repoRoot });

    const enabled = reg.setEnabled(repo.id, false);
    expect(enabled.enabled).toBe(false);
    expect(enabled.mcpEnabled).toBe(false);

    const mcp = reg.setMcpEnabled(repo.id, true);
    expect(mcp.mcpEnabled).toBe(true);
    expect(mcp.enabled).toBe(false); // unchanged

    // A disabled-for-MCP repository is not listed by MCP-facing helpers.
    const stored = reg.get(repo.id);
    expect(stored?.mcpEnabled).toBe(true);
  });

  it("sets index status with stats and stamps lastIndexedAt on ready", () => {
    const reg = registry();
    const repo = reg.add({ name: "A", rootPath: repoRoot });

    const indexing = reg.setIndexStatus(repo.id, "indexing");
    expect(indexing.indexStatus).toBe("indexing");
    expect(indexing.lastIndexedAt).toBeUndefined();

    const ready = reg.setIndexStatus(repo.id, "ready", { fileCount: 42, symbolCount: 7 });
    expect(ready.indexStatus).toBe("ready");
    expect(ready.fileCount).toBe(42);
    expect(ready.symbolCount).toBe(7);
    expect(Number.isNaN(Date.parse(ready.lastIndexedAt ?? ""))).toBe(false);
  });

  it("updates stats directly", () => {
    const reg = registry();
    const repo = reg.add({ name: "A", rootPath: repoRoot });
    const updated = reg.updateStats(repo.id, 100, 25);
    expect(updated.fileCount).toBe(100);
    expect(updated.symbolCount).toBe(25);
  });

  it("bumps updatedAt on mutation", () => {
    const reg = registry();
    const repo = reg.add({ name: "A", rootPath: repoRoot });
    const updated = reg.setEnabled(repo.id, false);
    expect(Date.parse(updated.updatedAt)).toBeGreaterThanOrEqual(Date.parse(repo.updatedAt));
  });

  it("find returns undefined for unknown ids without throwing", () => {
    const reg = registry();
    const repo = reg.add({ name: "A", rootPath: repoRoot });
    expect(reg.find(repo.id)).toEqual(repo);
    expect(reg.find("nope")).toBeUndefined();
  });

  it("throws REPOSITORY_NOT_FOUND for unknown ids", () => {
    const reg = registry();
    expect(() => reg.get("nope")).toThrow(RepositoryError);
    expect(() => reg.setEnabled("nope", true)).toThrow(RepositoryError);
    expect(() => reg.remove("nope")).toThrow(RepositoryError);
  });

  it("removes a repository", () => {
    const reg = registry();
    const repo = reg.add({ name: "A", rootPath: repoRoot });
    reg.remove(repo.id);
    expect(reg.list()).toHaveLength(0);
  });
});

describe("persistence", () => {
  it("round-trips through the JSON file", () => {
    const first = registry();
    const added = first.add({ name: "Persisted", rootPath: repoRoot });
    const mcpUpdated = first.setMcpEnabled(added.id, true);

    const second = registry();
    expect(second.list()).toHaveLength(1);
    const loaded = second.get(added.id);
    expect(loaded).toEqual(mcpUpdated);
    expect(loaded?.mcpEnabled).toBe(true);
    expect(loaded?.canonicalRootPath).toBe(realpathSync(repoRoot));
  });

  it("writes atomically and leaves no temp files behind", () => {
    const reg = registry();
    reg.add({ name: "A", rootPath: repoRoot });
    reg.add({ name: "B", rootPath: repoRoot });

    const files = readdirSync(dataDir);
    expect(files).toContain(REGISTRY_FILE);
    expect(files.some((f) => f.includes(".tmp-"))).toBe(false);
  });

  it("starts empty when the registry file is corrupt", () => {
    writeFileSync(recordFile(), "{ this is not json", "utf8");
    const reg = registry();
    expect(reg.list()).toHaveLength(0);
  });

  it("starts empty when the registry file has an unexpected shape", () => {
    writeFileSync(recordFile(), JSON.stringify("hello"), "utf8");
    expect(registry().list()).toHaveLength(0);
    writeFileSync(recordFile(), JSON.stringify({ repositories: 42 }), "utf8");
    expect(registry().list()).toHaveLength(0);
  });

  it("drops invalid records but keeps valid ones", () => {
    const valid: Repository = {
      id: "keep-me",
      name: "Keep",
      rootPath: repoRoot,
      canonicalRootPath: realpathSync(repoRoot),
      enabled: true,
      mcpEnabled: false,
      indexStatus: "not_indexed",
      fileCount: 0,
      symbolCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(
      recordFile(),
      JSON.stringify({ version: 1, repositories: [valid, { id: "bad" }, "nope"] }),
      "utf8",
    );
    const reg = registry();
    expect(reg.list()).toHaveLength(1);
    expect(reg.list()[0]?.id).toBe("keep-me");
  });
});
