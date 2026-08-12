/**
 * Daemon settings service (plan §49, §50).
 *
 * Runtime-configurable daemon settings persisted as JSON at
 * `<dataDir>/settings.json`. Unlike the launch-time {@link DaemonConfig}, these
 * are user-facing values the desktop UI edits on the Security/Settings pages
 * and the management API (`GET/PUT /api/settings`) exposes.
 *
 * Design:
 *  - `DEFAULT_SETTINGS` is frozen and uses the shared §50 constants verbatim,
 *    so a fresh daemon enforces exactly the plan defaults.
 *  - `get()` returns a copy of the current settings; `update(partial)` validates
 *    the partial (numbers bounded, soft ≤ hard, enums checked, unknown keys
 *    rejected), merges it onto the current values, and persists atomically
 *    (temp file + rename). A corrupt or unreadable file degrades to defaults
 *    with a warning — the daemon must stay usable even if the file is damaged.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  HARD_MAX_DIRECTORY_ENTRIES,
  HARD_MAX_READ_BYTES,
  HARD_MAX_READ_LINES,
  HARD_MAX_SEARCH_RESULTS,
  MAX_DEPENDENCY_DEPTH,
  MAX_DEPENDENCY_NODES,
  MAX_DIRECTORY_ENTRIES,
  MAX_GIT_DIFF_BYTES,
  MAX_READ_BYTES,
  MAX_READ_LINES,
  MAX_SEARCH_RESULTS,
} from "@repobridge/shared";
import type { Logger } from "../logging/index.js";

/** Filename of the settings store within the data directory. */
export const SETTINGS_FILE = "settings.json";

/**
 * Symlink policy (Security page). `follow-in-repo` follows symlinks that stay
 * inside the repository (the realpath-based sandbox still blocks escapes);
 * `block` refuses symlinked entries outright. The default is `block` — the
 * safest posture — until a later task wires enforcement into the path layer.
 */
export type SymlinkPolicy = "follow-in-repo" | "block";

/** Hidden-file policy (Security page): index hidden files or skip them. */
export type HiddenFilePolicy = "index" | "skip";

/** Runtime-configurable daemon settings (§49). */
export interface DaemonSettings {
  /** Soft default budget for a single read (lines), §50. */
  maxReadLines: number;
  /** Absolute line cap no read request may exceed, §50. */
  hardMaxReadLines: number;
  /** Soft default byte budget for a single read, §50. */
  maxReadBytes: number;
  /** Soft default result budget for searches/symbol lookups, §50. */
  maxSearchResults: number;
  /** Absolute cap no search request may exceed, §50. */
  hardMaxSearchResults: number;
  /** Soft default budget for a directory tree listing, §50. */
  maxDirectoryEntries: number;
  /** Absolute cap no listing may exceed, §50. */
  hardMaxDirectoryEntries: number;
  /** Node budget for dependency tracing, §50. */
  maxDependencyNodes: number;
  /** Depth budget for dependency tracing, §50. */
  maxDependencyDepth: number;
  /** Byte budget for a git diff before it is truncated, §50. */
  maxGitDiffBytes: number;
  /** Audit rows older than this many days are purged on startup, §49. */
  auditRetentionDays: number;
  /** User custom ignore rules, appended to the daemon defaults, §9. */
  customIgnorePatterns: string[];
  /** Extra sensitive-file denylist globs, added to the §8 defaults. */
  extraSensitivePatterns: string[];
  /** Explicit path to a git binary (Security page; overrides PATH resolution). */
  gitPath?: string;
  /** Explicit path to a ripgrep binary (Security page). */
  rgPath?: string;
  /** How symlinked entries are treated (Security page). */
  symlinkPolicy: SymlinkPolicy;
  /** How hidden files are treated when indexing (Security page). */
  hiddenFilePolicy: HiddenFilePolicy;
}

/** The plan §49/§50 defaults, verbatim from the shared constants. */
export const DEFAULT_SETTINGS: Readonly<DaemonSettings> = Object.freeze({
  maxReadLines: MAX_READ_LINES,
  hardMaxReadLines: HARD_MAX_READ_LINES,
  maxReadBytes: MAX_READ_BYTES,
  maxSearchResults: MAX_SEARCH_RESULTS,
  hardMaxSearchResults: HARD_MAX_SEARCH_RESULTS,
  maxDirectoryEntries: MAX_DIRECTORY_ENTRIES,
  hardMaxDirectoryEntries: HARD_MAX_DIRECTORY_ENTRIES,
  maxDependencyNodes: MAX_DEPENDENCY_NODES,
  maxDependencyDepth: MAX_DEPENDENCY_DEPTH,
  maxGitDiffBytes: MAX_GIT_DIFF_BYTES,
  auditRetentionDays: 30,
  customIgnorePatterns: [],
  extraSensitivePatterns: [],
  symlinkPolicy: "block",
  hiddenFilePolicy: "index",
});

/** Thrown for an invalid partial settings update (validated on write). */
export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsError";
  }
}

/** Persisted settings store: in-memory copy plus an atomic JSON file. */
export interface SettingsStore {
  /** The current settings, as a copy (callers may not mutate internal state). */
  get(): DaemonSettings;
  /**
   * Validates `partial` (numbers bounded, soft ≤ hard, enums checked, unknown
   * keys rejected), merges it onto the current settings, persists atomically,
   * and returns the updated settings. Throws {@link SettingsError} on invalid
   * input; nothing is persisted on failure.
   */
  update(partial: Partial<DaemonSettings>): DaemonSettings;
  /** Absolute path of the persisted JSON file. */
  path: string;
}

/** Absolute sanity ceiling for count-like limits (lines, results, entries). */
const SANITY_MAX_COUNT = 1_000_000;
/** Absolute sanity ceiling for dependency depth. */
const SANITY_MAX_DEPTH = 100;
/** Absolute sanity ceiling for a git diff byte budget (64 MiB). */
const SANITY_MAX_GIT_DIFF_BYTES = 64 * 1024 * 1024;
/** Absolute sanity ceiling for the audit retention window (10 years). */
const SANITY_MAX_RETENTION_DAYS = 3_650;
/** Cap on the number of custom/sensitive pattern entries a user may set. */
const MAX_PATTERN_ENTRIES = 500;
/** Cap on the length of a single pattern entry. */
const MAX_PATTERN_LENGTH = 1_000;

const SYMLINK_POLICIES: ReadonlySet<string> = new Set(["follow-in-repo", "block"]);
const HIDDEN_FILE_POLICIES: ReadonlySet<string> = new Set(["index", "skip"]);

/** Numeric field families with their shared soft/hard defaults. */
const COUNT_FIELDS: ReadonlyArray<{
  soft: keyof DaemonSettings;
  hard: keyof DaemonSettings;
}> = [
  { soft: "maxReadLines", hard: "hardMaxReadLines" },
  { soft: "maxSearchResults", hard: "hardMaxSearchResults" },
  { soft: "maxDirectoryEntries", hard: "hardMaxDirectoryEntries" },
];

/** Validates one count field in a partial, bound to `[1, sanityCap]`. */
function validateCount(
  value: unknown,
  field: string,
  sanityCap: number,
): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new SettingsError(`${field} must be an integer`);
  }
  if (value < 1) {
    throw new SettingsError(`${field} must be at least 1`);
  }
  if (value > sanityCap) {
    throw new SettingsError(`${field} must not exceed ${sanityCap}`);
  }
  return value;
}

/** Validates a soft/hard pair in a partial against the merged (current) state. */
function validatePair(
  current: DaemonSettings,
  partial: Record<string, unknown>,
  pair: { soft: keyof DaemonSettings; hard: keyof DaemonSettings },
): void {
  const softValue = partial[pair.soft];
  const hardValue = partial[pair.hard];
  if (softValue !== undefined && hardValue !== undefined) {
    if ((softValue as number) > (hardValue as number)) {
      throw new SettingsError(`${String(pair.soft)} must not exceed ${String(pair.hard)}`);
    }
    return;
  }
  if (softValue !== undefined && (softValue as number) > (current[pair.hard] as number)) {
    throw new SettingsError(`${String(pair.soft)} must not exceed ${String(pair.hard)}`);
  }
  if (hardValue !== undefined && (hardValue as number) < (current[pair.soft] as number)) {
    throw new SettingsError(`${String(pair.hard)} must be at least ${String(pair.soft)}`);
  }
}

/** Validates a pattern array: strings, trimmed, non-empty, bounded count/length. */
function validatePatternArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw new SettingsError(`${field} must be an array of strings`);
  }
  if (value.length > MAX_PATTERN_ENTRIES) {
    throw new SettingsError(`${field} must not contain more than ${MAX_PATTERN_ENTRIES} entries`);
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      throw new SettingsError(`${field} entries must be strings`);
    }
    const trimmed = entry.trim();
    if (trimmed === "") {
      throw new SettingsError(`${field} entries must not be empty`);
    }
    if (trimmed.length > MAX_PATTERN_LENGTH) {
      throw new SettingsError(`${field} entries must not exceed ${MAX_PATTERN_LENGTH} characters`);
    }
    out.push(trimmed);
  }
  return out;
}

/** Validates a `gitPath`/`rgPath` value: undefined or a non-empty string. */
function validateOptionalPath(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new SettingsError(`${field} must be a non-empty string when set`);
  }
  return value.trim();
}

/** Validates an enum value against the allowed set. */
function validateEnum<T extends string>(
  value: unknown,
  field: string,
  allowed: ReadonlySet<string>,
): T {
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new SettingsError(`${field} must be one of ${[...allowed].join(", ")}`);
  }
  return value as T;
}

/**
 * Normalises a raw partial into validated field values. Unknown keys are
 * rejected (a control plane should not silently ignore a typo) unless the
 * caller opts into {@link UnknownKeyPolicy.Ignore} — load uses "ignore" so a
 * file written by a NEWER daemon (with extra keys) degrades gracefully instead
 * of resetting the whole file to defaults. Validation is relative to the
 * CURRENT settings for soft/hard cross-field bounds, since a partial may touch
 * one side of a pair only.
 */
enum UnknownKeyPolicy {
  /** Throw {@link SettingsError} on the first unknown key (PUT updates). */
  Reject,
  /** Skip unknown keys, keeping them out of the result (file load). */
  Ignore,
}

function normalizePartial(
  current: DaemonSettings,
  partial: Record<string, unknown>,
  unknownKeyPolicy: UnknownKeyPolicy = UnknownKeyPolicy.Reject,
): Partial<DaemonSettings> {
  const known = new Set(Object.keys(DEFAULT_SETTINGS));
  for (const key of Object.keys(partial)) {
    if (!known.has(key) && unknownKeyPolicy === UnknownKeyPolicy.Reject) {
      throw new SettingsError(`unknown setting: ${key}`);
    }
  }

  const out: Partial<DaemonSettings> = {};

  if (partial.maxReadLines !== undefined) {
    out.maxReadLines = validateCount(partial.maxReadLines, "maxReadLines", SANITY_MAX_COUNT);
  }
  if (partial.hardMaxReadLines !== undefined) {
    out.hardMaxReadLines = validateCount(
      partial.hardMaxReadLines,
      "hardMaxReadLines",
      SANITY_MAX_COUNT,
    );
  }
  if (partial.maxReadBytes !== undefined) {
    out.maxReadBytes = validateCount(partial.maxReadBytes, "maxReadBytes", HARD_MAX_READ_BYTES);
  }
  if (partial.maxSearchResults !== undefined) {
    out.maxSearchResults = validateCount(
      partial.maxSearchResults,
      "maxSearchResults",
      SANITY_MAX_COUNT,
    );
  }
  if (partial.hardMaxSearchResults !== undefined) {
    out.hardMaxSearchResults = validateCount(
      partial.hardMaxSearchResults,
      "hardMaxSearchResults",
      SANITY_MAX_COUNT,
    );
  }
  if (partial.maxDirectoryEntries !== undefined) {
    out.maxDirectoryEntries = validateCount(
      partial.maxDirectoryEntries,
      "maxDirectoryEntries",
      SANITY_MAX_COUNT,
    );
  }
  if (partial.hardMaxDirectoryEntries !== undefined) {
    out.hardMaxDirectoryEntries = validateCount(
      partial.hardMaxDirectoryEntries,
      "hardMaxDirectoryEntries",
      SANITY_MAX_COUNT,
    );
  }
  if (partial.maxDependencyNodes !== undefined) {
    out.maxDependencyNodes = validateCount(
      partial.maxDependencyNodes,
      "maxDependencyNodes",
      SANITY_MAX_COUNT,
    );
  }
  if (partial.maxDependencyDepth !== undefined) {
    out.maxDependencyDepth = validateCount(
      partial.maxDependencyDepth,
      "maxDependencyDepth",
      SANITY_MAX_DEPTH,
    );
  }
  if (partial.maxGitDiffBytes !== undefined) {
    out.maxGitDiffBytes = validateCount(
      partial.maxGitDiffBytes,
      "maxGitDiffBytes",
      SANITY_MAX_GIT_DIFF_BYTES,
    );
  }
  if (partial.auditRetentionDays !== undefined) {
    out.auditRetentionDays = validateCount(
      partial.auditRetentionDays,
      "auditRetentionDays",
      SANITY_MAX_RETENTION_DAYS,
    );
  }
  if (partial.customIgnorePatterns !== undefined) {
    out.customIgnorePatterns = validatePatternArray(
      partial.customIgnorePatterns,
      "customIgnorePatterns",
    );
  }
  if (partial.extraSensitivePatterns !== undefined) {
    out.extraSensitivePatterns = validatePatternArray(
      partial.extraSensitivePatterns,
      "extraSensitivePatterns",
    );
  }
  if (partial.gitPath !== undefined) {
    out.gitPath = validateOptionalPath(partial.gitPath, "gitPath");
  }
  if (partial.rgPath !== undefined) {
    out.rgPath = validateOptionalPath(partial.rgPath, "rgPath");
  }
  if (partial.symlinkPolicy !== undefined) {
    out.symlinkPolicy = validateEnum<DaemonSettings["symlinkPolicy"]>(
      partial.symlinkPolicy,
      "symlinkPolicy",
      SYMLINK_POLICIES,
    );
  }
  if (partial.hiddenFilePolicy !== undefined) {
    out.hiddenFilePolicy = validateEnum<DaemonSettings["hiddenFilePolicy"]>(
      partial.hiddenFilePolicy,
      "hiddenFilePolicy",
      HIDDEN_FILE_POLICIES,
    );
  }

  for (const pair of COUNT_FIELDS) {
    validatePair(current, partial, pair);
  }

  return out;
}

/** Reads the settings file, returning defaults (with a warning) on any failure. */
function loadSettings(filePath: string, logger: Logger): DaemonSettings {
  if (!existsSync(filePath)) return { ...DEFAULT_SETTINGS };
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("settings.json must be a JSON object");
    }
    const record = parsed as Record<string, unknown>;
    // Forward compatibility: a file written by a newer daemon may carry keys
    // this version does not know. Warn and ignore them — rejecting the whole
    // file (full reset to defaults) would silently throw away the user's
    // configuration. Hand-edited or older files are handled below by merging
    // missing keys back to their defaults.
    const unknownKeys = Object.keys(record).filter((key) => !(key in DEFAULT_SETTINGS));
    if (unknownKeys.length > 0) {
      logger.warn("settings file has keys this version does not know; ignoring them", {
        path: filePath,
        keys: unknownKeys,
      });
    }
    // Merge validated overrides onto the defaults so a file missing any key
    // still yields a COMPLETE DaemonSettings (auditRetentionDays, the pattern
    // arrays, policy enums, ... all fall back to their defaults).
    return {
      ...DEFAULT_SETTINGS,
      ...normalizePartial(DEFAULT_SETTINGS, record, UnknownKeyPolicy.Ignore),
    } as DaemonSettings;
  } catch (err) {
    logger.warn("settings file unreadable; using defaults", {
      path: filePath,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ...DEFAULT_SETTINGS };
  }
}

/** Writes the settings atomically: temp file, then rename over the target. */
function writeAtomic(filePath: string, settings: DaemonSettings): void {
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2), "utf8");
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

/** Returns a deep-enough copy: pattern arrays are cloned so callers cannot
 *  mutate the store (or the frozen defaults) by mutating a returned array. */
function cloneSettings(s: DaemonSettings): DaemonSettings {
  return {
    ...s,
    customIgnorePatterns: [...s.customIgnorePatterns],
    extraSensitivePatterns: [...s.extraSensitivePatterns],
  };
}

/**
 * Creates the settings store for `dataDir`, loading any existing settings
 * synchronously. `update` validates and persists; corrupt/missing files degrade
 * to {@link DEFAULT_SETTINGS} with a warning.
 */
export function createSettingsStore(options: {
  dataDir: string;
  logger: Logger;
}): SettingsStore {
  mkdirSync(options.dataDir, { recursive: true });
  const filePath = join(options.dataDir, SETTINGS_FILE);
  let settings: DaemonSettings = loadSettings(filePath, options.logger);

  return {
    get(): DaemonSettings {
      return cloneSettings(settings);
    },

    update(partial: Partial<DaemonSettings>): DaemonSettings {
      const normalized = normalizePartial(settings, partial as Record<string, unknown>);
      // Every key stays present after the merge; the cast records the invariant
      // that Object.assign keeps the full shape (a Partial spread would not).
      const next: DaemonSettings = Object.assign({}, settings, normalized) as DaemonSettings;
      writeAtomic(filePath, next);
      settings = next;
      return cloneSettings(next);
    },

    path: filePath,
  };
}
