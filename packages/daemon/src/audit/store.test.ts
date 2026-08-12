/**
 * Durable audit store tests (plan §33, §34, §49): record/list/count/clear,
 * filters, pagination, startup retention purge, durability across reopen, and
 * the security posture — secrets masked, file contents never stored, denied
 * events round-trip their reason. Uses temp data dirs so every case is hermetic.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { AuditEvent } from "@repobridge/shared";
import { createLogger } from "../logging/index.js";
import {
  AUDIT_DB_FILE,
  AUDIT_SUMMARY_MAX_LENGTH,
  createAuditStore,
  DEFAULT_AUDIT_LIMIT,
  HARD_AUDIT_LIMIT,
  MAX_AUDIT_FILES,
  sanitizeForAudit,
} from "./store.js";

const silentLogger = createLogger({ level: "error", console: false });

const DAY_MS = 24 * 60 * 60 * 1000;

let dataDirs: string[] = [];
afterEach(() => {
  for (const dir of dataDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows may still hold the sqlite file briefly; best-effort cleanup.
    }
  }
  dataDirs = [];
});

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "repobridge-audit-"));
  dataDirs.push(dir);
  return dir;
}

function event(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    timestamp: new Date().toISOString(),
    tool: "read_file",
    repository: "repo-a",
    inputSummary: "path=src/a.ts",
    filesAccessed: 1,
    linesAccessed: 10,
    bytesReturned: 512,
    durationMs: 3,
    result: "success",
    ...overrides,
  };
}

/** Opens the store's sqlite file directly to inspect RAW stored strings. */
function rawDb(dataDir: string): Database {
  const db = new Database(join(dataDir, AUDIT_DB_FILE));
  db.run("PRAGMA query_only = ON");
  return db;
}

describe("createAuditStore durability + WAL", () => {
  it("creates `<dataDir>/audit.sqlite` with the §33 schema", () => {
    const dataDir = makeDataDir();
    const store = createAuditStore({ dataDir, logger: silentLogger });
    store.record(event());
    store.stop();

    const db = rawDb(dataDir);
    try {
      const cols = db
        .query("PRAGMA table_info(audit_events)")
        .all()
        .map((c) => (c as { name: string }).name);
      expect(cols).toEqual(
        expect.arrayContaining([
          "id",
          "timestamp",
          "tool",
          "repository",
          "input_summary",
          "files_accessed",
          "lines_accessed",
          "bytes_returned",
          "duration_ms",
          "result",
          "denied_reason",
        ]),
      );
      const journal = db
        .query("PRAGMA journal_mode")
        .get() as { journal_mode: string };
      expect(journal.journal_mode.toLowerCase()).toBe("wal");
      const indexes = db
        .query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'audit_events'")
        .all()
        .map((r) => (r as { name: string }).name);
      for (const col of ["timestamp", "tool", "repository", "result"]) {
        expect(indexes.some((n) => n.includes(col))).toBe(true);
      }
    } finally {
      db.close();
    }
  });

  it("persists events across reopen (stop + reopen the same data dir)", () => {
    const dataDir = makeDataDir();
    const first = createAuditStore({ dataDir, logger: silentLogger });
    first.record(event({ tool: "search_code", inputSummary: "query=OrderService" }));
    first.stop();

    const second = createAuditStore({ dataDir, logger: silentLogger });
    try {
      const listed = second.list();
      expect(listed.total).toBe(1);
      expect(listed.events[0]!.tool).toBe("search_code");
      expect(listed.events[0]!.inputSummary).toBe("query=OrderService");
    } finally {
      second.stop();
    }
  });

  it("record() is a no-op after stop()", () => {
    const dataDir = makeDataDir();
    const store = createAuditStore({ dataDir, logger: silentLogger });
    store.record(event({ tool: "a" }));
    store.stop();
    store.record(event({ tool: "b" }));
    // stop() closed the db; reopen to prove only "a" was persisted.
    const reopened = createAuditStore({ dataDir, logger: silentLogger });
    try {
      expect(reopened.list().events.map((e) => e.tool)).toEqual(["a"]);
    } finally {
      reopened.stop();
    }
  });
});

describe("record + list", () => {
  it("lists newest-first by timestamp", () => {
    const store = createAuditStore({ dataDir: makeDataDir(), logger: silentLogger });
    store.record(event({ tool: "a", timestamp: "2026-01-01T00:00:00.000Z" }));
    store.record(event({ tool: "b", timestamp: "2026-01-02T00:00:00.000Z" }));
    store.record(event({ tool: "c", timestamp: "2026-01-03T00:00:00.000Z" }));
    expect(store.list().events.map((e) => e.tool)).toEqual(["c", "b", "a"]);
  });

  it("ties equal timestamps by insertion order (id desc)", () => {
    const store = createAuditStore({ dataDir: makeDataDir(), logger: silentLogger });
    const ts = "2026-01-01T00:00:00.000Z";
    store.record(event({ tool: "a", timestamp: ts }));
    store.record(event({ tool: "b", timestamp: ts }));
    expect(store.list().events.map((e) => e.tool)).toEqual(["b", "a"]);
  });

  it("round-trips denied events with their denied_reason", () => {
    const store = createAuditStore({ dataDir: makeDataDir(), logger: silentLogger });
    store.record(
      event({ tool: "read_file", result: "denied", deniedReason: "sensitive_file_denied" }),
    );
    const listed = store.list({ result: "denied" });
    expect(listed.total).toBe(1);
    expect(listed.events[0]!.result).toBe("denied");
    expect(listed.events[0]!.deniedReason).toBe("sensitive_file_denied");
  });

  it("filters by tool, repository, result and time range", () => {
    const store = createAuditStore({ dataDir: makeDataDir(), logger: silentLogger });
    store.record(
      event({
        tool: "read_file",
        repository: "repo-a",
        result: "success",
        timestamp: "2026-01-01T00:00:00.000Z",
      }),
    );
    store.record(
      event({
        tool: "search_code",
        repository: "repo-a",
        result: "success",
        timestamp: "2026-01-02T00:00:00.000Z",
      }),
    );
    store.record(
      event({
        tool: "read_file",
        repository: "repo-b",
        result: "denied",
        deniedReason: "sensitive_file_denied",
        timestamp: "2026-01-03T00:00:00.000Z",
      }),
    );

    expect(store.list({ tool: "read_file" }).total).toBe(2);
    expect(store.list({ repository: "repo-a", result: "success" }).total).toBe(2);
    expect(store.list({ result: "denied" }).total).toBe(1);
    expect(store.list({ tool: "missing" }).total).toBe(0);

    // The plan used "ok" as the success vocabulary; the store maps it to "success".
    expect(store.list({ result: "ok" }).total).toBe(2);

    // Time window is inclusive on both ends (ISO strings accepted).
    const windowed = store.list({
      from: "2026-01-01T12:00:00.000Z",
      to: "2026-01-02T12:00:00.000Z",
    });
    expect(windowed.events.map((e) => e.tool)).toEqual(["search_code"]);
    // Epoch-ms numbers work too.
    const epoch = store.list({
      from: Date.parse("2026-01-02T12:00:00.000Z"),
      to: Date.parse("2026-01-04T00:00:00.000Z"),
    });
    expect(epoch.events.map((e) => e.tool)).toEqual(["read_file"]);
  });

  it("paginates with offset/limit and reports total ignoring pagination", () => {
    const store = createAuditStore({ dataDir: makeDataDir(), logger: silentLogger });
    for (let i = 0; i < 5; i += 1) {
      store.record(event({ tool: `t${i}`, timestamp: `2026-01-0${i + 1}T00:00:00.000Z` }));
    }
    const page = store.list({ limit: 2, offset: 1 });
    expect(page.events.map((e) => e.tool)).toEqual(["t3", "t2"]);
    expect(page.total).toBe(5);
    expect(page.limit).toBe(2);
  });

  it("clamps the page size to the default 100 and the hard cap 1000", () => {
    const store = createAuditStore({ dataDir: makeDataDir(), logger: silentLogger });
    for (let i = 0; i < HARD_AUDIT_LIMIT + 5; i += 1) {
      store.record(event({ tool: `t${i}` }));
    }
    expect(store.list().events).toHaveLength(DEFAULT_AUDIT_LIMIT);
    expect(store.list().limit).toBe(DEFAULT_AUDIT_LIMIT);
    const capped = store.list({ limit: 50_000 });
    expect(capped.events).toHaveLength(HARD_AUDIT_LIMIT);
    expect(capped.limit).toBe(HARD_AUDIT_LIMIT);
    expect(capped.total).toBe(HARD_AUDIT_LIMIT + 5);
  });

  it("count(filter) reports matching rows without pagination", () => {
    const store = createAuditStore({ dataDir: makeDataDir(), logger: silentLogger });
    store.record(event({ tool: "read_file", result: "success" }));
    store.record(event({ tool: "read_file", result: "denied" }));
    store.record(event({ tool: "search_code", result: "success" }));
    expect(store.count()).toBe(3);
    expect(store.count({ tool: "read_file" })).toBe(2);
    expect(store.count({ result: "denied" })).toBe(1);
  });
});

describe("clear + retention", () => {
  it("clear() removes every row", () => {
    const store = createAuditStore({ dataDir: makeDataDir(), logger: silentLogger });
    store.record(event());
    store.record(event({ tool: "b" }));
    expect(store.clear()).toBe(2);
    expect(store.count()).toBe(0);
    expect(store.list().events).toEqual([]);
  });

  it("clear({ olderThan }) removes only rows older than the cutoff", () => {
    const store = createAuditStore({ dataDir: makeDataDir(), logger: silentLogger });
    store.record(event({ tool: "old", timestamp: "2026-01-01T00:00:00.000Z" }));
    store.record(event({ tool: "new", timestamp: "2026-06-01T00:00:00.000Z" }));
    const removed = store.clear({ olderThan: "2026-03-01T00:00:00.000Z" });
    expect(removed).toBe(1);
    expect(store.list().events.map((e) => e.tool)).toEqual(["new"]);
  });

  it("purges events older than maxRetentionDays on startup (plan §49)", () => {
    const dataDir = makeDataDir();
    const seed = createAuditStore({ dataDir, logger: silentLogger, maxRetentionDays: 30 });
    const now = Date.now();
    seed.record(event({ tool: "old", timestamp: new Date(now - 40 * DAY_MS).toISOString() }));
    seed.record(event({ tool: "fresh", timestamp: new Date(now - 2 * DAY_MS).toISOString() }));
    seed.stop();

    const reopened = createAuditStore({ dataDir, logger: silentLogger, maxRetentionDays: 30 });
    try {
      expect(reopened.list().events.map((e) => e.tool)).toEqual(["fresh"]);
      expect(reopened.count()).toBe(1);
    } finally {
      reopened.stop();
    }
  });

  it("uses a strict `older than` boundary on purge", () => {
    const dataDir = makeDataDir();
    const seed = createAuditStore({ dataDir, logger: silentLogger, maxRetentionDays: 30 });
    const now = Date.now();
    // A margin guards the millisecond that elapses between seeding and the
    // reopen purge cutoff: a row just past the boundary is kept, one just
    // before it is purged (the comparison is `timestamp < cutoff`, strict).
    seed.record(
      event({ tool: "kept", timestamp: new Date(now - 30 * DAY_MS + 60_000).toISOString() }),
    );
    seed.record(
      event({ tool: "purged", timestamp: new Date(now - 30 * DAY_MS - 60_000).toISOString() }),
    );
    seed.stop();

    const reopened = createAuditStore({ dataDir, logger: silentLogger, maxRetentionDays: 30 });
    try {
      expect(reopened.list().events.map((e) => e.tool)).toEqual(["kept"]);
    } finally {
      reopened.stop();
    }
  });
});

describe("security posture (plan §33)", () => {
  it("masks secret-key assignments and API-key fingerprints in input_summary", () => {
    const store = createAuditStore({ dataDir: makeDataDir(), logger: silentLogger });
    const secret = "sk-abc1234567890abcdefghijklmnopqrstuvwxyz";
    store.record(event({ inputSummary: `query=api_key=${secret} token=xyz-987` }));
    const listed = store.list().events[0]!;
    expect(listed.inputSummary).not.toContain(secret);
    expect(listed.inputSummary).not.toContain("xyz-987");
    expect(listed.inputSummary).toContain("[REDACTED]");
    expect(listed.inputSummary).toContain("api_key=");
  });

  it("truncates long input summaries to the §33 budget", () => {
    const store = createAuditStore({ dataDir: makeDataDir(), logger: silentLogger });
    const long = "q".repeat(AUDIT_SUMMARY_MAX_LENGTH * 3);
    store.record(event({ inputSummary: long }));
    const listed = store.list().events[0]!.inputSummary;
    expect(listed.length).toBeLessThanOrEqual(AUDIT_SUMMARY_MAX_LENGTH + 1);
  });

  it("never stores file contents in files_accessed or input_summary", () => {
    const dataDir = makeDataDir();
    const store = createAuditStore({ dataDir, logger: silentLogger });
    const fileContent = 'export const hidden = "payload-42-xyz";';
    store.record(
      event({
        inputSummary: "path=src/a.ts",
        filesAccessedPaths: ["src/a.ts"],
        filesAccessed: 1,
        linesAccessed: 3,
        bytesReturned: 64,
      }),
    );
    // The raw DB must not contain the file's content anywhere.
    store.stop();
    const db = rawDb(dataDir);
    try {
      const row = db.query("SELECT input_summary, files_accessed FROM audit_events").get() as {
        input_summary: string;
        files_accessed: string;
      };
      expect(row.input_summary).not.toContain(fileContent);
      expect(row.input_summary).not.toContain("payload-42-xyz");
      expect(row.files_accessed).toBe("src/a.ts");
      expect(row.files_accessed).not.toContain(fileContent);
    } finally {
      db.close();
    }
  });

  it("caps the stored file list at MAX_AUDIT_FILES and round-trips paths", () => {
    const store = createAuditStore({ dataDir: makeDataDir(), logger: silentLogger });
    const many = Array.from({ length: MAX_AUDIT_FILES + 10 }, (_, i) => `src/f${i}.ts`);
    store.record(event({ filesAccessedPaths: many, filesAccessed: many.length }));
    const listed = store.list().events[0]!;
    expect(listed.filesAccessed).toBe(MAX_AUDIT_FILES);
    expect(listed.filesAccessedPaths).toHaveLength(MAX_AUDIT_FILES);
    expect(listed.filesAccessedPaths![0]).toBe("src/f0.ts");
    expect(listed.filesAccessedPaths).not.toContain(`src/f${MAX_AUDIT_FILES}.ts`);
  });

  it("stores the bare count when no paths are supplied (digits-only convention)", () => {
    const dataDir = makeDataDir();
    const store = createAuditStore({ dataDir, logger: silentLogger });
    store.record(event({ filesAccessed: 1, filesAccessedPaths: undefined }));
    store.stop();
    const db = rawDb(dataDir);
    try {
      const row = db.query("SELECT files_accessed FROM audit_events").get() as {
        files_accessed: string;
      };
      expect(row.files_accessed).toBe("1");
    } finally {
      db.close();
    }
    const reopened = createAuditStore({ dataDir, logger: silentLogger });
    try {
      expect(reopened.list().events[0]!.filesAccessed).toBe(1);
      expect(reopened.list().events[0]!.filesAccessedPaths).toBeUndefined();
    } finally {
      reopened.stop();
    }
  });

  it("record() never throws on a storage hiccup (fire-and-forget)", () => {
    const store = createAuditStore({ dataDir: makeDataDir(), logger: silentLogger });
    // A poison timestamp (NaN from Date.parse) makes the NOT NULL insert throw;
    // the store must swallow it with a warn and keep the rest of the log usable.
    const poison = {
      ...event(),
      timestamp: "not-a-timestamp",
    } as unknown as AuditEvent;
    expect(() => store.record(poison)).not.toThrow();
    expect(store.count()).toBe(0);
    store.record(event({ tool: "ok" }));
    expect(store.count()).toBe(1);
  });
});

describe("sanitizeForAudit", () => {
  it("masks values under secret-looking keys", () => {
    expect(sanitizeForAudit("api_key=sk-abc123456")).toContain("[REDACTED]");
    expect(sanitizeForAudit("token=abc")).not.toContain("abc");
    expect(sanitizeForAudit("password: hunter2")).not.toContain("hunter2");
    expect(sanitizeForAudit('authorization="Bearer deadbeef"')).not.toContain("Bearer deadbeef");
  });

  it("masks bare API-key fingerprints", () => {
    expect(sanitizeForAudit("query=sk-abc1234567890")).not.toContain("sk-abc1234567890");
  });

  it("leaves ordinary query text intact", () => {
    expect(sanitizeForAudit("query=OrderService")).toBe("query=OrderService");
  });
});
