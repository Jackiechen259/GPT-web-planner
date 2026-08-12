/**
 * RepoBridge daemon entrypoint — orchestration only.
 *
 * Parses args, loads config, starts the structured logger and the HTTP server,
 * then owns graceful shutdown on SIGINT/SIGTERM. All business logic lives in
 * the modules under src/.
 */
import { BUILTIN_PROMPT_TEMPLATES } from "@repobridge/prompts";
import { join } from "node:path";
import { createAuditStore } from "./audit/store.js";
import { loadConfig } from "./config/index.js";
import { createSettingsStore } from "./config/settings.js";
import { createLogger, type Logger } from "./logging/index.js";
import { generateSessionSecret } from "./mcp/session-secret.js";
import { startMcpServer } from "./mcp/server.js";
import { registerAllTools } from "./mcp/tools.js";
import { createRepositoryRegistry } from "./repository/registry.js";
import { registerManagementRoutes } from "./server/management.js";
import { createDaemonServices } from "./services.js";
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

  const registry = createRepositoryRegistry(config.appDataDir, logger);
  // Runtime settings (Task 19): the Security/Settings pages persist these to
  // <dataDir>/settings.json; the MCP tools enforce configured limits at call
  // time and the audit store reads the retention window at startup (§49).
  const settings = createSettingsStore({ dataDir: config.appDataDir, logger });
  // Durable daemon-wide audit store (plan §33/§34/§49): runs the retention
  // purge on startup and is injected as the MCP framework's audit recorder.
  const audit = createAuditStore({
    dataDir: config.appDataDir,
    logger,
    maxRetentionDays: settings.get().auditRetentionDays,
  });
  const services = createDaemonServices({
    config,
    logger,
    registry,
    audit,
    auditStore: audit,
    settings,
    // Built-in prompt templates from @repobridge/prompts (plan §44-§48): the
    // management API exposes them read-only via GET /api/templates.
    prompts: { templates: () => BUILTIN_PROMPT_TEMPLATES },
  });

  // Plan §53: the MCP framework generates a per-launch secret for its own
  // future endpoints; the MANAGEMENT secret is the ONE the Tauri host passes in
  // via REPOBRIDGE_MANAGEMENT_SECRET / --management-secret. Both are never
  // exposed over MCP and never logged.
  const sessionSecret = generateSessionSecret();
  services.extensions.sessionSecret = sessionSecret;

  // Authenticated management API (Task 19): every /api/* route requires the
  // management secret (fail-closed); /health and /mcp stay unauthenticated. The
  // index/git services are created during MCP tool registration below, so the
  // routes read them through getters that resolve per request.
  const managementHandler = registerManagementRoutes({
    services: {
      config,
      logger,
      registry,
      audit,
      settings,
      index: () => services.indexService,
      gitService: () => services.gitService,
      prompts: () => services.prompts,
    },
  });

  logger.info("management API ready", {
    secretConfigured: config.managementSecret !== undefined && config.managementSecret !== "",
  });

  let handle;
  try {
    handle = await startMcpServer({
      config,
      logger,
      services,
      auditRecorder: audit,
      managementHandler,
      registerTools: (controller) => {
        registerAllTools(controller, services);
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("failed to start MCP server", { error: message });
    process.exit(1);
    return;
  }

  logger.info("RepoBridge daemon ready", {
    url: handle.url,
    port: handle.port,
    pid: process.pid,
  });

  const shutdown = createShutdownCoordinator(
    {
      stop: async () => {
        await handle.stop();
        audit.stop();
      },
    },
    logger,
  );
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
