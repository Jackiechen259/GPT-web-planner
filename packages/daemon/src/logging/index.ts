/**
 * Structured JSON logger for the RepoBridge daemon (plan §59).
 *
 * Emits one JSON object per line to stdout and, when configured, to a
 * size-rotated log file (rotate at ~5 MB, keep the last 3 rotated files).
 * Secret-looking keys are masked before anything is written so API keys and
 * credentials never reach logs.
 */
import { closeSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";

/** Log levels, least to most verbose (plan §59). */
export const LOG_LEVELS = ["error", "warn", "info", "debug", "trace"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * Severity rank per level: trace is the most verbose, error the most severe.
 * A level is emitted only when its rank is at least the configured minimum.
 */
const LOG_LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
};

/** Keys matching this pattern are masked in log output (plan §59 "never log API keys"). */
const SECRET_KEY_PATTERN = /token|key|secret|password|authorization/i;

const REDACTED = "[REDACTED]";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively masks values whose keys look secret so they never reach logs.
 *
 * A later task wires full secret filtering (plan §53, §57); this is the hook it
 * builds on. The root key is empty, so a top-level value is only masked when it
 * appears under a secret-looking key.
 */
export function sanitize(value: unknown, key = ""): unknown {
  if (SECRET_KEY_PATTERN.test(key)) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => sanitize(item));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitize(v, k);
    }
    return out;
  }
  return value;
}

/** Default rotation threshold: ~5 MB (plan §59 "implement log rotation"). */
export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** Number of rotated log files kept alongside the current file. */
export const DEFAULT_LOG_MAX_BACKUPS = 3;

/** One rename step of a rotation, produced by {@link rotationPlan}. */
export interface RotationOp {
  readonly action: "rename";
  readonly from: string;
  readonly to: string;
}

/**
 * Pure rotation plan: shifts `base` -> `base.1` -> `base.2` -> ... -> `base.n`.
 * The caller drops the oldest backup (`base.{maxBackups}`) before applying the
 * renames. Exported so tests can verify rotation without real 5 MB files.
 */
export function rotationPlan(base: string, maxBackups: number): RotationOp[] {
  const ops: RotationOp[] = [];
  for (let i = maxBackups - 1; i >= 1; i--) {
    ops.push({ action: "rename", from: `${base}.${i}`, to: `${base}.${i + 1}` });
  }
  ops.push({ action: "rename", from: base, to: `${base}.1` });
  return ops;
}

/** True when a file of `bytes` bytes is over the `maxBytes` rotation threshold. */
export function shouldRotate(bytes: number, maxBytes: number): boolean {
  return bytes > maxBytes;
}

/** Append-only sink with size-based rotation, shared by all logger instances. */
export interface LogWriter {
  write(line: string): void;
  close(): void;
}

/**
 * Appends JSON lines to a file and rotates it when it exceeds `maxBytes`,
 * keeping the last `maxBackups` rotated files. Rotation happens before a write
 * that would push the current file past the threshold.
 */
export class RotatingLogWriter implements LogWriter {
  private fd: number | null = null;
  private bytes: number;

  constructor(
    private readonly filePath: string,
    private readonly maxBytes: number = DEFAULT_LOG_MAX_BYTES,
    private readonly maxBackups: number = DEFAULT_LOG_MAX_BACKUPS,
  ) {
    this.bytes = this.currentSize();
  }

  private currentSize(): number {
    try {
      return statSync(this.filePath).size;
    } catch {
      // File does not exist yet — start from zero.
      return 0;
    }
  }

  write(line: string): void {
    const length = Buffer.byteLength(line) + 1; // +1 for the trailing newline
    if (shouldRotate(this.bytes + length, this.maxBytes)) {
      this.rotate();
    }
    this.fd ??= openSync(this.filePath, "a");
    writeSync(this.fd, line + "\n");
    this.bytes += length;
  }

  /** Rotates the log file: drops the oldest backup and shifts the rest. */
  rotate(): void {
    this.close();
    try {
      rmSync(`${this.filePath}.${this.maxBackups}`);
    } catch {
      // No oldest backup yet.
    }
    for (const op of rotationPlan(this.filePath, this.maxBackups)) {
      try {
        renameSync(op.from, op.to);
      } catch {
        // Missing source is expected until enough logs have accumulated.
      }
    }
    this.bytes = 0;
  }

  close(): void {
    if (this.fd !== null) {
      closeSync(this.fd);
      this.fd = null;
    }
  }
}

/** Structured logger facade. Meta is JSON-serialised and secret-sanitised. */
export interface Logger {
  error(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
  trace(message: string, meta?: Record<string, unknown>): void;
  /** Returns a logger that merges `meta` into every subsequent log entry. */
  child(meta: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  /** Minimum level to emit; quieter levels are dropped (default "info"). */
  level?: LogLevel;
  /** When set, JSON lines are appended to this rotating log file as well. */
  file?: string;
  /** When false, nothing is written to stdout (default true). */
  console?: boolean;
}

function makeLogger(
  minLevel: LogLevel,
  writeToConsole: boolean,
  writer: RotatingLogWriter | null,
  baseMeta: Record<string, unknown>,
): Logger {
  const emit = (level: LogLevel, message: string, meta: Record<string, unknown> = {}): void => {
    if (LOG_LEVEL_RANK[level] < LOG_LEVEL_RANK[minLevel]) return;
    const entry = {
      ...(sanitize({ ...baseMeta, ...meta }) as Record<string, unknown>),
      ts: new Date().toISOString(),
      level,
      msg: message,
    };
    const line = JSON.stringify(entry);
    if (writeToConsole) process.stdout.write(line + "\n");
    writer?.write(line);
  };

  return {
    error: (message, meta) => emit("error", message, meta),
    warn: (message, meta) => emit("warn", message, meta),
    info: (message, meta) => emit("info", message, meta),
    debug: (message, meta) => emit("debug", message, meta),
    trace: (message, meta) => emit("trace", message, meta),
    child: (meta) => makeLogger(minLevel, writeToConsole, writer, { ...baseMeta, ...meta }),
  };
}

/**
 * Creates a structured JSON logger writing to stdout and, if `file` is given,
 * to a rotating log file (created recursively). `ts`, `level` and `msg` are
 * always present and authoritative; other meta is sanitised for secrets.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const minLevel = options.level ?? "info";
  const writeToConsole = options.console ?? true;
  let writer: RotatingLogWriter | null = null;
  if (options.file) {
    mkdirSync(dirname(options.file), { recursive: true });
    writer = new RotatingLogWriter(options.file);
  }
  return makeLogger(minLevel, writeToConsole, writer, {});
}
