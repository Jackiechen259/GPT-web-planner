/**
 * In-memory audit recorder (plan §33).
 *
 * Holds the most recent {@link AuditEvent}s in a fixed-capacity ring buffer so
 * MCP tool calls can be audited end-to-end without touching disk. This is the
 * phase-6a implementation; the security task (Task 9) upgrades it to SQLite
 * persistence + Activity API + retention while keeping this interface.
 */
import type { AuditEvent } from "@repobridge/shared";
import type { Logger } from "../logging/index.js";

/** Cap on retained in-memory events; oldest entries are dropped beyond this. */
export const AUDIT_RING_CAPACITY = 10_000;

/** Optional field-equality filter for {@link AuditRecorder.list}. */
export interface AuditFilter {
  tool?: string;
  repository?: string;
  result?: string;
}

/**
 * The audit surface the daemon layers consume: fire-and-forget recording plus a
 * shutdown signal. Both the in-memory ring buffer and the durable SQLite store
 * implement it, so the MCP framework and the service bag accept either.
 */
export interface AuditSink {
  /** Records an event; a no-op after {@link stop}. */
  record(event: AuditEvent): void;
  /** Stops recording (shutdown signal). Existing events stay readable. */
  stop(): void;
}

export interface AuditRecorder extends AuditSink {
  /** Returns matching events, newest first. */
  list(filter?: AuditFilter): AuditEvent[];
  /** Drops all recorded events. */
  clear(): void;
}

/** Creates an in-memory audit recorder with a ring buffer capped at 10k. */
export function createAuditRecorder(logger: Logger): AuditRecorder {
  const buffer: AuditEvent[] = [];
  let stopped = false;

  const matches = (event: AuditEvent, filter?: AuditFilter): boolean => {
    if (filter === undefined) return true;
    if (filter.tool !== undefined && event.tool !== filter.tool) return false;
    if (filter.repository !== undefined && event.repository !== filter.repository) return false;
    if (filter.result !== undefined && event.result !== filter.result) return false;
    return true;
  };

  return {
    record(event: AuditEvent): void {
      if (stopped) return;
      if (buffer.length >= AUDIT_RING_CAPACITY) {
        buffer.shift();
      }
      buffer.push(event);
    },

    list(filter?: AuditFilter): AuditEvent[] {
      const matching: AuditEvent[] = [];
      for (let i = buffer.length - 1; i >= 0; i--) {
        const event = buffer[i]!;
        if (matches(event, filter)) matching.push({ ...event });
      }
      return matching;
    },

    clear(): void {
      buffer.length = 0;
    },

    stop(): void {
      if (stopped) return;
      stopped = true;
      logger.info("audit recorder stopped", { retainedEvents: buffer.length });
    },
  };
}
