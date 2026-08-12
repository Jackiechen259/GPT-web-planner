/**
 * Audit service (plan §33, §34) — the durable store wired as the daemon's
 * audit recorder, plus the convenience helpers the Activity UI / tool wiring
 * use to build sanitized {@link AuditEvent}s.
 *
 * `createAuditStore` is what the daemon injects as the MCP framework's
 * `auditRecorder` (it satisfies the {@link AuditSink} surface the framework
 * needs). The in-memory ring buffer (`./recorder.js`) stays exported so
 * hermetic tests can use it where no persistence is wanted.
 */
import type { AuditEvent } from "@repobridge/shared";
import { sanitizeForAudit } from "./store.js";
export * from "./recorder.js";
export * from "./store.js";

/** Fields a tool call contributes to its audit entry (plan §33). */
export interface RecordToolCallInput {
  tool: string;
  repository?: string;
  /** Free-text summary of the call's input (query/path/...), sanitized. */
  input?: string;
  /** Repo-relative paths accessed (stored capped + never contents). */
  files?: readonly string[];
  lines?: number;
  bytes?: number;
  /** Outcome: "success" | "denied" | "error" (default "success"). */
  result?: string;
  deniedReason?: string;
  durationMs?: number;
}

/**
 * Maps a tool call's specifics onto a complete {@link AuditEvent}: the input
 * summary is sanitized for secrets and truncated, the accessed files become
 * both the count and the path list, and defaults fill the rest. `timestamp` is
 * stamped at call time; callers that already have one may overwrite it.
 */
export function recordToolCall(input: RecordToolCallInput): AuditEvent {
  const files = input.files ?? [];
  const event: AuditEvent = {
    timestamp: new Date().toISOString(),
    tool: input.tool,
    repository: input.repository ?? "",
    inputSummary: sanitizeForAudit(input.input ?? ""),
    filesAccessed: files.length,
    ...(files.length > 0 ? { filesAccessedPaths: files } : {}),
    linesAccessed: input.lines ?? 0,
    bytesReturned: input.bytes ?? 0,
    durationMs: input.durationMs ?? 0,
    result: input.result ?? "success",
    ...(input.deniedReason !== undefined ? { deniedReason: input.deniedReason } : {}),
  };
  return event;
}
