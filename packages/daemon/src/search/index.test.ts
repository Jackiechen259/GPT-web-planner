/**
 * Unified code search service tests (plan §14, §19.4, §50): the path sandbox
 * runs BEFORE any search, rg is preferred over the FTS fallback, and the §50
 * result budgets are enforced on every response.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARD_MAX_SEARCH_RESULTS, MAX_SEARCH_RESULTS, type Repository } from "@repobridge/shared";
import { openIndexDb, type IndexDb } from "../indexer/db.js";
import { createLogger } from "../logging/index.js";
import { PathOutsideRepositoryError, clampSearchLimit, searchCode, type SearchCodeDeps } from "./index.js";
import type { RipgrepDiscovery } from "./rg-binary.js";

const tmpDirs: string[] = [];
let repoRoot = "";
let dataDir = "";
let db: IndexDb | null;

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function logger() {
  return createLogger({ level: "error", console: false });
}

function repository(): Pick<Repository, "id" | "canonicalRootPath"> {
  return { id: "r1", canonicalRootPath: repoRoot };
}

function deps(overrides: Partial<SearchCodeDeps> = {}): SearchCodeDeps {
  return {
    repository: repository(),
    db,
    log: logger(),
    findRg: async (): Promise<RipgrepDiscovery> => ({ path: null, source: null }),
    ...overrides,
  };
}

function hasRgOnPath(): boolean {
  try {
    const r = spawnSync("rg", ["--version"], { windowsHide: true });
    return r.error === undefined && r.status === 0;
  } catch {
    return false;
  }
}

beforeEach(() => {
  repoRoot = makeTmpDir("repobridge-svc-");
  mkdirSync(join(repoRoot, "src"), { recursive: true });
  writeFileSync(join(repoRoot, "src", "app.ts"), "export function parseToken() {}\n");
  dataDir = makeTmpDir("repobridge-svc-db-");
  db = openIndexDb("r1", dataDir);
  const id = db.upsertFile({
    path: "src/app.ts",
    classification: "source",
    size: 10,
    mtime: 1700000000000,
    contentHash: "abc",
    indexedAt: 1700000001000,
  });
  db.insertChunks(id, "src/app.ts", [{ chunkIndex: 0, content: "export function parseToken() {}" }]);
});

afterEach(() => {
  db?.close();
  db = null;
});

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe("clampSearchLimit", () => {
  it("defaults to 50 and clamps to [1, 200] (§50)", () => {
    expect(clampSearchLimit(undefined)).toBe(MAX_SEARCH_RESULTS);
    expect(clampSearchLimit(0)).toBe(1);
    expect(clampSearchLimit(-3)).toBe(1);
    expect(clampSearchLimit(5000)).toBe(HARD_MAX_SEARCH_RESULTS);
    expect(clampSearchLimit(2.9)).toBe(2);
  });
});

describe("searchCode sandbox", () => {
  it("rejects an escaping path with PATH_OUTSIDE_REPOSITORY before any search", async () => {
    let thrown: unknown;
    try {
      await searchCode(deps(), { repo_id: "r1", query: "parseToken", path: "../outside" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(PathOutsideRepositoryError);
    expect((thrown as PathOutsideRepositoryError).code).toBe("PATH_OUTSIDE_REPOSITORY");
  });

  it("rejects an absolute path on another volume (win32) / outside root", async () => {
    // `realpathSync` on a sibling path resolves; the containment check must
    // still reject a path that walks above the root.
    let thrown: unknown;
    try {
      await searchCode(deps(), { repo_id: "r1", query: "x", path: "../other/file.ts" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(PathOutsideRepositoryError);
  });
});

describe("searchCode engine selection", () => {
  it("falls back to FTS when ripgrep is unavailable, marking engine fts", async () => {
    const res = await searchCode(deps(), { repo_id: "r1", query: "parseToken" });
    expect(res.engine).toBe("fts");
    expect(res.results[0]?.path).toBe("src/app.ts");
  });

  it("warns when the repository is not indexed", async () => {
    const res = await searchCode(deps({ db: null }), { repo_id: "r1", query: "anything" });
    expect(res.engine).toBe("fts");
    expect(res.results).toEqual([]);
    expect(res.warnings?.some((w) => w.includes("not indexed"))).toBe(true);
  });

  it("degrades from a broken configured rg path to FTS instead of failing", async () => {
    const res = await searchCode(
      deps({ findRg: async () => ({ path: join(repoRoot, "missing", "rg"), source: "custom" }) }),
      { repo_id: "r1", query: "parseToken" },
    );
    expect(res.engine).toBe("fts");
    expect(res.results[0]?.path).toBe("src/app.ts");
  });

  it.skipIf(!hasRgOnPath())("prefers ripgrep and returns engine rg when available", async () => {
    const res = await searchCode(
      deps({ db: null, findRg: async () => ({ path: "rg", source: "path" }) }),
      { repo_id: "r1", query: "parseToken" },
    );
    expect(res.engine).toBe("rg");
    expect(res.results[0]?.path).toBe("src/app.ts");
  });

  it("sandboxes an in-repo scope path before searching", async () => {
    const res = await searchCode(deps(), { repo_id: "r1", query: "parseToken", path: "src" });
    expect(res.engine).toBe("fts");
    expect(res.results[0]?.path).toBe("src/app.ts");
  });
});

describe("searchCode §50 limits", () => {
  it("defaults max_results to 50 and reports the limits", async () => {
    const res = await searchCode(deps(), { repo_id: "r1", query: "parseToken" });
    expect(res.limits).toEqual({ maxResults: MAX_SEARCH_RESULTS, hardMaxResults: HARD_MAX_SEARCH_RESULTS });
  });

  it("clamps a request above the hard cap to 200", async () => {
    const res = await searchCode(deps(), { repo_id: "r1", query: "parseToken", max_results: 5000 });
    expect(res.limits.maxResults).toBe(HARD_MAX_SEARCH_RESULTS);
  });

  it("clamps a request below 1 up to 1", async () => {
    const res = await searchCode(deps(), { repo_id: "r1", query: "parseToken", max_results: 0 });
    expect(res.limits.maxResults).toBe(1);
  });
});
