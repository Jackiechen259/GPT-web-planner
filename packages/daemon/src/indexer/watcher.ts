/**
 * Incremental repository watcher (plan §13).
 *
 * Uses **chokidar** (verified under Bun standalone) to watch the repository
 * root, ignoring the ignore matcher's rules and never following symlinks
 * (sandbox §7). Rapid editor writes are coalesced by a per-path trailing
 * debounce (default 300 ms); events are processed sequentially through a FIFO
 * queue so a slow file never races a later one.
 *
 * Each change is reconciled by re-stating the path rather than trusting the
 * event name: an existing file is re-indexed (metadata → content → chunks via
 * the scanner's `indexFile`), a missing file cascades its rows out of the
 * index, and a removed directory removes every indexed file beneath it.
 *
 * Resilience: per-event errors are logged and swallowed, a disappearing path is
 * never fatal, and `stop()` releases all watchers and clears pending timers.
 */
import { existsSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import chokidar, { type ChokidarOptions, type FSWatcher } from "chokidar";
import type { Repository } from "@repobridge/shared";
import type { Logger } from "../logging/index.js";
import {
  createGitignoreRuleMatcher,
  loadGitignorePatterns,
  neverIgnoreMatcher,
  type GitignoreRule,
  type IgnoreMatcher,
} from "../security/ignore.js";
import type { IndexDb } from "./db.js";
import { indexFile } from "./scanner.js";
import { extractAndStoreSymbols, SYMBOL_MAX_BYTES } from "../symbols/index.js";
import { updateFileDependencies } from "../dependency/index.js";

export type WatcherEvent = "add" | "change" | "unlink" | "addDir" | "unlinkDir";
export type WatcherAction = "indexed" | "deleted" | "removed" | "none";

export interface WatcherChange {
  repositoryId: string;
  relPath: string;
  event: WatcherEvent;
  action: WatcherAction;
  error?: string;
}

export interface WatcherOptions {
  repository: Repository;
  db: IndexDb;
  /**
   * Ready-made ignore matcher. Ignored when {@link WatcherOptions.gitignoreRules}
   * is provided — the watcher then builds and owns the matcher so `.gitignore`
   * edits can reload it, mirroring the scanner.
   */
  ignoreMatcher?: IgnoreMatcher;
  log: Logger;
  /** Called after each processed event. */
  onChange?: (change: WatcherChange) => void;
  /** Trailing per-path debounce in ms (default 300). */
  debounceMs?: number;
  /** Chokidar options to merge (tests force polling / low latency here). */
  watchOptions?: ChokidarOptions;
  /**
   * Repository `.gitignore` rules discovered by the scanner (closest-wins).
   * When provided, the watcher owns its ignore matcher and reloads it on
   * `.gitignore` file changes, so incremental indexing honors the same rules a
   * full scan applied — including nested `.gitignore` files.
   */
  gitignoreRules?: readonly GitignoreRule[];
  /** User custom ignore rules, applied after repo `.gitignore` rules. */
  extraPatterns?: readonly string[];
}

export interface Watcher {
  start(): Promise<void>;
  /** Stops watching, clears pending timers, awaits the queue, closes chokidar. */
  stop(): Promise<void>;
  /** Resolves once pending debounce timers have fired and the queue drained. */
  flush(): Promise<void>;
  /** Queued tasks + pending debounce timers. */
  readonly pendingCount: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isErrno(err: unknown, code: string): boolean {
  return (
    typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === code
  );
}

export function createWatcher(options: WatcherOptions): Watcher {
  const { repository, db, log, onChange } = options;
  const root = repository.canonicalRootPath;
  const debounceMs = options.debounceMs ?? 300;

  // When the scanner surfaced `.gitignore` rules, the watcher owns the matcher
  // so a `.gitignore` edit can reload it (mirroring the scanner's tracker).
  // Otherwise callers pass a ready-made matcher (tests do this).
  const extraPatterns = [...(options.extraPatterns ?? [])];
  const gitignoreRules: GitignoreRule[] =
    options.gitignoreRules === undefined ? [] : [...options.gitignoreRules];
  let ignoreMatcher: IgnoreMatcher;
  if (options.gitignoreRules !== undefined) {
    ignoreMatcher = createGitignoreRuleMatcher(gitignoreRules, extraPatterns);
  } else {
    ignoreMatcher = options.ignoreMatcher ?? neverIgnoreMatcher();
  }
  const canReloadGitignore = options.gitignoreRules !== undefined;

  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const queue: Array<() => Promise<void>> = [];
  let processing = false;
  let closed = false;
  let chokidarWatcher: FSWatcher | null = null;
  let lastEventAt = Date.now(); // "an event just arrived" so the first flush settles

  const isGitignorePath = (rel: string): boolean =>
    rel === ".gitignore" || rel.endsWith("/.gitignore");

  /** Repo-relative directory a `.gitignore` at `rel` scopes its rules to. */
  const gitignoreScopeDir = (rel: string): string =>
    rel === ".gitignore" ? "" : dirname(rel).replace(/\\/g, "/");

  /**
   * Re-reads a changed/removed `.gitignore` and rebuilds the matcher, so the
   * watcher converges on the same ignore rules a rescan would apply.
   */
  const reloadGitignoreRule = (event: WatcherEvent, rel: string, abs: string): void => {
    const dir = gitignoreScopeDir(rel);
    const existing = gitignoreRules.findIndex((r) => r.dir === dir);
    if (existing >= 0) gitignoreRules.splice(existing, 1);
    if (event !== "unlink") {
      let patterns: string[] = [];
      try {
        patterns = loadGitignorePatterns(abs);
      } catch (err) {
        log.warn("watcher: failed to reload .gitignore", { rel, error: errMessage(err) });
      }
      if (patterns.length > 0) gitignoreRules.push({ dir, patterns });
    }
    ignoreMatcher = createGitignoreRuleMatcher(gitignoreRules, extraPatterns);
  };

  /**
   * Converts an absolute path to a repo-relative one: `""` for the root itself,
   * `null` when the path is outside the repository.
   */
  const toRel = (absPath: string): string | null => {
    const rel = relative(root, absPath).replace(/\\/g, "/");
    if (rel === "" ) return "";
    if (rel === ".." || rel.startsWith("../")) return null;
    return rel;
  };

  const isIgnoredPath = (rel: string): boolean => {
    // Probe both ways: dir-only patterns need a trailing slash, and a file under
    // an ignored directory must be pruned even when probed as a file.
    return ignoreMatcher.isIgnored(rel, true) || ignoreMatcher.isIgnored(rel, false);
  };

  const applyChange = async (event: WatcherEvent, rel: string): Promise<void> => {
    const abs = join(root, rel);

    if (event === "unlinkDir") {
      try {
        if (!existsSync(abs)) {
          const removed = db.deleteFilesByDirPrefix(rel);
          onChange?.({ repositoryId: repository.id, relPath: rel, event, action: "removed" });
          if (removed > 0) {
            log.debug("watcher removed directory from index", { rel, removed });
          }
        }
      } catch (err) {
        onChange?.({
          repositoryId: repository.id,
          relPath: rel,
          event,
          action: "none",
          error: errMessage(err),
        });
      }
      return;
    }

    let st;
    try {
      st = statSync(abs);
    } catch (err) {
      if (isErrno(err, "ENOENT")) {
        // File vanished → cascade it out of the index.
        try {
          db.deleteFile(rel);
          onChange?.({ repositoryId: repository.id, relPath: rel, event, action: "deleted" });
        } catch (innerErr) {
          onChange?.({
            repositoryId: repository.id,
            relPath: rel,
            event,
            action: "none",
            error: errMessage(innerErr),
          });
        }
      } else {
        log.warn("watcher: cannot stat changed path", { rel, error: errMessage(err) });
        onChange?.({
          repositoryId: repository.id,
          relPath: rel,
          event,
          action: "none",
          error: errMessage(err),
        });
      }
      return;
    }

    if (st.isFile()) {
      try {
        const result = await indexFile(abs, rel);
        if (!result.ok) {
          throw new Error(result.message);
        }
        db.withTransaction(() => {
          const id = db.upsertFile(result.record);
          db.replaceFileChunks(id, result.record.path, result.chunks);
        });
        // Keep symbols/imports in sync with content: re-extract after the chunks
        // are stored, reconstructing the source from the chunks (lossless \n-join).
        if (
          result.record.language !== undefined &&
          result.record.size <= SYMBOL_MAX_BYTES &&
          result.chunks.length > 0
        ) {
          try {
            const source = result.chunks.map((c) => c.content).join("\n");
            const store = await extractAndStoreSymbols({
              db,
              fileRecord: result.record,
              source,
              language: result.record.language,
            });
            if (store.ok) {
              // Rebuild this file's outgoing dependency edges from the freshly
              // stored, resolved imports (delete-then-insert — no stale edges).
              // We rebuild from the stored rows (via `updateFileDependencies`)
              // rather than re-resolving the raw imports through
              // `extractAndStoreDependencies`: `extractAndStoreSymbols` already
              // resolved them, so this avoids a second resolution pass.
              const file = db.getFileByPath(result.record.path);
              if (file !== null) updateFileDependencies(db, file.id);
            }
          } catch (err) {
            // Symbol extraction must never take a content update down.
            log.warn("watcher: symbol re-extraction failed", { rel, error: errMessage(err) });
          }
        }
        onChange?.({ repositoryId: repository.id, relPath: rel, event, action: "indexed" });
        log.debug("watcher indexed change", { rel, size: result.record.size });
      } catch (err) {
        log.warn("watcher: failed to index changed file", { rel, error: errMessage(err) });
        onChange?.({
          repositoryId: repository.id,
          relPath: rel,
          event,
          action: "none",
          error: errMessage(err),
        });
      }
    }
    // Newly added directories need no action — the files under them emit their
    // own `add` events.
  };

  const drain = async (): Promise<void> => {
    if (processing) return;
    processing = true;
    try {
      while (queue.length > 0) {
        const task = queue.shift();
        if (task === undefined) break;
        try {
          await task();
        } catch (err) {
          // Queue tasks are already guarded, but never let a bug take the
          // watcher loop down.
          log.warn("watcher: event processing failed", { error: errMessage(err) });
        }
      }
    } finally {
      processing = false;
    }
  };

  const enqueue = (event: WatcherEvent, absPath: string): void => {
    if (closed) return;
    const rel = toRel(absPath);
    if (rel === null || rel === "") return; // outside the repo, or the root itself
    if (rel === ".git" || rel.startsWith(".git/")) return;
    // A `.gitignore` edit must update the matcher before any later event for a
    // file beneath it is evaluated — reload eagerly, at enqueue time.
    if (canReloadGitignore && isGitignorePath(rel)) {
      reloadGitignoreRule(event, rel, absPath);
    }
    if (isIgnoredPath(rel)) return;

    lastEventAt = Date.now();
    const existing = timers.get(rel);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      timers.delete(rel);
      queue.push(() => applyChange(event, rel));
      void drain();
    }, debounceMs);
    timers.set(rel, timer);
  };

  const start = async (): Promise<void> => {
    if (chokidarWatcher !== null) return;
    chokidarWatcher = chokidar.watch(root, {
      ignoreInitial: true,
      followSymlinks: false,
      ignored: (absPath: string): boolean => {
        const rel = toRel(absPath);
        if (rel === null) return true; // outside the repo — never watch it
        if (rel === "") return false; // the root itself must not be pruned
        if (rel === ".git" || rel.startsWith(".git/")) return true;
        // Probe both ways: dir-only patterns need a trailing slash, and a file
        // under an ignored directory must be pruned even when probed as a file.
        return isIgnoredPath(rel);
      },
      ...options.watchOptions,
    });
    chokidarWatcher.on("add", (p) => enqueue("add", p));
    chokidarWatcher.on("change", (p) => enqueue("change", p));
    chokidarWatcher.on("unlink", (p) => enqueue("unlink", p));
    chokidarWatcher.on("addDir", (p) => enqueue("addDir", p));
    chokidarWatcher.on("unlinkDir", (p) => enqueue("unlinkDir", p));
    chokidarWatcher.on("error", (err) => log.warn("watcher: chokidar error", { error: errMessage(err) }));

    await new Promise<void>((resolve, reject) => {
      const w = chokidarWatcher;
      if (w === null) return reject(new Error("watcher not initialised"));
      w.once("ready", () => resolve());
      w.once("error", (err) => reject(err));
    });
  };

  const flush = async (): Promise<void> => {
    // Resolve only once the system has been quiet for a full debounce window.
    // The quiet clock starts when flush is called, so a filesystem change made
    // just before flush has time to reach chokidar and be enqueued; every
    // event that arrives during the wait extends the clock, so a burst of
    // writes is drained as one. Tests rely on this determinism.
    const flushStartedAt = Date.now();
    let quietSince = flushStartedAt;
    for (;;) {
      if (lastEventAt > quietSince) quietSince = lastEventAt;
      if (timers.size === 0 && !processing && queue.length === 0 && Date.now() - quietSince >= debounceMs) {
        return;
      }
      await sleep(5);
    }
  };

  const stop = async (): Promise<void> => {
    closed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    await flush();
    if (chokidarWatcher !== null) {
      await chokidarWatcher.close();
      chokidarWatcher = null;
    }
  };

  return {
    start,
    stop,
    flush,
    get pendingCount(): number {
      return queue.length + timers.size;
    },
  };
}
