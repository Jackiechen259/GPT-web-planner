/**
 * Index service (plan §13, §28) — thin orchestration tying the registry, the
 * per-repository index database, the scanner and the watcher together.
 *
 * `startIndexing` runs a full scan (which clears and repopulates the index) and
 * then starts the incremental watcher so the index stays fresh. Indexing is
 * NOT auto-started on app boot here — the host wires that up in a later task —
 * this module only exposes the functions.
 */
import type { Repository } from "@repobridge/shared";
import type { Logger } from "../logging/index.js";
import { LANGUAGES } from "../security/classify.js";
import type { RepositoryRegistry } from "../repository/registry.js";
import { configureGrammarDirs } from "../symbols/grammar.js";
import { openIndexDb, type IndexDb } from "./db.js";
import { scanRepository, type ScanSummary } from "./scanner.js";
import { createWatcher, type Watcher } from "./watcher.js";

/** The §28 status field set, as exposed to the host/MCP layer. */
export interface IndexStatus {
  repositoryId: string;
  indexStatus: Repository["indexStatus"];
  indexedFiles: number;
  symbols: number;
  dependencies: number;
  chunks: number;
  lastIndexedAt?: string;
  pendingUpdates: number;
  lastError?: string;
  supportedLanguages: string[];
}

export interface IndexService {
  /** Full index (clears + rescans) and starts the incremental watcher. */
  startIndexing(repositoryId: string): Promise<ScanSummary>;
  /** Alias for startIndexing — a full reindex is a full rescan. */
  scheduleFullReindex(repositoryId: string): Promise<ScanSummary>;
  getIndexStatus(repositoryId: string): IndexStatus;
  /** Stops the watcher and closes the index database for one repository. */
  stopForRepository(repositoryId: string): Promise<void>;
  /** Stops every watcher and closes every index database (shutdown, §54). */
  stopWatchers(): Promise<void>;
}

export interface IndexServiceOptions {
  dataDir: string;
  registry: RepositoryRegistry;
  logger: Logger;
  /** User custom ignore rules applied during scans and watched changes. */
  extraPatterns?: readonly string[];
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createIndexService(options: IndexServiceOptions): IndexService {
  const { dataDir, registry, logger } = options;
  const extraPatterns: string[] = [...(options.extraPatterns ?? [])];
  const dbs = new Map<string, IndexDb>();
  const watchers = new Map<string, Watcher>();

  // Point the tree-sitter grammar loader at the daemon data dir so the
  // standalone executable can find the shipped grammar WASM files.
  configureGrammarDirs(dataDir, logger);

  const stopForRepository = async (repositoryId: string): Promise<void> => {
    const watcher = watchers.get(repositoryId);
    if (watcher !== undefined) {
      await watcher.stop();
      watchers.delete(repositoryId);
    }
    const db = dbs.get(repositoryId);
    if (db !== undefined) {
      db.close();
      dbs.delete(repositoryId);
    }
  };

  async function startIndexing(repositoryId: string): Promise<ScanSummary> {
    const repo = registry.get(repositoryId); // throws REPOSITORY_NOT_FOUND if unknown
    registry.setIndexStatus(repositoryId, "indexing");
    // A reindex replaces any prior watcher/db for this repository.
    await stopForRepository(repositoryId);

    const db = openIndexDb(repositoryId, dataDir);
    dbs.set(repositoryId, db);
    const repoLogger = logger.child({ repositoryId });

    try {
      const summary = await scanRepository({
        repository: repo,
        db,
        log: repoLogger,
        extraPatterns,
        onProgress: (phase, percent) =>
          repoLogger.debug("index progress", { phase, percent }),
      });
      registry.setIndexStatus(repositoryId, "ready", {
        fileCount: summary.filesIndexed,
        symbolCount: summary.symbolsExtracted,
      });
      const watcher = createWatcher({
        repository: repo,
        db,
        // The scan surfaces the `.gitignore` rules it discovered (including
        // nested ones); the watcher builds its matcher from them and reloads
        // on `.gitignore` edits, so incremental indexing matches the full scan.
        gitignoreRules: summary.gitignoreRules,
        extraPatterns,
        log: repoLogger,
      });
      watchers.set(repositoryId, watcher);
      await watcher.start();
      return summary;
    } catch (err) {
      db.setMetadata("last_error", errMessage(err));
      registry.setIndexStatus(repositoryId, "error");
      await stopForRepository(repositoryId);
      throw err;
    }
  }

  function getIndexStatus(repositoryId: string): IndexStatus {
    const repo = registry.get(repositoryId);
    const db = dbs.get(repositoryId);
    const watcher = watchers.get(repositoryId);
    const stats = db === undefined ? undefined : db.getStats();
    return {
      repositoryId,
      indexStatus: repo.indexStatus,
      indexedFiles: stats?.files ?? 0,
      symbols: stats?.symbols ?? 0,
      dependencies: stats?.dependencies ?? 0,
      chunks: stats?.chunks ?? 0,
      lastIndexedAt: repo.lastIndexedAt,
      pendingUpdates: watcher?.pendingCount ?? 0,
      lastError: db?.getMetadata("last_error") ?? undefined,
      supportedLanguages: [...new Set(Object.values(LANGUAGES))].sort(),
    };
  }

  return {
    startIndexing,
    scheduleFullReindex: startIndexing,
    getIndexStatus,

    async stopForRepository(repositoryId: string): Promise<void> {
      await stopForRepository(repositoryId);
    },

    async stopWatchers(): Promise<void> {
      for (const watcher of watchers.values()) {
        await watcher.stop();
      }
      watchers.clear();
      for (const db of dbs.values()) {
        db.close();
      }
      dbs.clear();
    },
  };
}
