import { afterEach, describe, expect, it } from "bun:test";
import type { AuditEvent } from "@repobridge/shared";
import { createLogger } from "../logging/index.js";
import { AUDIT_RING_CAPACITY, createAuditRecorder } from "./recorder.js";

const silentLogger = createLogger({ level: "error", console: false });

function event(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    timestamp: new Date().toISOString(),
    tool: "read_file",
    repository: "repo-a",
    inputSummary: "{}",
    filesAccessed: 1,
    linesAccessed: 10,
    bytesReturned: 512,
    durationMs: 3,
    result: "success",
    ...overrides,
  };
}

describe("createAuditRecorder", () => {
  let recorder: ReturnType<typeof createAuditRecorder>;
  afterEach(() => recorder?.clear());

  it("records events and lists them newest first", () => {
    recorder = createAuditRecorder(silentLogger);
    recorder.record(event({ tool: "a", timestamp: "2026-01-01T00:00:00.000Z" }));
    recorder.record(event({ tool: "b", timestamp: "2026-01-01T00:00:01.000Z" }));

    const all = recorder.list();
    expect(all.map((e) => e.tool)).toEqual(["b", "a"]);
  });

  it("filters by tool, repository and result", () => {
    recorder = createAuditRecorder(silentLogger);
    recorder.record(event({ tool: "read_file", repository: "repo-a", result: "success" }));
    recorder.record(event({ tool: "search_code", repository: "repo-a", result: "success" }));
    recorder.record(event({ tool: "read_file", repository: "repo-b", result: "denied", deniedReason: "sensitive" }));

    expect(recorder.list({ tool: "read_file" })).toHaveLength(2);
    expect(recorder.list({ repository: "repo-a", result: "success" })).toHaveLength(2);
    expect(recorder.list({ result: "denied" })).toHaveLength(1);
    expect(recorder.list({ tool: "missing" })).toHaveLength(0);
  });

  it("returns a copy — mutating the listed result does not corrupt the buffer", () => {
    recorder = createAuditRecorder(silentLogger);
    recorder.record(event({ tool: "a" }));
    const listed = recorder.list();
    listed[0]!.tool = "mutated";
    expect(recorder.list()[0]!.tool).toBe("a");
  });

  it("drops the oldest events beyond the ring capacity", () => {
    recorder = createAuditRecorder(silentLogger);
    for (let i = 0; i < AUDIT_RING_CAPACITY + 5; i++) {
      recorder.record(event({ tool: `t${i}` }));
    }
    const all = recorder.list();
    expect(all).toHaveLength(AUDIT_RING_CAPACITY);
    // The five oldest are gone.
    expect(all.some((e) => e.tool === "t0")).toBe(false);
    expect(all[0]!.tool).toBe(`t${AUDIT_RING_CAPACITY + 4}`);
  });

  it("clear() drops everything", () => {
    recorder = createAuditRecorder(silentLogger);
    recorder.record(event());
    recorder.clear();
    expect(recorder.list()).toHaveLength(0);
  });

  it("stop() blocks further recording but keeps existing events readable", () => {
    recorder = createAuditRecorder(silentLogger);
    recorder.record(event({ tool: "a" }));
    recorder.stop();
    recorder.record(event({ tool: "b" }));
    expect(recorder.list().map((e) => e.tool)).toEqual(["a"]);
  });
});
