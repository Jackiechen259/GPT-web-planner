/**
 * Audit service helper tests: {@link recordToolCall} maps a tool call's
 * specifics onto a sanitized {@link AuditEvent} (plan §33) — input summary is
 * masked + truncated, files become count + path list, defaults fill the rest.
 */
import { describe, expect, it } from "bun:test";
import { AUDIT_SUMMARY_MAX_LENGTH } from "./store.js";
import { recordToolCall } from "./index.js";

describe("recordToolCall", () => {
  it("maps every supplied field onto the event", () => {
    const event = recordToolCall({
      tool: "read_file",
      repository: "repo-a",
      input: "path=src/a.ts",
      files: ["src/a.ts"],
      lines: 10,
      bytes: 512,
      result: "success",
      durationMs: 4,
    });
    expect(event.tool).toBe("read_file");
    expect(event.repository).toBe("repo-a");
    expect(event.inputSummary).toBe("path=src/a.ts");
    expect(event.filesAccessed).toBe(1);
    expect(event.filesAccessedPaths).toEqual(["src/a.ts"]);
    expect(event.linesAccessed).toBe(10);
    expect(event.bytesReturned).toBe(512);
    expect(event.result).toBe("success");
    expect(event.durationMs).toBe(4);
    expect(typeof event.timestamp).toBe("string");
    expect(new Date(event.timestamp).getTime()).toBeGreaterThan(0);
  });

  it("sanitizes an API-key-looking query so the key is never stored verbatim", () => {
    const key = "sk-abc1234567890defghijklmnopqrstuvwxyz";
    const event = recordToolCall({ tool: "search_code", input: `query=api_key=${key}` });
    expect(event.inputSummary).not.toContain(key);
    expect(event.inputSummary).toContain("[REDACTED]");
  });

  it("carries the denied reason on denials", () => {
    const event = recordToolCall({
      tool: "read_file",
      input: "path=.env",
      result: "denied",
      deniedReason: "sensitive_file_denied",
    });
    expect(event.result).toBe("denied");
    expect(event.deniedReason).toBe("sensitive_file_denied");
  });

  it("truncates long input summaries", () => {
    const event = recordToolCall({ tool: "search_code", input: "q".repeat(1000) });
    expect(event.inputSummary.length).toBeLessThanOrEqual(AUDIT_SUMMARY_MAX_LENGTH + 1);
  });

  it("applies defaults for omitted fields", () => {
    const event = recordToolCall({ tool: "list_repositories" });
    expect(event.repository).toBe("");
    expect(event.inputSummary).toBe("");
    expect(event.filesAccessed).toBe(0);
    expect(event.filesAccessedPaths).toBeUndefined();
    expect(event.linesAccessed).toBe(0);
    expect(event.bytesReturned).toBe(0);
    expect(event.durationMs).toBe(0);
    expect(event.result).toBe("success");
    expect(event.deniedReason).toBeUndefined();
  });
});
