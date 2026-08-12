/**
 * Daemon service bag shared by the MCP layer.
 *
 * Phase 6a carries only the repository registry, the audit recorder and an
 * extension bag; later tasks (MCP tools, Task 17) extend it with search,
 * symbols, dependencies, git and index services. Keeping them on one typed
 * object means `createMcpServer` and the tool handlers can reach whatever they
 * need without a web of constructor arguments.
 */
import type { AuditSink } from "./audit/recorder.js";
import type { DaemonConfig } from "./config/index.js";
import type { GitService } from "./git/index.js";
import type { IndexService } from "./indexer/service.js";
import type { Logger } from "./logging/index.js";
import type { RepositoryRegistry } from "./repository/registry.js";

/** Everything the daemon owns that the MCP layer may need. */
export interface DaemonServices {
  config: DaemonConfig;
  logger: Logger;
  /** Registered repositories (list/get + mcpEnabled flag). */
  registry: RepositoryRegistry;
  /**
   * Audit sink every MCP tool call is recorded to. The daemon injects the
   * durable SQLite store; tests may inject the in-memory recorder.
   */
  audit: AuditSink;
  /** Read-only git facade (Task 7); wired in by Task 17's tools. */
  gitService?: GitService;
  /** SQLite index service (Task 5); wired in by Task 17's tools. */
  indexService?: IndexService;
  /**
   * Open extension bag for services not yet surfaced to MCP. Currently holds
   * the daemon session secret (§53) reserved for future management endpoints.
   */
  extensions: Record<string, unknown>;
}

/** Builds the phase-6a service bag from the daemon's core dependencies. */
export function createDaemonServices(deps: {
  config: DaemonConfig;
  logger: Logger;
  registry: RepositoryRegistry;
  audit: AuditSink;
}): DaemonServices {
  return {
    config: deps.config,
    logger: deps.logger,
    registry: deps.registry,
    audit: deps.audit,
    extensions: {},
  };
}
