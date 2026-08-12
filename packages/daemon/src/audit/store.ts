/**
 * Durable audit store (plan §33, §34, §49).
 *
 * Replaces the phase-6a in-memory ring buffer with a queryable SQLite database
 * at `<dataDir>/audit.sqlite`, opened in WAL mode. The store is DAEMON-WIDE,
 * not per-repository: the Activity UI (§34) is a cross-repository feed and a
 * single `repository` column answers it cleanly (deliberate design decision
 * recorded in the task report).
 *
 * Security posture (plan §33):
 *  - `record()` NEVER stores file contents or secrets. `input_summary` is run
 *    through {@link sanitizeForAudit} (secret-key assignment + API-key
 *    fingerprint masking, ~200 char truncation); `files_accessed` is a
 *    comma-separated repo-relative path list capped at {@link MAX_AUDIT_FILES}
 *    entries, likewise masked — never the file bytes.
 *  - `record()` is fire-and-forget: an insert failure is logged (warn) and
 *    never fails the tool call that produced the event.
 *  - Retention (§49): the constructor purges rows older than
 *    `maxRetentionDays` (default {@link DEFAULT_MAX_RETENTION_DAYS}); the
 *    Activity UI's "Clear logs" maps to {@link AuditStore.clear}.
 *
 * `files_accessed` stores the path list when a caller supplied
 * `filesAccessedPaths`, otherwise the bare count as a digits-only string. The
 * single-column convention keeps §33's schema: a stored value that is all
 * digits is a count, anything else is a comma-separated path list.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { AuditEvent } from "@repobridge/shared";
import type { Logger } from "../logging/index.js";
import type { AuditSink } from "./recorder.js";

/** Filename of the daemon-wide audit database within the data directory. */
export const AUDIT_DB_FILE = "audit.sqlite";

/** Cap on the number of repo-relative paths stored per event (plan §33). */
export const MAX_AUDIT_FILES = 20;

/** Default retention window (plan §49): events older than this are purged. */
export const DEFAULT_MAX_RETENTION_DAYS = 30;

/** Default page size for {@link AuditStore.list}. */
export const DEFAULT_AUDIT_LIMIT = 100;

/** Hard cap on a single {@link AuditStore.list} page. */
export const HARD_AUDIT_LIMIT = 1000;

/** Truncation ceiling for free-text audit summaries (plan §33). */
export const AUDIT_SUMMARY_MAX_LENGTH = 200;

/** Replacement for masked secret values. */
export const AUDIT_REDACTED = "[REDACTED]";

/** The plan §33 schema (with the daemon-wide `repository` column) + indexes. */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp INTEGER NOT NULL,
  tool TEXT NOT NULL,
  repository TEXT NOT NULL DEFAULT '',
  input_summary TEXT NOT NULL DEFAULT '',
  files_accessed TEXT NOT NULL DEFAULT '',
  lines_accessed INTEGER NOT NULL DEFAULT 0,
  bytes_returned INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  result TEXT NOT NULL DEFAULT 'success',
  denied_reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_audit_events_timestamp ON audit_events(timestamp);
CREATE INDEX IF NOT EXISTS idx_audit_events_tool ON audit_events(tool);
CREATE INDEX IF NOT EXISTS idx_audit_events_repository ON audit_events(repository);
CREATE INDEX IF NOT EXISTS idx_audit_events_result ON audit_events(result);
`;

/**
 * Secret-word fragments (§59 regex) used to detect `key=value` assignments.
 * Match semantics mirror the logger's masking so audit summaries never echo a
 * value whose key looks secret.
 */
const SECRET_KEY_FRAGMENT = "(?:api[_-]?key|token|secret|password|passwd|authorization|auth|credential)";

/** One `key=value` / `key: value` / `"key":"value"` fragment with a secret key. */
const SECRET_ASSIGNMENT_PATTERN = new RegExp(
  `(${SECRET_KEY_FRAGMENT}[a-z0-9_. -]*)(\\s*[:=]\\s*)(["']?)[^"'\\s,;&]+`,
  "gi",
);

/** Bare API-key fingerprints masked even without a secret-looking key name. */
const API_KEY_FINGERPRINT_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{6,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,})\b/g;

/** Masks secret-key assignments, e.g. `api_key=sk-abc123` → `api_key=[REDACTED]`. */
function maskSecretAssignments(input: string): string {
  return input.replace(
    SECRET_ASSIGNMENT_PATTERN,
    (_match, key: string, sep: string, quote: string) => `${key}${sep}${quote}${AUDIT_REDACTED}`,
  );
}

/** Masks bare API-key-looking substrings (OpenAI/AWS/GitHub/Slack/JWT styles). */
function maskApiKeyFingerprints(input: string): string {
  return input.replace(API_KEY_FINGERPRINT_PATTERN, AUDIT_REDACTED);
}

/**
 * Masks secret values in free text without truncating. Used for the file list
 * (which must not be cut off by the summary truncation budget).
 */
export function maskForAudit(value: string): string {
  return maskApiKeyFingerprints(maskSecretAssignments(value));
}

/**
 * Sanitizes a free-text audit summary: secret values are masked and the result
 * is truncated to {@link AUDIT_SUMMARY_MAX_LENGTH} characters (plan §33). An
 * API key embedded in a query string is never stored verbatim.
 */
export function sanitizeForAudit(value: string): string {
  const masked = maskForAudit(value);
  return masked.length > AUDIT_SUMMARY_MAX_LENGTH
    ? `${masked.slice(0, AUDIT_SUMMARY_MAX_LENGTH)}…`
    : masked;
}

/** Query for {@link AuditStore.list}/{@link AuditStore.count}. */
export interface AuditQuery {
  /** Exact tool name. */
  tool?: string;
  /** Exact repository id. */
  repository?: string;
  /**
   * Outcome to match. "ok" is accepted as an alias for the stored "success"
   * (plan §33 used "ok"; the daemon stores "success").
   */
  result?: string;
  /** Inclusive lower bound: epoch ms number or ISO timestamp string. */
  from?: number | string;
  /** Inclusive upper bound: epoch ms number or ISO timestamp string. */
  to?: number | string;
  /** 0-based offset into the newest-first result set (default 0). */
  offset?: number;
  /** Page size (default 100, hard cap 1000). */
  limit?: number;
}

/** One page of {@link AuditStore.list} results. */
export interface AuditListResult {
  events: AuditEvent[];
  /** Total matching rows ignoring pagination (for "X of Y" UIs). */
  total: number;
  /** The page size actually applied. */
  limit: number;
}

export interface AuditStore extends AuditSink {
  /** Returns matching events, newest first, paginated (§34 Activity feed). */
  list(filter?: AuditQuery): AuditListResult;
  /** Returns the number of matching events (ignoring pagination). */
  count(filter?: AuditQuery): number;
  /**
   * Deletes events (all of them, or older than `olderThan`). Returns the number
   * of rows removed. The Activity UI's "Clear logs" calls `clear()`.
   */
  clear(options?: { olderThan?: number | string }): number;
}

/** A raw `audit_events` row as read back from SQLite. */
interface AuditRow {
  timestamp: number;
  tool: string;
  repository: string;
  input_summary: string;
  files_accessed: string;
  lines_accessed: number;
  bytes_returned: number;
  duration_ms: number;
  result: string;
  denied_reason: string;
}

/** Converts an epoch-ms number or ISO string to the epoch-ms integer stored. */
function toEpoch(value: number | string): number {
  return typeof value === "number" ? value : Date.parse(value);
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_AUDIT_LIMIT;
  const n = Math.floor(limit);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_AUDIT_LIMIT;
  return Math.min(n, HARD_AUDIT_LIMIT);
}

/** Builds the parameterized WHERE clause (and params) for a filter. */
function buildWhere(filter: AuditQuery): { sql: string; params: (string | number)[] } {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.tool !== undefined) {
    clauses.push("tool = ?");
    params.push(filter.tool);
  }
  if (filter.repository !== undefined) {
    clauses.push("repository = ?");
    params.push(filter.repository);
  }
  if (filter.result !== undefined) {
    clauses.push("result = ?");
    params.push(filter.result === "ok" ? "success" : filter.result);
  }
  if (filter.from !== undefined) {
    clauses.push("timestamp >= ?");
    params.push(toEpoch(filter.from));
  }
  if (filter.to !== undefined) {
    clauses.push("timestamp <= ?");
    params.push(toEpoch(filter.to));
  }
  return { sql: clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`, params };
}

/** Maps a stored `files_accessed` string back to count + optional paths. */
function decodeFiles(stored: string): { count: number; paths?: string[] } {
  if (stored === "") return { count: 0 };
  if (/^\d+$/.test(stored)) return { count: Number(stored) };
  const paths = stored.split(",");
  return { count: paths.length, paths };
}

/** Maps a stored row back to an {@link AuditEvent} (§33 shape). */
function rowToEvent(row: AuditRow): AuditEvent {
  const { count, paths } = decodeFiles(row.files_accessed);
  const event: AuditEvent = {
    timestamp: new Date(row.timestamp).toISOString(),
    tool: row.tool,
    repository: row.repository,
    inputSummary: row.input_summary,
    filesAccessed: count,
    linesAccessed: row.lines_accessed,
    bytesReturned: row.bytes_returned,
    durationMs: row.duration_ms,
    result: row.result,
    ...(row.denied_reason !== "" ? { deniedReason: row.denied_reason } : {}),
  };
  if (paths !== undefined) event.filesAccessedPaths = paths;
  return event;
}

export interface CreateAuditStoreOptions {
  /** Daemon data directory; the database lives at `<dataDir>/audit.sqlite`. */
  dataDir: string;
  logger: Logger;
  /** Retention window in days (default 30, plan §49). */
  maxRetentionDays?: number;
}

/**
 * Creates (or reopens) the daemon-wide durable audit store. Runs the startup
 * retention purge, logs the number of purged rows, and returns an
 * {@link AuditStore} implementing the same surface the MCP framework needs.
 */
export function createAuditStore(options: CreateAuditStoreOptions): AuditStore {
  const maxRetentionDays = options.maxRetentionDays ?? DEFAULT_MAX_RETENTION_DAYS;
  mkdirSync(options.dataDir, { recursive: true });
  const db = new Database(join(options.dataDir, AUDIT_DB_FILE));
  db.run("PRAGMA journal_mode=WAL");
  db.run("PRAGMA synchronous=NORMAL");
  db.exec(SCHEMA_SQL);

  const log = options.logger.child({ module: "audit" });
  let closed = false;

  const insert = db.query(
    `INSERT INTO audit_events
       (timestamp, tool, repository, input_summary, files_accessed, lines_accessed,
        bytes_returned, duration_ms, result, denied_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  // Prepared DELETE statements (db.run's variadic generic rejects positional
  // bindings, so statements are used for parameterized deletes).
  const deleteAll = db.query("DELETE FROM audit_events");
  const deleteOlderThan = db.query("DELETE FROM audit_events WHERE timestamp < ?");

  /** Deletes all rows (or only those older than `cutoff`). Returns rows removed. */
  const doClear = (cutoff?: number): number => {
    if (cutoff !== undefined) {
      return Number(deleteOlderThan.run(cutoff).changes ?? 0);
    }
    return Number(deleteAll.run().changes ?? 0);
  };

  const count = (filter: AuditQuery = {}): number => {
    const where = buildWhere(filter);
    const row = db
      .query(`SELECT COUNT(*) AS n FROM audit_events ${where.sql}`)
      .get(...where.params) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  };

  const list = (filter: AuditQuery = {}): AuditListResult => {
    const where = buildWhere(filter);
    const limit = clampLimit(filter.limit);
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    const total = count(filter);
    const rows = db
      .query(
        `SELECT timestamp, tool, repository, input_summary, files_accessed, lines_accessed,
                bytes_returned, duration_ms, result, denied_reason
         FROM audit_events ${where.sql}
         ORDER BY timestamp DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...where.params, limit, offset) as unknown as AuditRow[];
    return { events: rows.map(rowToEvent), total, limit };
  };

  // Startup retention purge (§49). Logged only when rows were actually removed.
  const cutoff = Date.now() - maxRetentionDays * 24 * 60 * 60 * 1000;
  const purged = doClear(cutoff);
  if (purged > 0) {
    log.info("purged expired audit events", { purged, maxRetentionDays });
  }

  return {
    record(event: AuditEvent): void {
      if (closed) return;
      try {
        const paths = event.filesAccessedPaths ?? [];
        const filesAccessed =
          paths.length > 0
            ? maskForAudit(paths.slice(0, MAX_AUDIT_FILES).join(","))
            : event.filesAccessed > 0
              ? String(event.filesAccessed)
              : "";
        insert.run(
          toEpoch(event.timestamp),
          event.tool,
          event.repository ?? "",
          sanitizeForAudit(event.inputSummary),
          filesAccessed,
          event.linesAccessed ?? 0,
          event.bytesReturned ?? 0,
          event.durationMs ?? 0,
          event.result ?? "success",
          event.deniedReason ?? "",
        );
      } catch (err) {
        // Fire-and-forget (plan §33): an audit write must never fail a tool call.
        log.warn("audit store failed to record an event", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },

    list,
    count,

    clear(options?: { olderThan?: number | string }): number {
      return doClear(options?.olderThan !== undefined ? toEpoch(options.olderThan) : undefined);
    },

    stop(): void {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}
