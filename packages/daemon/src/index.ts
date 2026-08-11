/**
 * RepoBridge daemon entrypoint — orchestration only.
 *
 * Parses args, loads config, starts the structured logger and the HTTP server,
 * then owns graceful shutdown on SIGINT/SIGTERM. All business logic lives in
 * the modules under src/.
 */
import { join } from "node:path";
import { loadConfig } from "./config/index.js";
import { createLogger, type Logger } from "./logging/index.js";
import { PortInUseError, startServer } from "./server/index.js";
import { VERSION } from "./version.js";

/** A service that can be stopped as part of graceful shutdown. */
export interface ShutdownTarget {
  stop(): Promise<void>;
}

export interface ShutdownCoordinator {
  /**
   * Starts a graceful shutdown (idempotent — the first signal wins).
   * Resolves to the exit code the process should use: 0 on success, 1 on
   * failure to stop.
   */
  trigger(signal: string): Promise<number>;
}

/**
 * Coordinates graceful shutdown: stops the server exactly once, then reports
 * the exit code (0 on success, 1 on stop failure). `onExit` is injectable so
 * tests can assert the exit side effect without killing the test runner; the
 * entrypoint defaults it to `process.exit`.
 */
export function createShutdownCoordinator(
  target: ShutdownTarget,
  logger: Logger,
  onExit: (code: number) => void = (code) => process.exit(code),
): ShutdownCoordinator {
  let inFlight: Promise<number> | null = null;

  const start = (signal: string): Promise<number> => {
    logger.info("shutting down", { signal });
    return target
      .stop()
      .then(() => {
        logger.info("shutdown complete");
        onExit(0);
        return 0;
      })
      .catch((err: unknown) => {
        logger.error("error during shutdown", {
          error: err instanceof Error ? err.message : String(err),
        });
        onExit(1);
        return 1;
      });
  };

  return {
    trigger(signal: string): Promise<number> {
      if (inFlight === null) inFlight = start(signal);
      return inFlight;
    },
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes("--version")) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  let config;
  try {
    config = loadConfig(args);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`repobridge-daemon: ${message}\n`);
    process.exit(2);
    return;
  }

  const logger = createLogger({
    level: config.logLevel,
    file: join(config.appDataDir, "daemon.log"),
  });

  logger.info("RepoBridge daemon starting", {
    version: VERSION,
    host: config.host,
    port: config.port,
    logLevel: config.logLevel,
    dataDir: config.appDataDir,
  });

  let handle;
  try {
    handle = startServer(config, logger);
  } catch (err) {
    if (err instanceof PortInUseError) {
      logger.error("failed to start server", {
        error: err.message,
        host: err.host,
        port: err.port,
      });
      process.exit(1);
      return;
    }
    throw err;
  }

  logger.info("RepoBridge daemon ready", {
    url: handle.url,
    port: handle.port,
    pid: process.pid,
  });

  const shutdown = createShutdownCoordinator(handle, logger);
  process.on("SIGINT", () => {
    void shutdown.trigger("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown.trigger("SIGTERM");
  });
}

if (import.meta.main) {
  void main();
}
