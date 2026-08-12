/**
 * Read-limit tests (plan §50, §58): byte and line budgets, the hard line cap,
 * and the §50 truncation metadata shape.
 */
import { describe, expect, it } from "bun:test";
import { HARD_MAX_READ_BYTES, HARD_MAX_READ_LINES, MAX_READ_BYTES, MAX_READ_LINES } from "@repobridge/shared";
import {
  DEFAULT_LIMITS,
  FILE_TOO_LARGE,
  enforceReadLimits,
  limitsFromSettings,
  truncationMetadata,
} from "./limits.js";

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

describe("limitsFromSettings (Task 19 settings-aware resolution)", () => {
  it("resolves the shared §50 constants when no settings are given", () => {
    expect(limitsFromSettings(undefined)).toEqual(DEFAULT_LIMITS);
    expect(limitsFromSettings(null)).toEqual(DEFAULT_LIMITS);
  });

  it("resolves the shared constants for an empty partial", () => {
    expect(limitsFromSettings({})).toEqual(DEFAULT_LIMITS);
  });

  it("overrides only the fields present in the settings subset", () => {
    const limits = limitsFromSettings({ maxReadLines: 100, maxSearchResults: 25 });
    expect(limits.maxReadLines).toBe(100);
    expect(limits.maxSearchResults).toBe(25);
    expect(limits.hardMaxReadLines).toBe(HARD_MAX_READ_LINES);
    expect(limits.maxReadBytes).toBe(MAX_READ_BYTES);
  });

  it("keeps hardMaxReadBytes pinned to the absolute shared ceiling", () => {
    expect(limitsFromSettings({ maxReadBytes: 64 }).hardMaxReadBytes).toBe(HARD_MAX_READ_BYTES);
  });

  it("ignores non-finite or non-number values, falling back to the constants", () => {
    const limits = limitsFromSettings({
      maxReadLines: Number.NaN,
      maxSearchResults: Infinity,
    });
    expect(limits.maxReadLines).toBe(DEFAULT_LIMITS.maxReadLines);
    expect(limits.maxSearchResults).toBe(DEFAULT_LIMITS.maxSearchResults);
  });
});

describe("enforceReadLimits — Task 19 settings-aware budgets", () => {
  it("applies the configured soft line budget when no explicit maxLines is given", () => {
    expect(enforceReadLimits({ fileSizeBytes: 10, startLine: 1, endLine: 10, settings: { maxReadLines: 10 } }).allowed).toBe(true);
    const denied = enforceReadLimits({
      fileSizeBytes: 10,
      startLine: 1,
      endLine: 11,
      settings: { maxReadLines: 10 },
    });
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.requestedLines).toBe(11);
      expect(denied.maxLines).toBe(10);
    }
  });

  it("applies the configured byte budget", () => {
    expect(enforceReadLimits({ fileSizeBytes: 50, settings: { maxReadBytes: 50 } }).allowed).toBe(true);
    expect(enforceReadLimits({ fileSizeBytes: 51, settings: { maxReadBytes: 50 } }).allowed).toBe(false);
  });

  it("lets an explicit caller parameter win over the settings value", () => {
    expect(
      enforceReadLimits({
        fileSizeBytes: 10,
        startLine: 1,
        endLine: 50,
        maxLines: 100,
        settings: { maxReadLines: 10 },
      }).allowed,
    ).toBe(true);
  });

  it("still enforces the hard line cap even when the settings lower the soft budget", () => {
    const denied = enforceReadLimits({
      fileSizeBytes: 10,
      startLine: 1,
      endLine: HARD_MAX_READ_LINES + 1,
      settings: { maxReadLines: 10 },
    });
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) expect(denied.hardMaxLines).toBe(HARD_MAX_READ_LINES);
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
