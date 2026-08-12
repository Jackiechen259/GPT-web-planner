/**
 * Repository registry (plan §6).
 *
 * Persists the list of registered repositories as JSON at
 * `<dataDir>/repositories.json`. Loaded on start, written atomically (temp
 * file + rename) on every change. A corrupt or unreadable registry file logs a
 * warning and starts empty — the daemon must stay usable even if the file is
 * damaged.
 *
 * Security posture (§6): a repository is registered locally (`enabled`) but is
 * NOT exposed to MCP until `mcpEnabled` is explicitly turned on. Every record
 * carries a `canonicalRootPath` computed with `realpath` so the path sandbox
 * always starts from a symlink-resolved root.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import type { DaemonErrorCode, Repository } from "@repobridge/shared";
import type { Logger } from "../logging/index.js";

/** Filename of the registry within the data directory. */
export const REGISTRY_FILE = "repositories.json";

const REGISTRY_VERSION = 1;

/** Thrown for registry-level failures (missing repository, bad root path). */
export class RepositoryError extends Error {
  readonly code: DaemonErrorCode;
  constructor(code: DaemonErrorCode, message: string) {
    super(message);
    this.name = "RepositoryError";
    this.code = code;
  }
}

export interface AddRepositoryInput {
  name: string;
  rootPath: string;
}

/** Index-status statistics optionally recorded alongside a status change. */
export interface IndexStatusStats {
  fileCount?: number;
  symbolCount?: number;
}

export interface RepositoryRegistry {
  list(): Repository[];
  /**
   * Looks up a repository, throwing REPOSITORY_NOT_FOUND for an unknown id —
   * consistent with the mutating methods. Use {@link find} when the caller
   * wants an optional lookup instead.
   */
  get(id: string): Repository;
  /** Optional lookup: `undefined` for an unknown id, never throws. */
  find(id: string): Repository | undefined;
  add(input: AddRepositoryInput): Repository;
  remove(id: string): void;
  setEnabled(id: string, enabled: boolean): Repository;
  setMcpEnabled(id: string, mcpEnabled: boolean): Repository;
  setIndexStatus(id: string, status: Repository["indexStatus"], stats?: IndexStatusStats): Repository;
  updateStats(id: string, fileCount: number, symbolCount: number): Repository;
}

/** Minimal shape check applied to records loaded from disk. */
function isValidRecord(value: unknown): value is Repository {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.id === "string" &&
    typeof rec.name === "string" &&
    typeof rec.rootPath === "string" &&
    typeof rec.canonicalRootPath === "string" &&
    typeof rec.enabled === "boolean" &&
    typeof rec.mcpEnabled === "boolean"
  );
}

function normalizeLoaded(records: unknown[]): Repository[] {
  const out: Repository[] = [];
  for (const rec of records) {
    if (!isValidRecord(rec)) continue;
    out.push({
      ...rec,
      indexStatus:
        rec.indexStatus === "not_indexed" ||
        rec.indexStatus === "indexing" ||
        rec.indexStatus === "ready" ||
        rec.indexStatus === "error"
          ? rec.indexStatus
          : "not_indexed",
      lastIndexedAt: typeof rec.lastIndexedAt === "string" ? rec.lastIndexedAt : undefined,
      fileCount: typeof rec.fileCount === "number" ? rec.fileCount : 0,
      symbolCount: typeof rec.symbolCount === "number" ? rec.symbolCount : 0,
      createdAt: typeof rec.createdAt === "string" ? rec.createdAt : new Date(0).toISOString(),
      updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date(0).toISOString(),
    });
  }
  return out;
}

/** Reads and validates the registry file, returning [] on any failure. */
function loadRegistry(filePath: string, logger: Logger): Repository[] {
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    const records = Array.isArray(parsed) ? parsed : (parsed as { repositories?: unknown }).repositories;
    if (!Array.isArray(records)) {
      logger.warn("repository registry has an unexpected shape; starting empty", { path: filePath });
      return [];
    }
    const loaded = normalizeLoaded(records);
    if (loaded.length !== records.length) {
      logger.warn("dropped invalid repository records while loading", {
        path: filePath,
        kept: loaded.length,
        total: records.length,
      });
    }
    return loaded;
  } catch (err) {
    logger.warn("repository registry unreadable; starting empty", {
      path: filePath,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/** Writes the registry atomically: temp file, then rename over the target. */
function writeAtomic(filePath: string, repositories: readonly Repository[]): void {
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify({ version: REGISTRY_VERSION, repositories }, null, 2), "utf8");
  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of the temp file.
    }
    throw err;
  }
}

function copy(repo: Repository): Repository {
  return { ...repo };
}

/**
 * Creates the repository registry for `dataDir`, loading any existing registry
 * synchronously. All mutating calls persist immediately.
 */
export function createRepositoryRegistry(dataDir: string, logger: Logger): RepositoryRegistry {
  mkdirSync(dataDir, { recursive: true });
  const filePath = join(dataDir, REGISTRY_FILE);
  const repositories: Repository[] = loadRegistry(filePath, logger);

  const persist = (): void => {
    writeAtomic(filePath, repositories);
  };

  const mustGet = (id: string): Repository => {
    const repo = repositories.find((r) => r.id === id);
    if (repo === undefined) {
      throw new RepositoryError("REPOSITORY_NOT_FOUND", `no repository with id ${id}`);
    }
    return repo;
  };

  const touch = (repo: Repository): Repository => {
    repo.updatedAt = new Date().toISOString();
    persist();
    return copy(repo);
  };

  return {
    list(): Repository[] {
      return repositories.map(copy);
    },

    get(id: string): Repository {
      const repo = mustGet(id);
      return copy(repo);
    },

    find(id: string): Repository | undefined {
      const repo = repositories.find((r) => r.id === id);
      return repo === undefined ? undefined : copy(repo);
    },

    add({ name, rootPath }: AddRepositoryInput): Repository {
      if (typeof rootPath !== "string" || rootPath.trim() === "") {
        throw new RepositoryError("REPOSITORY_ROOT_NOT_FOUND", "a repository root path is required");
      }
      const absolute = resolve(rootPath);
      let canonical: string;
      try {
        canonical = realpathSync(absolute);
      } catch {
        throw new RepositoryError(
          "REPOSITORY_ROOT_NOT_FOUND",
          `repository root does not exist or is not accessible: ${absolute}`,
        );
      }
      const resolvedName = typeof name === "string" && name.trim() !== "" ? name.trim() : basename(canonical);
      const now = new Date().toISOString();
      const repo: Repository = {
        id: randomUUID(),
        name: resolvedName,
        rootPath: absolute,
        canonicalRootPath: canonical,
        enabled: true,
        mcpEnabled: false,
        indexStatus: "not_indexed",
        fileCount: 0,
        symbolCount: 0,
        createdAt: now,
        updatedAt: now,
      };
      repositories.push(repo);
      persist();
      return copy(repo);
    },

    remove(id: string): void {
      const index = repositories.findIndex((r) => r.id === id);
      if (index === -1) {
        throw new RepositoryError("REPOSITORY_NOT_FOUND", `no repository with id ${id}`);
      }
      repositories.splice(index, 1);
      persist();
    },

    setEnabled(id: string, enabled: boolean): Repository {
      const repo = mustGet(id);
      repo.enabled = enabled;
      return touch(repo);
    },

    setMcpEnabled(id: string, mcpEnabled: boolean): Repository {
      const repo = mustGet(id);
      repo.mcpEnabled = mcpEnabled;
      return touch(repo);
    },

    setIndexStatus(id: string, status: Repository["indexStatus"], stats: IndexStatusStats = {}): Repository {
      const repo = mustGet(id);
      repo.indexStatus = status;
      if (status === "ready") repo.lastIndexedAt = new Date().toISOString();
      if (stats.fileCount !== undefined) repo.fileCount = stats.fileCount;
      if (stats.symbolCount !== undefined) repo.symbolCount = stats.symbolCount;
      return touch(repo);
    },

    updateStats(id: string, fileCount: number, symbolCount: number): Repository {
      const repo = mustGet(id);
      repo.fileCount = fileCount;
      repo.symbolCount = symbolCount;
      return touch(repo);
    },
  };
}
