/**
 * Response limits for `read_file` (plan §50, §58).
 *
 * Pure, testable helpers. The read_file MCP tool (a later task) wires these
 * into its read path: `enforceReadLimits` decides whether a request is within
 * the configured byte/line budgets before reading, and `truncationMetadata`
 * produces the §50 truncation shape for responses that were cut off.
 */
import { HARD_MAX_READ_BYTES, HARD_MAX_READ_LINES, MAX_READ_BYTES, MAX_READ_LINES } from "@repobridge/shared";
import type { TruncationMetadata } from "@repobridge/shared";

/** §58 code for a read that exceeds the configured limits. */
export const FILE_TOO_LARGE = "FILE_TOO_LARGE" as const;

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
  // The hard byte cap is absolute: no caller parameter may raise the budget
  // past it (mirrors the absolute `hardMaxLines` behavior).
  const maxBytes = Math.min(input.maxBytes ?? MAX_READ_BYTES, HARD_MAX_READ_BYTES);
  const maxLines = input.maxLines ?? MAX_READ_LINES;
  const hardMaxLines = input.hardMaxLines ?? HARD_MAX_READ_LINES;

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
