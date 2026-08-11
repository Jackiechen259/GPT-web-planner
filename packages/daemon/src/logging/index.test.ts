import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_LOG_MAX_BACKUPS,
  RotatingLogWriter,
  createLogger,
  rotationPlan,
  sanitize,
  shouldRotate,
} from "./index.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "repobridge-log-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function readEntries(file: string): Record<string, unknown>[] {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

/** Reads a log entry, failing loudly if the index is out of bounds. */
function at(entries: Record<string, unknown>[], index: number): Record<string, unknown> {
  const entry = entries[index];
  if (entry === undefined) throw new Error(`no log entry at index ${index}`);
  return entry;
}

describe("logger output", () => {
  it("writes parseable JSON lines with ts, level, msg and meta", () => {
    const dir = makeTmpDir();
    const file = join(dir, "daemon.log");
    const logger = createLogger({ level: "info", file, console: false });
    logger.info("hello", { repo: "acme", count: 3 });
    logger.warn("careful", { why: "depth" });

    const lines = readEntries(file);
    expect(lines).toHaveLength(2);

    const first = at(lines, 0);
    const second = at(lines, 1);
    expect(first.level).toBe("info");
    expect(first.msg).toBe("hello");
    expect(first.repo).toBe("acme");
    expect(first.count).toBe(3);
    expect(typeof first.ts).toBe("string");
    expect(Number.isNaN(Date.parse(first.ts as string))).toBe(false);
    expect(second.level).toBe("warn");
    expect(second.why).toBe("depth");
  });

  it("writes to stdout by default and stays silent with console: false", () => {
    const captured: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: string | Uint8Array): boolean => {
      captured.push(String(chunk));
      return true;
    };
    try {
      const loud = createLogger({ level: "info" });
      loud.info("to console");
      expect(captured.some((line) => line.includes('"msg":"to console"'))).toBe(true);
    } finally {
      process.stdout.write = originalWrite;
    }

    captured.length = 0;
    const quiet = createLogger({ level: "info", console: false });
    quiet.info("should not appear");
    expect(captured).toHaveLength(0);
  });
});

describe("level filtering", () => {
  it("drops levels quieter than the configured minimum", () => {
    const dir = makeTmpDir();
    const file = join(dir, "daemon.log");
    const logger = createLogger({ level: "info", file, console: false });
    logger.error("e");
    logger.warn("w");
    logger.info("i");
    logger.debug("d");
    logger.trace("t");

    const levels = readEntries(file).map((entry) => entry.level as string);
    expect(levels).toEqual(["error", "warn", "info"]);
  });

  it("includes debug when level is debug", () => {
    const dir = makeTmpDir();
    const file = join(dir, "daemon.log");
    const logger = createLogger({ level: "debug", file, console: false });
    logger.debug("d");
    logger.trace("t");

    const levels = readEntries(file).map((entry) => entry.level as string);
    expect(levels).toEqual(["debug"]);
  });
});

describe("child loggers", () => {
  it("merges inherited meta into every entry", () => {
    const dir = makeTmpDir();
    const file = join(dir, "daemon.log");
    const logger = createLogger({ level: "info", file, console: false });
    const child = logger.child({ component: "indexer", repo: "acme" });
    child.info("step done", { step: 2 });

    const lines = readEntries(file);
    expect(lines).toHaveLength(1);
    expect(at(lines, 0).component).toBe("indexer");
    expect(at(lines, 0).repo).toBe("acme");
    expect(at(lines, 0).step).toBe(2);
  });
});

describe("sanitize", () => {
  it("masks values under secret-looking keys", () => {
    const out = sanitize({
      apiKey: "sk-123",
      nested: { token: "t", password: "p", safe: 1 },
      headers: { authorization: "Bearer abc" },
      name: "keep",
    });
    expect(out).toEqual({
      apiKey: "[REDACTED]",
      nested: { token: "[REDACTED]", password: "[REDACTED]", safe: 1 },
      headers: { authorization: "[REDACTED]" },
      name: "keep",
    });
  });

  it("masks secret-looking entries inside arrays", () => {
    const out = sanitize({ list: [{ secret: "x" }, { id: 1 }] });
    expect(out).toEqual({ list: [{ secret: "[REDACTED]" }, { id: 1 }] });
  });

  it("does not mask a top-level value whose key is empty", () => {
    expect(sanitize("plain")).toBe("plain");
  });

  it("does not mutate the input", () => {
    const input = { apiKey: "sk-1", nested: { token: "t" } };
    sanitize(input);
    expect(input.apiKey).toBe("sk-1");
    expect(input.nested.token).toBe("t");
  });

  it("masks secrets in real log lines", () => {
    const dir = makeTmpDir();
    const file = join(dir, "daemon.log");
    const logger = createLogger({ level: "info", file, console: false });
    logger.info("connecting", { apiToken: "secret-value", port: 39871 });

    const entry = at(readEntries(file), 0);
    expect(entry.apiToken).toBe("[REDACTED]");
    expect(entry.port).toBe(39871);
  });
});

describe("rotation helpers", () => {
  it("plans the shift of backups newest-first", () => {
    expect(rotationPlan("/tmp/x.log", 3)).toEqual([
      { action: "rename", from: "/tmp/x.log.2", to: "/tmp/x.log.3" },
      { action: "rename", from: "/tmp/x.log.1", to: "/tmp/x.log.2" },
      { action: "rename", from: "/tmp/x.log", to: "/tmp/x.log.1" },
    ]);
  });

  it("decides rotation by the size threshold", () => {
    expect(shouldRotate(6 * 1024 * 1024, 5 * 1024 * 1024)).toBe(true);
    expect(shouldRotate(5 * 1024 * 1024, 5 * 1024 * 1024)).toBe(false);
    expect(shouldRotate(0, 5 * 1024 * 1024)).toBe(false);
  });

  it("rotates a writer at a tiny threshold and keeps only the last backups", () => {
    const dir = makeTmpDir();
    const base = join(dir, "app.log");
    const writer = new RotatingLogWriter(base, 100, DEFAULT_LOG_MAX_BACKUPS);
    for (let i = 0; i < 40; i++) {
      writer.write(JSON.stringify({ i, padding: "0123456789abcdef" }));
    }
    writer.close();

    const files = readdirSync(dir).sort();
    expect(files).toContain("app.log");
    for (let i = 1; i <= DEFAULT_LOG_MAX_BACKUPS; i++) {
      expect(files).toContain(`app.log.${i}`);
    }
    expect(files).not.toContain(`app.log.${DEFAULT_LOG_MAX_BACKUPS + 1}`);

    // The current file is reset below the threshold after rotation.
    expect(existsSync(base)).toBe(true);
    const current = readFileSync(base, "utf8").trim().split("\n");
    expect(current.length).toBeGreaterThan(0);
    expect(current.length).toBeLessThanOrEqual(10);
  });
});
