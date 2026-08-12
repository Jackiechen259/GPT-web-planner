/**
 * Typed configuration loader for the RepoBridge daemon.
 *
 * Precedence: CLI flags > environment variables > defaults.
 * The returned config is frozen so later layers cannot mutate it.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MCP_PORT, MCP_HOST } from "@repobridge/shared";

/** Valid log levels, least to most verbose (plan §59). */
export const LOG_LEVELS = ["error", "warn", "info", "debug", "trace"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Resolved daemon configuration. */
export interface DaemonConfig {
  /** Loopback host the daemon binds to. Defaults to shared MCP_HOST. */
  readonly host: string;
  /** TCP port to listen on. Defaults to shared DEFAULT_MCP_PORT. */
  readonly port: number;
  /** Directory for logs, indexes and other daemon state. */
  readonly appDataDir: string;
  /** Minimum log level to emit. Defaults to "info". */
  readonly logLevel: LogLevel;
  /**
   * Explicit path to a ripgrep binary (plan §14 discovery order: config →
   * app-managed → PATH). Undefined lets discovery fall through to the
   * app-managed location and then the system PATH.
   */
  readonly rgPath?: string;
  /**
   * Explicit path to a git binary (plan §17 "Allow custom Git executable
   * path"). Undefined resolves git from the system PATH. When the binary is
   * missing the git service reports GIT_UNAVAILABLE and repository analysis
   * keeps working.
   */
  readonly gitPath?: string;
  /**
   * Management API session secret (plan §53, Task 19). The Tauri host generates
   * it (32 random bytes, base64url) and passes it at launch via env
   * `REPOBRIDGE_MANAGEMENT_SECRET` or `--management-secret`. Every `/api/*`
   * route requires `Authorization: Bearer <secret>`; when it is undefined the
   * management routes DENY all requests (fail closed). Never logged.
   */
  readonly managementSecret?: string;
}

/** Raw CLI flag values before parsing/merging. */
export interface CliOptions {
  port?: string;
  host?: string;
  logLevel?: string;
  dataDir?: string;
  rgPath?: string;
  gitPath?: string;
  managementSecret?: string;
}

/** Thrown when configuration is invalid; the entrypoint reports it and exits non-zero. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const VALID_LOG_LEVELS: ReadonlySet<string> = new Set(LOG_LEVELS);

const VALUE_FLAGS: Readonly<Record<string, keyof CliOptions>> = {
  "--port": "port",
  "--host": "host",
  "--log-level": "logLevel",
  "--data-dir": "dataDir",
  "--rg-path": "rgPath",
  "--git-path": "gitPath",
  "--management-secret": "managementSecret",
};

/** Default daemon data directory: `<os homedir>/.repobridge`. */
export function defaultDataDir(): string {
  return join(homedir(), ".repobridge");
}

/**
 * Parses known flags from the argument list. Both `--flag value` and
 * `--flag=value` forms are accepted. Unknown flags are ignored for forward
 * compatibility with flags added by later tasks (e.g. git/executable paths).
 */
function parseCliFlags(args: readonly string[]): Partial<CliOptions> {
  const out: Partial<CliOptions> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    const inline = arg.match(/^--([a-z-]+)=(.*)$/);
    if (inline) {
      const flag = `--${inline[1]}` as keyof typeof VALUE_FLAGS;
      const key = VALUE_FLAGS[flag];
      if (key !== undefined) out[key] = inline[2];
      continue;
    }
    const key = VALUE_FLAGS[arg];
    if (key === undefined) continue;
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new ConfigError(`flag ${arg} requires a value`);
    }
    out[key] = value;
    i++;
  }
  return out;
}

function parsePort(raw: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(
      `invalid port ${JSON.stringify(raw)}: must be an integer between 1 and 65535`,
    );
  }
  return port;
}

function parseLogLevel(raw: string): LogLevel {
  if (!VALID_LOG_LEVELS.has(raw)) {
    throw new ConfigError(
      `invalid log level ${JSON.stringify(raw)}: expected one of ${LOG_LEVELS.join(", ")}`,
    );
  }
  return raw as LogLevel;
}

export interface LoadConfigOptions {
  /** Environment source. Defaults to process.env; injectable for hermetic tests. */
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Resolves the daemon configuration from CLI flags, environment variables and
 * defaults. Returns a frozen object; throws ConfigError on invalid values.
 */
export function loadConfig(args: readonly string[], options: LoadConfigOptions = {}): DaemonConfig {
  const env = options.env ?? process.env;
  const cli = parseCliFlags(args);

  const host = cli.host ?? env.REPOBRIDGE_HOST ?? MCP_HOST;
  const port = parsePort(cli.port ?? env.REPOBRIDGE_PORT ?? String(DEFAULT_MCP_PORT));
  const appDataDir = cli.dataDir ?? env.REPOBRIDGE_DATA_DIR ?? defaultDataDir();
  const logLevel = parseLogLevel(cli.logLevel ?? env.REPOBRIDGE_LOG_LEVEL ?? "info");
  const rgPath = cli.rgPath ?? env.REPOBRIDGE_RG_PATH;
  const gitPath = cli.gitPath ?? env.REPOBRIDGE_GIT_PATH;
  const managementSecret = cli.managementSecret ?? env.REPOBRIDGE_MANAGEMENT_SECRET;

  return Object.freeze({ host, port, appDataDir, logLevel, rgPath, gitPath, managementSecret });
}
