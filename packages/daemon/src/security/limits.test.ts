/**
 * Read-limit tests (plan §50, §58): byte and line budgets, the hard line cap,
 * and the §50 truncation metadata shape.
 */
import { describe, expect, it } from "bun:test";
import { HARD_MAX_READ_BYTES, HARD_MAX_READ_LINES, MAX_READ_BYTES, MAX_READ_LINES } from "@repobridge/shared";
import { FILE_TOO_LARGE, enforceReadLimits, truncationMetadata } from "./limits.js";

describe("enforceReadLimits — byte budget", () => {
  it("allows a file at or under the 128 KiB budget", () => {
    expect(enforceReadLimits({ fileSizeBytes: MAX_READ_BYTES })).toEqual({ allowed: true });
    expect(enforceReadLimits({ fileSizeBytes: 0 })).toEqual({ allowed: true });
  });

  it("denies a file over the byte budget with FILE_TOO_LARGE", () => {
    const result = enforceReadLimits({ fileSizeBytes: MAX_READ_BYTES + 1 });
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.error).toBe("file_too_large");
      expect(result.code).toBe(FILE_TOO_LARGE);
      expect(result.maxBytes).toBe(MAX_READ_BYTES);
    }
  });

  it("honours a custom byte budget", () => {
    expect(enforceReadLimits({ fileSizeBytes: 200, maxBytes: 100 }).allowed).toBe(false);
    expect(enforceReadLimits({ fileSizeBytes: 100, maxBytes: 100 }).allowed).toBe(true);
  });

  it("clamps a caller-raised byte budget against the hard cap", () => {
    const result = enforceReadLimits({
      fileSizeBytes: HARD_MAX_READ_BYTES + 1,
      maxBytes: HARD_MAX_READ_BYTES * 10,
    });
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.maxBytes).toBe(HARD_MAX_READ_BYTES);
      expect(result.hardMaxBytes).toBe(HARD_MAX_READ_BYTES);
    }
  });

  it("honours an overridden byte budget up to the hard cap", () => {
    const belowCap = HARD_MAX_READ_BYTES / 2;
    expect(enforceReadLimits({ fileSizeBytes: belowCap, maxBytes: belowCap }).allowed).toBe(true);
  });
});

describe("enforceReadLimits — line budgets", () => {
  it("allows a range within the soft 400-line budget", () => {
    expect(enforceReadLimits({ fileSizeBytes: 10, startLine: 1, endLine: MAX_READ_LINES }).allowed).toBe(true);
  });

  it("denies a range over the soft budget", () => {
    const result = enforceReadLimits({ fileSizeBytes: 10, startLine: 1, endLine: MAX_READ_LINES + 1 });
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.requestedLines).toBe(MAX_READ_LINES + 1);
  });

  it("denies a range over the hard 1000-line cap regardless of the soft budget passed", () => {
    const result = enforceReadLimits({
      fileSizeBytes: 10,
      startLine: 1,
      endLine: HARD_MAX_READ_LINES + 10,
      maxLines: HARD_MAX_READ_LINES,
    });
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.code).toBe(FILE_TOO_LARGE);
      expect(result.maxLines).toBe(HARD_MAX_READ_LINES);
    }
  });

  it("allows a request with no line range", () => {
    expect(enforceReadLimits({ fileSizeBytes: 10 }).allowed).toBe(true);
  });
});

describe("truncationMetadata (§50 shape)", () => {
  it("produces the truncated shape with the next start line", () => {
    expect(truncationMetadata(400, 401)).toEqual({
      truncated: true,
      returnedLines: 400,
      nextStartLine: 401,
    });
  });
});
