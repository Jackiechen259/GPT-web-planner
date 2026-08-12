/**
 * Response limits for `read_file` (plan §50, §58).
 *
 * Pure, testable helpers. The read_file MCP tool (a later task) wires these
 * into its read path: `enforceReadLimits` decides whether a request is within
 * the configured byte/line budgets before reading, and `truncationMetadata`
 * produces the §50 truncation shape for responses that were cut off.
 *
 * The module is settings-aware (plan §49/§50): `limitsFromSettings` resolves a
 * {@link ResolvedLimits} object from a (partial) `DaemonSettings`, and
 * `enforceReadLimits` accepts a `settings` object. When no settings are given,
 * every value falls back to the shared §50 constants, so behaviour is IDENTICAL
 * to the pre-settings implementation — the MCP tool tests written against
 * constants-as-defaults keep passing unchanged.
 */
import {
  HARD_MAX_DIRECTORY_ENTRIES,
  HARD_MAX_READ_BYTES,
  HARD_MAX_READ_LINES,
  HARD_MAX_SEARCH_RESULTS,
  MAX_DIRECTORY_ENTRIES,
  MAX_DEPENDENCY_DEPTH,
  MAX_DEPENDENCY_NODES,
  MAX_GIT_DIFF_BYTES,
  MAX_READ_BYTES,
  MAX_READ_LINES,
  MAX_SEARCH_RESULTS,
} from "@repobridge/shared";
import type { TruncationMetadata } from "@repobridge/shared";
import type { DaemonSettings } from "../config/settings.js";

/** §58 code for a read that exceeds the configured limits. */
export const FILE_TOO_LARGE = "FILE_TOO_LARGE" as const;

/**
 * The full set of limits the daemon enforces, resolved from a (partial) settings
 * object with the shared §50 constants as defaults. `hardMaxReadBytes` is always
 * the absolute shared ceiling — settings may lower the soft byte budget but can
 * never raise it past the plan's hard cap.
 */
export interface ResolvedLimits {
  maxReadLines: number;
  hardMaxReadLines: number;
  maxReadBytes: number;
  hardMaxReadBytes: number;
  maxSearchResults: number;
  hardMaxSearchResults: number;
  maxDirectoryEntries: number;
  hardMaxDirectoryEntries: number;
  maxDependencyNodes: number;
  maxDependencyDepth: number;
  maxGitDiffBytes: number;
}

/** The limits implied by {@link DEFAULT_SETTINGS} — the shared §50 constants. */
export const DEFAULT_LIMITS: Readonly<ResolvedLimits> = Object.freeze({
  maxReadLines: MAX_READ_LINES,
  hardMaxReadLines: HARD_MAX_READ_LINES,
  maxReadBytes: MAX_READ_BYTES,
  hardMaxReadBytes: HARD_MAX_READ_BYTES,
  maxSearchResults: MAX_SEARCH_RESULTS,
  hardMaxSearchResults: HARD_MAX_SEARCH_RESULTS,
  maxDirectoryEntries: MAX_DIRECTORY_ENTRIES,
  hardMaxDirectoryEntries: HARD_MAX_DIRECTORY_ENTRIES,
  maxDependencyNodes: MAX_DEPENDENCY_NODES,
  maxDependencyDepth: MAX_DEPENDENCY_DEPTH,
  maxGitDiffBytes: MAX_GIT_DIFF_BYTES,
});

/** Fields a limits subset reads from {@link DaemonSettings}. */
export type LimitsSettings = Pick<
  DaemonSettings,
  | "maxReadLines"
  | "hardMaxReadLines"
  | "maxReadBytes"
  | "maxSearchResults"
  | "hardMaxSearchResults"
  | "maxDirectoryEntries"
  | "hardMaxDirectoryEntries"
  | "maxDependencyNodes"
  | "maxDependencyDepth"
  | "maxGitDiffBytes"
>;

/**
 * Resolves the effective limits from a (partial) settings object. Omitted or
 * explicitly-set values fall back to the shared §50 constants, so `undefined`
 * yields {@link DEFAULT_LIMITS} — the pre-settings behaviour.
 */
export function limitsFromSettings(settings?: Partial<LimitsSettings> | null): ResolvedLimits {
  if (settings === undefined || settings === null) return { ...DEFAULT_LIMITS };
  const pick = <K extends keyof LimitsSettings>(key: K, fallback: number): number => {
    const value = settings[key];
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
  };
  return {
    maxReadLines: pick("maxReadLines", MAX_READ_LINES),
    hardMaxReadLines: pick("hardMaxReadLines", HARD_MAX_READ_LINES),
    maxReadBytes: pick("maxReadBytes", MAX_READ_BYTES),
    hardMaxReadBytes: HARD_MAX_READ_BYTES,
    maxSearchResults: pick("maxSearchResults", MAX_SEARCH_RESULTS),
    hardMaxSearchResults: pick("hardMaxSearchResults", HARD_MAX_SEARCH_RESULTS),
    maxDirectoryEntries: pick("maxDirectoryEntries", MAX_DIRECTORY_ENTRIES),
    hardMaxDirectoryEntries: pick("hardMaxDirectoryEntries", HARD_MAX_DIRECTORY_ENTRIES),
    maxDependencyNodes: pick("maxDependencyNodes", MAX_DEPENDENCY_NODES),
    maxDependencyDepth: pick("maxDependencyDepth", MAX_DEPENDENCY_DEPTH),
    maxGitDiffBytes: pick("maxGitDiffBytes", MAX_GIT_DIFF_BYTES),
  };
}

export interface ReadLimitsInput {
  /** Total size of the file in bytes. */
  fileSizeBytes: number;
  /** 1-based inclusive start line, when a line range was requested. */
  startLine?: number;
  /** 1-based inclusive end line, when a line range was requested. */
  endLine?: number;
  /** Soft line budget. Defaults to §50 `MAX_READ_LINES` (400). */
  maxLines?: number;
  /** Absolute line cap that no request may exceed. Defaults to 1000. */
  hardMaxLines?: number;
  /** Byte budget. Defaults to §50 `MAX_READ_BYTES` (128 KiB). Clamped to `HARD_MAX_READ_BYTES`. */
  maxBytes?: number;
  /**
   * Configured limits. When given, the explicit `maxLines`/`hardMaxLines`/
   * `maxBytes` params take precedence and unset ones fall back to the settings.
   */
  settings?: Partial<LimitsSettings>;
}

export type EnforceReadLimitsResult =
  | { allowed: true }
  | {
      allowed: false;
      error: "file_too_large";
      code: typeof FILE_TOO_LARGE;
      fileSizeBytes: number;
      /** Effective byte budget after clamping against the hard cap. */
      maxBytes: number;
      /** Absolute byte ceiling no request may exceed (§ hardening). */
      hardMaxBytes: number;
      /** Size of the requested line range (1 when no range was requested). */
      requestedLines: number;
      maxLines: number;
      hardMaxLines: number;
    };

/**
 * Enforces the §50 read budgets. A request is denied when the file exceeds the
 * byte budget (a caller-raised budget is clamped to `HARD_MAX_READ_BYTES`), or
 * when the requested line range exceeds the line budget (the soft budget, or the
 * hard cap when the soft budget is overridden). Returns `{ allowed: true }` when
 * the request is within limits.
 */
export function enforceReadLimits(input: ReadLimitsInput): EnforceReadLimitsResult {
  const limits = limitsFromSettings(input.settings);
  // The hard byte cap is absolute: no caller parameter may raise the budget
  // past it (mirrors the absolute `hardMaxLines` behavior).
  const maxBytes = Math.min(input.maxBytes ?? limits.maxReadBytes, HARD_MAX_READ_BYTES);
  const maxLines = input.maxLines ?? limits.maxReadLines;
  const hardMaxLines = input.hardMaxLines ?? limits.hardMaxReadLines;

  if (input.fileSizeBytes > maxBytes) {
    return deny(input, maxBytes, maxLines, hardMaxLines);
  }

  const requested = lineCount(input);
  // The hard cap is absolute: no caller parameter may push a range past it.
  if (requested > hardMaxLines) {
    return deny(input, maxBytes, hardMaxLines, hardMaxLines);
  }
  if (requested > maxLines) {
    return deny(input, maxBytes, maxLines, hardMaxLines);
  }

  return { allowed: true };
}

function deny(
  input: ReadLimitsInput,
  maxBytes: number,
  maxLines: number,
  hardMaxLines: number,
): EnforceReadLimitsResult {
  return {
    allowed: false,
    error: "file_too_large",
    code: FILE_TOO_LARGE,
    fileSizeBytes: input.fileSizeBytes,
    maxBytes,
    hardMaxBytes: HARD_MAX_READ_BYTES,
    requestedLines: lineCount(input),
    maxLines,
    hardMaxLines,
  };
}

function lineCount(input: ReadLimitsInput): number {
  if (input.startLine === undefined || input.endLine === undefined) return 1;
  return Math.max(1, input.endLine - input.startLine + 1);
}

/**
 * Builds the §50 truncation metadata for a response that was cut off at
 * `linesReturned`, with `nextStartLine` being the line to request next.
 */
export function truncationMetadata(linesReturned: number, nextStartLine: number): TruncationMetadata {
  return { truncated: true, returnedLines: linesReturned, nextStartLine };
}
