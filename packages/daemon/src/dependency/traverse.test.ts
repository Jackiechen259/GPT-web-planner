/**
 * Bounded graph-traversal tests (plan §24, §50, §63): traceDependencies walks
 * dependencies/dependents with correct depths, dedupes diamond nodes, enforces
 * the depth (5) and node (200) caps with truncation metadata, and never loops
 * on cycles; findCycles reports elementary cycles within a bounded depth.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openIndexDb, type IndexDb, type FileRecord } from "../indexer/db.js";
import {
  DependencyFileNotFoundError,
  findCycles,
  traceDependencies,
} from "./traverse.js";

const tmpDirs: string[] = [];
let dataDir = "";

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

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

/** Upserts files (returning ids) then inserts a→b→c…→last dependency edges. */
function seedChain(db: IndexDb, paths: readonly string[]): string[] {
  const ids = paths.map((p) => db.upsertFile(fileRecord(p)));
  for (let i = 0; i < ids.length - 1; i += 1) {
    db.insertDependencies([{ sourceFileId: ids[i] as string, targetFileId: ids[i + 1] as string, kind: "esm" }]);
  }
  return ids;
}

beforeEach(() => {
  dataDir = makeTmpDir("repobridge-traverse-");
});

describe("traceDependencies", () => {
  it("traces a linear chain outward with correct depths", () => {
    const db = openIndexDb("traverse-repo", dataDir);
    try {
      seedChain(db, ["a.ts", "b.ts", "c.ts", "d.ts"]);
      const t = traceDependencies({ db, filePath: "a.ts", direction: "dependencies" });

      expect(t.nodes.map((n) => n.path)).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
      expect(t.nodes.every((n) => n.kind === "file")).toBe(true);
      expect(t.edges).toEqual([
        { from: "a.ts", to: "b.ts" },
        { from: "b.ts", to: "c.ts" },
        { from: "c.ts", to: "d.ts" },
      ]);
      expect(t.truncated).toEqual({ depth: false, nodes: false });
      expect(t.maxDepth).toBe(5);
      expect(t.maxNodes).toBe(200);
    } finally {
      db.close();
    }
  });

  it("traces dependents inward (what imports this file)", () => {
    const db = openIndexDb("traverse-repo", dataDir);
    try {
      seedChain(db, ["a.ts", "b.ts", "c.ts", "d.ts"]);
      const t = traceDependencies({ db, filePath: "d.ts", direction: "dependents" });

      expect(t.nodes.map((n) => n.path)).toEqual(["d.ts", "c.ts", "b.ts", "a.ts"]);
      expect(t.edges).toEqual([
        { from: "c.ts", to: "d.ts" },
        { from: "b.ts", to: "c.ts" },
        { from: "a.ts", to: "b.ts" },
      ]);
    } finally {
      db.close();
    }
  });

  it("traverses a diamond without duplicate node entries", () => {
    const db = openIndexDb("traverse-repo", dataDir);
    try {
      const a = db.upsertFile(fileRecord("a.ts"));
      const b = db.upsertFile(fileRecord("b.ts"));
      const c = db.upsertFile(fileRecord("c.ts"));
      const d = db.upsertFile(fileRecord("d.ts"));
      db.insertDependencies([
        { sourceFileId: a, targetFileId: b, kind: "esm" },
        { sourceFileId: a, targetFileId: c, kind: "esm" },
        { sourceFileId: b, targetFileId: d, kind: "esm" },
        { sourceFileId: c, targetFileId: d, kind: "esm" },
      ]);

      const t = traceDependencies({ db, filePath: "a.ts", direction: "dependencies" });
      expect(t.nodes.map((n) => n.path)).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
      expect(t.edges).toEqual([
        { from: "a.ts", to: "b.ts" },
        { from: "a.ts", to: "c.ts" },
        { from: "b.ts", to: "d.ts" },
        { from: "c.ts", to: "d.ts" },
      ]);
    } finally {
      db.close();
    }
  });

  it("enforces the depth cap with depth truncation metadata", () => {
    const db = openIndexDb("traverse-repo", dataDir);
    try {
      seedChain(db, ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"]);
      const t = traceDependencies({ db, filePath: "a.ts", direction: "dependencies", maxDepth: 3 });

      expect(t.nodes.map((n) => n.path)).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
      expect(t.truncated).toEqual({ depth: true, nodes: false });
      expect(t.maxDepth).toBe(3);
    } finally {
      db.close();
    }
  });

  it("enforces the node cap with node truncation metadata", () => {
    const db = openIndexDb("traverse-repo", dataDir);
    try {
      seedChain(db, ["a.ts", "b.ts", "c.ts", "d.ts"]);
      const t = traceDependencies({ db, filePath: "a.ts", direction: "dependencies", maxNodes: 3 });

      expect(t.nodes.map((n) => n.path)).toEqual(["a.ts", "b.ts", "c.ts"]);
      expect(t.edges).toEqual([
        { from: "a.ts", to: "b.ts" },
        { from: "b.ts", to: "c.ts" },
      ]);
      expect(t.truncated).toEqual({ depth: false, nodes: true });
      expect(t.maxNodes).toBe(3);
    } finally {
      db.close();
    }
  });

  it("never loops on a cycle and still returns bounded results", () => {
    const db = openIndexDb("traverse-repo", dataDir);
    try {
      const [a, b] = seedChain(db, ["a.ts", "b.ts"]) as [string, string];
      db.insertDependencies([{ sourceFileId: b, targetFileId: a, kind: "esm" }]); // a→b→a

      const t = traceDependencies({ db, filePath: "a.ts", direction: "dependencies", maxDepth: 5 });
      expect(t.nodes.map((n) => n.path)).toEqual(["a.ts", "b.ts"]);
      expect(t.edges).toEqual([
        { from: "a.ts", to: "b.ts" },
        { from: "b.ts", to: "a.ts" },
      ]);
      expect(t.truncated.nodes).toBe(false);
    } finally {
      db.close();
    }
  });

  it("clamps out-of-range depth/node limits to the §50 caps", () => {
    const db = openIndexDb("traverse-repo", dataDir);
    try {
      seedChain(db, ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"]);
      const t = traceDependencies({
        db,
        filePath: "a.ts",
        direction: "dependencies",
        maxDepth: 99,
        maxNodes: 999,
      });
      expect(t.maxDepth).toBe(5);
      expect(t.maxNodes).toBe(200);
      // The chain is exactly 5 hops — within the caps, nothing truncated.
      expect(t.truncated.depth).toBe(false);
      expect(t.truncated.nodes).toBe(false);
      expect(t.nodes).toHaveLength(6);
    } finally {
      db.close();
    }
  });

  it("does not report depth truncation for back-edges at the depth cap", () => {
    const db = openIndexDb("traverse-repo", dataDir);
    try {
      const [a, b] = seedChain(db, ["a.ts", "b.ts"]) as [string, string];
      db.insertDependencies([{ sourceFileId: b, targetFileId: a, kind: "esm" }]); // a→b→a
      const t = traceDependencies({ db, filePath: "a.ts", direction: "dependencies", maxDepth: 1 });
      expect(t.nodes.map((n) => n.path)).toEqual(["a.ts", "b.ts"]);
      // b sits at the depth cap but its only neighbor is already-visited a — a
      // back-edge, not deeper structure, so depth truncation must NOT be set.
      expect(t.truncated).toEqual({ depth: false, nodes: false });
    } finally {
      db.close();
    }
  });

  it("throws DependencyFileNotFoundError for an unknown start file", () => {
    const db = openIndexDb("traverse-repo", dataDir);
    try {
      seedChain(db, ["a.ts", "b.ts"]);
      expect(() =>
        traceDependencies({ db, filePath: "nope.ts", direction: "dependencies" }),
      ).toThrow(DependencyFileNotFoundError);
    } finally {
      db.close();
    }
  });
});

describe("findCycles", () => {
  it("detects a 2-cycle a→b→a once (canonicalised)", () => {
    const db = openIndexDb("traverse-repo", dataDir);
    try {
      const [a, b] = seedChain(db, ["a.ts", "b.ts"]) as [string, string];
      db.insertDependencies([{ sourceFileId: b, targetFileId: a, kind: "esm" }]);
      expect(findCycles(db)).toEqual([["a.ts", "b.ts", "a.ts"]]);
    } finally {
      db.close();
    }
  });

  it("detects a 3-cycle and longer cycles, deduped across starts", () => {
    const db = openIndexDb("traverse-repo", dataDir);
    try {
      const [a, , c] = seedChain(db, ["a.ts", "b.ts", "c.ts"]) as [string, string, string];
      db.insertDependencies([
        { sourceFileId: c, targetFileId: a, kind: "esm" },
        { sourceFileId: a, targetFileId: c, kind: "esm" }, // a→c too
      ]);
      // Cycles: a→b→c→a (3) and a→c→a (2).
      const cycles = findCycles(db);
      expect(cycles).toContainEqual(["a.ts", "b.ts", "c.ts", "a.ts"]);
      expect(cycles).toContainEqual(["a.ts", "c.ts", "a.ts"]);
      expect(cycles).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("honors the maxDepth bound (no longer cycles beyond it)", () => {
    const db = openIndexDb("traverse-repo", dataDir);
    try {
      const [a, , , d] = seedChain(db, ["a.ts", "b.ts", "c.ts", "d.ts"]) as [
        string,
        string,
        string,
        string,
      ];
      db.insertDependencies([{ sourceFileId: d, targetFileId: a, kind: "esm" }]); // 4-cycle

      expect(findCycles(db, { maxDepth: 2 })).toEqual([]);
      expect(findCycles(db, { maxDepth: 3 })).toEqual([]);
      expect(findCycles(db, { maxDepth: 4 })).toEqual([["a.ts", "b.ts", "c.ts", "d.ts", "a.ts"]]);
    } finally {
      db.close();
    }
  });

  it("ignores self-loops and reports no cycles for an acyclic graph", () => {
    const db = openIndexDb("traverse-repo", dataDir);
    try {
      const [a] = seedChain(db, ["a.ts", "b.ts", "c.ts"]) as [string];
      // A file that imports itself (e.g. via `./samefile`) is a self-loop, not
      // a cycle — the docstring promises it is ignored (and must not inflate
      // the cached `cycle_count`).
      db.insertDependencies([{ sourceFileId: a, targetFileId: a, kind: "esm" }]);
      expect(findCycles(db)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("does not let a self-loop inflate a real cycle's count", () => {
    const db = openIndexDb("traverse-repo", dataDir);
    try {
      const [a, b] = seedChain(db, ["a.ts", "b.ts"]) as [string, string];
      db.insertDependencies([
        { sourceFileId: b, targetFileId: a, kind: "esm" }, // real a→b→a cycle
        { sourceFileId: a, targetFileId: a, kind: "esm" }, // self-loop, ignored
      ]);
      expect(findCycles(db)).toEqual([["a.ts", "b.ts", "a.ts"]]);
    } finally {
      db.close();
    }
  });
});
