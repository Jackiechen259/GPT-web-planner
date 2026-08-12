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
import type { AuditStore } from "./audit/store.js";
import type { DaemonConfig } from "./config/index.js";
import type { SettingsStore } from "./config/settings.js";
import type { GitService } from "./git/index.js";
import type { IndexService } from "./indexer/service.js";
import type { Logger } from "./logging/index.js";
import type { RepositoryRegistry } from "./repository/registry.js";

/**
 * A built-in prompt template exposed read-only by the management API via
 * `GET /api/templates`. Structurally identical to `@repobridge/prompts`'
 * `PromptTemplate` (the daemon's `prompts` provider is wired to that package's
 * `BUILTIN_PROMPT_TEMPLATES` in the entrypoint); the local interface lets
 * management.ts route against it without importing the package.
 */
export interface PromptTemplate {
  id: string;
  name: string;
  description: string;
  template: string;
}

/** Supplies the built-in prompt templates the UI's Templates page displays. */
export interface PromptTemplateProvider {
  /** The built-in templates, newest/authoritative order. */
  templates(): readonly PromptTemplate[];
}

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
   * The durable queryable audit store (list/count/clear) the management API
   * reads. The daemon injects it alongside the {@link audit} sink.
   */
  auditStore?: AuditStore;
  /**
   * Runtime-configurable settings (Task 19). When present, the MCP tools
   * enforce CONFIGURED limits and the index/git services pick up user
   * preferences; when absent (tool tests) they fall back to the shared §50
   * constants, keeping behaviour identical.
   */
  settings?: SettingsStore;
  /** Built-in prompt templates (Task 12) exposed read-only by the management API. */
  prompts?: PromptTemplateProvider;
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
  auditStore?: AuditStore;
  settings?: SettingsStore;
  prompts?: PromptTemplateProvider;
}): DaemonServices {
  return {
    config: deps.config,
    logger: deps.logger,
    registry: deps.registry,
    audit: deps.audit,
    auditStore: deps.auditStore,
    settings: deps.settings,
    prompts: deps.prompts,
    extensions: {},
  };
}
