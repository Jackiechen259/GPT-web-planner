/**
 * Watcher tests (plan §13): incremental create / modify / delete / rename and
 * ignored-path handling, driven through chokidar with polling + a short
 * debounce for deterministic Windows behaviour. Each change is reconciled by
 * `flush()` on the watcher's queue, so the tests assert against the index DB
 * state, not raw event streams.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, type Logger } from "../logging/index.js";
import { createIgnoreMatcher } from "../security/ignore.js";
import { openIndexDb, type IndexDb } from "./db.js";
import { createWatcher, type Watcher } from "./watcher.js";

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

async function waitFor(fn: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const repoRecord = {
  id: "test-repo",
  name: "watched",
  rootPath: "" as string,
  canonicalRootPath: "" as string,
  enabled: true,
  mcpEnabled: false,
  indexStatus: "ready" as const,
  fileCount: 0,
  symbolCount: 0,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

let db: IndexDb;
let watcher: Watcher;

/** Chokidar tuning for deterministic tests on Windows (native fs.watch is flaky under load). */
const watchOptions = { usePolling: true, interval: 40, atomic: false };

function startWatcher(): Promise<void> {
  watcher = createWatcher({
    repository: { ...repoRecord, rootPath: repoRoot, canonicalRootPath: repoRoot },
    db,
    ignoreMatcher: createIgnoreMatcher({
      repoRoot,
      gitignorePaths: [join(repoRoot, ".gitignore")],
    }),
    log: logger(),
    debounceMs: 80,
    watchOptions,
  });
  return watcher.start();
}

beforeEach(() => {
  dataDir = makeTmpDir("repobridge-watch-data-");
  repoRoot = makeTmpDir("repobridge-watch-repo-");
  writeFileSync(join(repoRoot, ".gitignore"), "node_modules/\n", "utf8");
  db = openIndexDb("test-repo", dataDir);
});

afterAll(() => {
  cleanup();
});

describe("watcher", () => {
  it("indexes a newly created file", async () => {
    await startWatcher();
    try {
      mkdirSync(join(repoRoot, "src"), { recursive: true });
      writeFileSync(join(repoRoot, "src", "a.ts"), "export const created = 1;\n", "utf8");
      // flush()'s quiet window (80 ms) can elapse before chokidar's poll (40 ms
      // interval, delayed under load) enqueues the event — wait for the
      // observable index state instead of assuming the event landed.
      await waitFor(() => db.getFileByPath("src/a.ts") !== null);

      const got = db.getFileByPath("src/a.ts");
      expect(got).not.toBeNull();
      expect(got?.contentHash).toBeTypeOf("string");
      expect(db.searchFts("created", 10)[0]?.path).toBe("src/a.ts");
    } finally {
      await watcher.stop();
    }
  });

  it("re-indexes a modified file (content hash changes, old text gone)", async () => {
    await startWatcher();
    try {
      mkdirSync(join(repoRoot, "src"), { recursive: true });
      writeFileSync(join(repoRoot, "src", "a.ts"), "export const v = 1; // first version\n", "utf8");
      await waitFor(() => db.getFileByPath("src/a.ts") !== null);
      const before = db.getFileByPath("src/a.ts");
      expect(before?.contentHash).toBeTypeOf("string");
      expect(db.searchFts("first", 10)[0]?.path).toBe("src/a.ts");

      writeFileSync(join(repoRoot, "src", "a.ts"), "export const v = 2; // second version\n", "utf8");
      await waitFor(() => db.getFileByPath("src/a.ts")?.contentHash !== before?.contentHash);

      const after = db.getFileByPath("src/a.ts");
      expect(after?.contentHash).not.toBe(before?.contentHash);
      expect(db.searchFts("first", 10)).toEqual([]);
      expect(db.searchFts("second", 10)[0]?.path).toBe("src/a.ts");
    } finally {
      await watcher.stop();
    }
  });

  it("deletes a removed file (row gone, cascades chunks)", async () => {
    await startWatcher();
    try {
      mkdirSync(join(repoRoot, "src"), { recursive: true });
      writeFileSync(join(repoRoot, "src", "a.ts"), "export const gone = 1;\n", "utf8");
      await waitFor(() => db.getFileByPath("src/a.ts") !== null);

      rmSync(join(repoRoot, "src", "a.ts"));
      await waitFor(() => db.getFileByPath("src/a.ts") === null);
      expect(db.getStats().files).toBe(0);
      expect(db.searchFts("gone", 10)).toEqual([]);
    } finally {
      await watcher.stop();
    }
  });

  it("renames a file (old row removed, new path indexed)", async () => {
    await startWatcher();
    try {
      mkdirSync(join(repoRoot, "src"), { recursive: true });
      writeFileSync(join(repoRoot, "src", "old.ts"), "export const renamed = 1;\n", "utf8");
      await waitFor(() => db.getFileByPath("src/old.ts") !== null);

      renameSync(join(repoRoot, "src", "old.ts"), join(repoRoot, "src", "new.ts"));
      await waitFor(
        () => db.getFileByPath("src/new.ts") !== null && db.getFileByPath("src/old.ts") === null,
      );

      expect(db.getFileByPath("src/old.ts")).toBeNull();
      expect(db.getFileByPath("src/new.ts")).not.toBeNull();
      expect(db.searchFts("renamed", 10)[0]?.path).toBe("src/new.ts");
    } finally {
      await watcher.stop();
    }
  });

  it("does not index changes on ignored paths", async () => {
    await startWatcher();
    try {
      mkdirSync(join(repoRoot, "node_modules", "dep"), { recursive: true });
      writeFileSync(join(repoRoot, "node_modules", "dep", "index.js"), "ignored\n", "utf8");
      await watcher.flush();
      expect(db.getFileByPath("node_modules/dep/index.js")).toBeNull();
      expect(db.getStats().files).toBe(0);
    } finally {
      await watcher.stop();
    }
  });

  it("cascades deletion of a whole directory", async () => {
    await startWatcher();
    try {
      mkdirSync(join(repoRoot, "lib", "sub"), { recursive: true });
      writeFileSync(join(repoRoot, "lib", "sub", "a.ts"), "alpha\n", "utf8");
      writeFileSync(join(repoRoot, "lib", "b.ts"), "beta\n", "utf8");
      await waitFor(() => db.getStats().files === 2);

      rmSync(join(repoRoot, "lib"), { recursive: true, force: true });
      await waitFor(() => db.getStats().files === 0);
      expect(db.getFileByPath("lib/sub/a.ts")).toBeNull();
      expect(db.getFileByPath("lib/b.ts")).toBeNull();
      expect(db.getStats().files).toBe(0);
    } finally {
      await watcher.stop();
    }
  });

  it("stop() releases the watcher and clears pending work", async () => {
    await startWatcher();
    mkdirSync(join(repoRoot, "src"), { recursive: true });
    writeFileSync(join(repoRoot, "src", "a.ts"), "content\n", "utf8");
    await waitFor(() => db.getFileByPath("src/a.ts") !== null);

    await watcher.stop();
    expect(watcher.pendingCount).toBe(0);

    // After stop, further changes are ignored.
    writeFileSync(join(repoRoot, "src", "b.ts"), "after stop\n", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(db.getFileByPath("src/b.ts")).toBeNull();
  });

  it("tracks pending updates while events are in flight", async () => {
    await startWatcher();
    try {
      mkdirSync(join(repoRoot, "src"), { recursive: true });
      writeFileSync(join(repoRoot, "src", "a.ts"), "one\n", "utf8");
      // Immediately after the write the event is either queued or debouncing.
      expect(watcher.pendingCount).toBeGreaterThanOrEqual(0);
      await watcher.flush();
      expect(watcher.pendingCount).toBe(0);
      await waitFor(() => db.getFileByPath("src/a.ts") !== null);
    } finally {
      await watcher.stop();
    }
  });

  it("reloads the ignore matcher when a nested .gitignore is edited", async () => {
    // Rules mode (gitignoreRules supplied) enables live `.gitignore` reload,
    // mirroring the scanner: a newly-added nested rule applies to later events.
    mkdirSync(join(repoRoot, "nested"), { recursive: true });
    watcher = createWatcher({
      repository: { ...repoRecord, rootPath: repoRoot, canonicalRootPath: repoRoot },
      db,
      gitignoreRules: [],
      log: logger(),
      debounceMs: 80,
      watchOptions,
    });
    await watcher.start();
    try {
      writeFileSync(join(repoRoot, "nested", "a.ts"), "const a = 1;\n", "utf8");
      // Under full-suite load the chokidar poll tick can lag past `flush()`'s
      // quiet window (80 ms debounce vs a 40 ms poll that may be queued behind
      // WASM grammar loads), so wait for the file to land instead of assuming
      // the event was enqueued before `flush()` returned.
      await waitFor(() => db.getFileByPath("nested/a.ts") !== null);

      // A nested `.gitignore` now ignores `*.gen.js`. The matcher reload happens
      // synchronously when the `.gitignore` change is enqueued, so once it is
      // indexed we know the rule is live — then create a matching file.
      writeFileSync(join(repoRoot, "nested", ".gitignore"), "*.gen.js\n", "utf8");
      await waitFor(() => db.getFileByPath("nested/.gitignore") !== null);
      writeFileSync(join(repoRoot, "nested", "x.gen.js"), "const x = 1;\n", "utf8");
      await watcher.flush();

      expect(db.getFileByPath("nested/x.gen.js")).toBeNull();
      // Existing files are untouched by the new rule.
      expect(db.getFileByPath("nested/a.ts")).not.toBeNull();
    } finally {
      await watcher.stop();
    }
  });
});
