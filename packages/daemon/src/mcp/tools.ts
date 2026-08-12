/**
 * The 13 RepoBridge MCP tool implementations (plan §19–§28).
 *
 * Every handler follows the §58 contract: shared-schema input, repository gate
 * (REPOSITORY_NOT_FOUND / REPOSITORY_DISABLED), index gate for index-backed
 * tools (INDEX_NOT_READY), the `resolveRepositoryPath` sandbox, the §8
 * sensitive-file denylist, binary detection, hard §50 limits with truncation
 * metadata, and a sanitized audit record — never raw exceptions, never file
 * contents in logs.
 *
 * `registerAllTools` is wired into the daemon entrypoint through the framework's
 * `registerTools` hook, so sessions materialize exactly these 13 tools.
 *
 * Audit note: the framework auto-records a baseline entry per tools/call and
 * enriches it through the per-call {@link McpToolAuditScope}; `defineTool` fills
 * the tool name, input summary, result and byte count here, while each handler
 * adds repository/file/line specifics.
 */
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import type { AuditEvent, DaemonErrorCode, Repository } from "@repobridge/shared";
import {
  HARD_MAX_DIRECTORY_ENTRIES,
  HARD_MAX_READ_BYTES,
  HARD_MAX_SEARCH_RESULTS,
  MAX_DIRECTORY_ENTRIES,
  MAX_SEARCH_RESULTS,
  findReferencesInputSchema,
  findSymbolInputSchema,
  getFileSymbolsInputSchema,
  getGitDiffInputSchema,
  getGitLogInputSchema,
  getGitStatusInputSchema,
  getIndexStatusInputSchema,
  getRepositoryOverviewInputSchema,
  listDirectoryTreeInputSchema,
  listRepositoriesInputSchema,
  readFileInputSchema,
  searchCodeInputSchema,
  traceDependenciesInputSchema,
} from "@repobridge/shared";
import { findReferences } from "../dependency/references.js";
import { DependencyFileNotFoundError, traceDependencies } from "../dependency/traverse.js";
import { createGitService } from "../git/index.js";
import type { IndexDb } from "../indexer/db.js";
import { openIndexDb } from "../indexer/db.js";
import { createIndexService } from "../indexer/service.js";
import { BINARY_SNIFF_BYTES, isBinarySample, MANIFEST_FILENAMES } from "../security/classify.js";
import { createIgnoreMatcher } from "../security/ignore.js";
import {
  DEFAULT_LIMITS,
  limitsFromSettings,
  type ResolvedLimits,
} from "../security/limits.js";
import {
  pathOutsideRepository,
  PathOutsideRepositoryError,
  resolveRepositoryPath,
} from "../security/path-sandbox.js";
import { deniedSensitiveResponse, isSensitivePath } from "../security/sensitive-files.js";
import { searchCode } from "../search/index.js";
import type { DaemonServices } from "../services.js";
import { findSymbol, getSymbolsForFile } from "../symbols/index.js";
import { daemonErrorToMcpResult, truncationResult } from "./errors.js";
import type { McpToolResult } from "./errors.js";
import type { McpServerController, McpToolCallContext, McpToolDefinition } from "./server.js";

/** The exact 13 tools, in the plan's §19–§28 order. */
export const TOOL_NAMES = [
  "list_repositories",
  "get_repository_overview",
  "list_directory_tree",
  "search_code",
  "read_file",
  "get_file_symbols",
  "find_symbol",
  "find_references",
  "trace_dependencies",
  "get_git_status",
  "get_git_diff",
  "get_git_log",
  "get_index_status",
] as const;

/** Thrown for a deliberate, known-code rejection (gate/limit enforcement). */
class ToolError extends Error {
  readonly code: DaemonErrorCode;
  constructor(code: DaemonErrorCode, message: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

/** The audit fields a tool supplies; timestamp + duration are filled by the framework. */
type RichAudit = Omit<AuditEvent, "timestamp" | "durationMs">;

/** A handler's return: the MCP result plus the audit specifics it records. */
interface ToolOutcome {
  result: McpToolResult;
  audit: Partial<RichAudit>;
}

/** A gate result: either a usable value or an already-built error outcome. */
type GateResult<T> =
  | { ok: true; value: T }
  | (ToolOutcome & { ok: false });

/** Builds a complete rich audit with defaults so nothing is left to the baseline. */
function auditEvent(partial: Partial<RichAudit> = {}): RichAudit {
  return {
    tool: "",
    repository: "",
    inputSummary: "",
    filesAccessed: 0,
    linesAccessed: 0,
    bytesReturned: 0,
    result: "success",
    ...partial,
  };
}

/** Short, sanitised summary of a tool's arguments for the audit (never content). */
function summarizeInput(input: {
  repo_id?: unknown;
  path?: unknown;
  query?: unknown;
  symbol?: unknown;
  direction?: unknown;
}): string {
  const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
  const parts: string[] = [];
  const repoId = str(input.repo_id);
  if (repoId !== undefined) parts.push(`repo=${repoId}`);
  const path = str(input.path);
  if (path !== undefined) parts.push(`path=${path}`);
  const query = str(input.query);
  if (query !== undefined) parts.push(`query=${query}`);
  const symbol = str(input.symbol);
  if (symbol !== undefined) parts.push(`symbol=${symbol}`);
  const direction = str(input.direction);
  if (direction !== undefined) parts.push(`direction=${direction}`);
  const summary = parts.join(" ");
  return summary.length > 200 ? `${summary.slice(0, 200)}…` : summary;
}

/** A JSON-text success result. */
function okJson(payload: unknown): McpToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

/** §58 FILE_NOT_FOUND result. */
function fileNotFound(requestedPath: string): McpToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: "FILE_NOT_FOUND",
          path: requestedPath,
          message: `No such file or directory in the repository: ${requestedPath}`,
        }),
      },
    ],
  };
}

/** FILE_NOT_FOUND-style result for a path that exists but is not the expected type. */
function wrongType(requestedPath: string, expected: string): McpToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: "FILE_NOT_FOUND",
          path: requestedPath,
          message: `The requested path is not a ${expected}: ${requestedPath}`,
        }),
      },
    ],
  };
}

/**
 * Wraps a tool handler so the framework's audit enrichment is automatic:
 * validates the shared schema (→ `invalid_input`), records the audit on every
 * exit path (success / denial / error), and maps any unexpected throw to a
 * structured result instead of leaking a raw exception.
 */
function defineTool<S extends z.ZodType>(
  name: string,
  definition: {
    description: string;
    inputSchema: S;
    handler: (input: z.output<S>, extra: McpToolCallContext) => Promise<ToolOutcome>;
  },
): McpToolDefinition {
  const invalidInput = (args: unknown): McpToolResult => {
    const parsed = definition.inputSchema.safeParse(args);
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: "invalid_input",
            message: "The tool arguments do not match the expected schema.",
            issues: parsed.success ? undefined : parsed.error.issues,
          }),
        },
      ],
    };
  };
  return {
    description: definition.description,
    inputSchema: definition.inputSchema,
    readOnly: true,
    handler: async (args, extra) => {
      const parsed = definition.inputSchema.safeParse(args);
      if (!parsed.success) {
        extra.auditScope?.record(
          auditEvent({
            tool: name,
            inputSummary: summarizeInput(args as Record<string, unknown>),
            result: "error",
          }),
        );
        return invalidInput(args);
      }
      try {
        const outcome = await definition.handler(parsed.data, extra);
        const text = outcome.result.content[0]?.text ?? "";
        extra.auditScope?.record(
          auditEvent({
            ...outcome.audit,
            tool: name,
            bytesReturned: outcome.audit.bytesReturned ?? Buffer.byteLength(text),
          }),
        );
        return outcome.result;
      } catch (err) {
        extra.auditScope?.record(
          auditEvent({
            tool: name,
            inputSummary: summarizeInput(args as Record<string, unknown>),
            result: "error",
          }),
        );
        return daemonErrorToMcpResult(err);
      }
    },
  };
}

/**
 * The repository gate: unknown id → REPOSITORY_NOT_FOUND, and a repo that is
 * disabled or not MCP-enabled → REPOSITORY_DISABLED.
 */
function gateRepository(
  services: DaemonServices,
  repoId: string,
  inputSummary: string,
): GateResult<Repository> {
  let repo: Repository;
  try {
    repo = services.registry.get(repoId);
  } catch (err) {
    return {
      ok: false,
      result: daemonErrorToMcpResult(err),
      audit: { repository: repoId, inputSummary, result: "error" },
    };
  }
  if (!repo.enabled || !repo.mcpEnabled) {
    return {
      ok: false,
      result: daemonErrorToMcpResult(
        new ToolError(
          "REPOSITORY_DISABLED",
          `repository "${repo.id}" is not enabled for MCP access`,
        ),
      ),
      audit: {
        repository: repo.id,
        inputSummary,
        result: "denied",
        deniedReason: "repository_disabled",
      },
    };
  }
  return { ok: true, value: repo };
}

/** The index gate for index-backed tools: not ready → INDEX_NOT_READY. */
function gateIndex(
  services: DaemonServices,
  repo: Repository,
  inputSummary: string,
): GateResult<IndexDb> {
  if (repo.indexStatus !== "ready") {
    return {
      ok: false,
      result: daemonErrorToMcpResult(
        new ToolError(
          "INDEX_NOT_READY",
          `repository "${repo.id}" is not indexed yet (status: ${repo.indexStatus}). Index the repository before using symbol, reference or dependency tools.`,
        ),
      ),
      audit: {
        repository: repo.id,
        inputSummary,
        result: "denied",
        deniedReason: `index_not_ready:${repo.indexStatus}`,
      },
    };
  }
  return { ok: true, value: openIndexDb(repo.id, services.config.appDataDir) };
}

/** Runs `fn` with a freshly opened index db, closing it on every exit path. */
async function withIndexGate(
  services: DaemonServices,
  repo: Repository,
  inputSummary: string,
  fn: (db: IndexDb) => Promise<ToolOutcome>,
): Promise<ToolOutcome> {
  const gate = gateIndex(services, repo, inputSummary);
  if (!gate.ok) return gate;
  try {
    return await fn(gate.value);
  } finally {
    gate.value.close();
  }
}

/** §58 PATH_OUTSIDE_REPOSITORY denial (with the requested path, per the sandbox). */
function pathEscapeResult(repo: Repository, requestedPath: string): McpToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(pathOutsideRepository(repo.canonicalRootPath, requestedPath)) }],
  };
}

/**
 * Sandboxes a requested path: resolves it inside the repository or returns the
 * structured PATH_OUTSIDE_REPOSITORY denial with a `denied` audit entry.
 */
function sandbox(repo: Repository, requestedPath: string, inputSummary: string): GateResult<string> {
  try {
    return { ok: true, value: resolveRepositoryPath(repo.canonicalRootPath, requestedPath) };
  } catch (err) {
    if (err instanceof PathOutsideRepositoryError) {
      return {
        ok: false,
        result: pathEscapeResult(repo, requestedPath),
        audit: {
          repository: repo.id,
          inputSummary,
          result: "denied",
          deniedReason: "path_outside_repository",
        },
      };
    }
    throw err;
  }
}

/** §8 sensitive-file denial (denied audit with `sensitive_file_denied`). */
function sensitiveDenial(repo: Repository, requestedPath: string, inputSummary: string): ToolOutcome | null {
  if (!isSensitivePath(repo.canonicalRootPath, requestedPath)) return null;
  return {
    result: {
      isError: true,
      content: [
        { type: "text", text: JSON.stringify(deniedSensitiveResponse(repo.canonicalRootPath, requestedPath)) },
      ],
    },
    audit: {
      repository: repo.id,
      inputSummary,
      result: "denied",
      deniedReason: "sensitive_file_denied",
    },
  };
}

/** Absolute → repo-relative path (forward slashes), for results and the sandbox. */
function toRel(repo: Repository, abs: string): string {
  return relative(repo.canonicalRootPath, abs).replace(/\\/g, "/");
}

/** The distinct languages present among up to `fileCap` indexed files. */
function languagesFromDb(db: IndexDb, fileCap: number): string[] {
  const langs = new Set<string>();
  let scanned = 0;
  let offset = 0;
  const PAGE = 500;
  for (;;) {
    const files = db.getFiles(PAGE, offset);
    if (files.length === 0) break;
    for (const file of files) {
      if (file.language !== undefined) langs.add(file.language);
      scanned += 1;
      if (scanned >= fileCap) return [...langs].sort();
    }
    offset += files.length;
  }
  return [...langs].sort();
}

/** Source-language count among up to `fileCap` indexed files (bounded overview scan). */
function countSourceFiles(db: IndexDb, fileCap: number): number {
  let source = 0;
  let scanned = 0;
  let offset = 0;
  const PAGE = 500;
  for (;;) {
    const files = db.getFiles(PAGE, offset);
    if (files.length === 0) break;
    for (const file of files) {
      if (file.language !== undefined) source += 1;
      scanned += 1;
      if (scanned >= fileCap) return source;
    }
    offset += files.length;
  }
  return source;
}

/** Derives a coarse repository type from manifests and indexed languages. */
function repositoryType(manifests: readonly string[], languages: readonly string[]): string {
  const has = (name: string): boolean => manifests.includes(name);
  if (has("package.json")) return "node";
  if (has("Cargo.toml")) return "rust";
  if (has("go.mod")) return "go";
  if (has("pyproject.toml") || has("setup.py") || has("requirements.txt") || has("Pipfile")) return "python";
  if (has("pom.xml") || manifests.some((m) => m.startsWith("build.gradle"))) return "java";
  if (has("composer.json")) return "php";
  if (has("Gemfile")) return "ruby";
  if (has("mix.exs")) return "elixir";
  if (has("Package.swift")) return "swift";
  if (languages.includes("typescript") || languages.includes("javascript")) return "node";
  if (languages.includes("python")) return "python";
  if (languages.includes("rust")) return "rust";
  if (languages.includes("go")) return "go";
  return "unknown";
}

/** Reads up to `n` bytes from the start of a file (for the binary sniff). */
function readFirstBytes(absPath: string, n: number): Buffer {
  const fd = openSync(absPath, "r");
  try {
    const buf = Buffer.alloc(n);
    const read = readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, Math.max(0, read));
  } finally {
    closeSync(fd);
  }
}

/**
 * Streams numbered lines `L<n> …` from a file for the requested window, bounded
 * by `maxLines` and `maxBytes`. Lines before `startLine` are skipped by a single
 * forward pass. Returns `truncated` when more content follows the returned
 * window (line cap, byte cap, or an oversized unterminated line).
 */
function readFileWindow(
  absPath: string,
  startLine: number,
  maxLines: number,
  maxBytes: number,
): { lines: string[]; truncated: boolean } {
  const fd = openSync(absPath, "r");
  try {
    const out: string[] = [];
    let bytes = 0;
    let lineNo = 1;
    let buffer = "";
    const CHUNK = 64 * 1024;
    let capped = false;
    let eof = false;

    while (!capped && !eof) {
      // A single logical line larger than the hard byte ceiling can never be
      // returned — stop accumulating it instead of buffering the whole file.
      if (buffer.length > HARD_MAX_READ_BYTES) {
        capped = true;
        break;
      }
      const chunk = Buffer.alloc(CHUNK);
      const n = readSync(fd, chunk, 0, CHUNK, null);
      if (n <= 0) {
        eof = true;
        break;
      }
      buffer += chunk.subarray(0, n).toString("utf8");
      let idx = buffer.indexOf("\n");
      while (!capped && idx !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (lineNo >= startLine) {
          const outLine = `L${lineNo} ${line}`;
          const lineBytes = Buffer.byteLength(outLine) + 1;
          if (out.length >= maxLines || bytes + lineBytes > maxBytes) {
            capped = true;
            break;
          }
          out.push(outLine);
          bytes += lineBytes;
        }
        lineNo += 1;
        idx = buffer.indexOf("\n");
      }
    }

    let truncated = false;
    if (capped) {
      // Any cap hit means at least one requested line was dropped (the line cap,
      // the byte cap, or an oversized unterminated line), so the returned window
      // is necessarily incomplete — even when the dropped line was the file's
      // last line and no further bytes remain on disk. (An earlier probe could
      // miss that exact case and report truncated=false, silently losing the
      // final line while the client believed it saw the whole file.)
      truncated = true;
    } else if (buffer.length > 0) {
      // EOF with an unterminated final line — emit it (no trailing newline).
      if (lineNo >= startLine) {
        const outLine = `L${lineNo} ${buffer}`;
        const lineBytes = Buffer.byteLength(outLine) + 1;
        if (bytes + lineBytes <= maxBytes) {
          out.push(outLine);
        } else {
          truncated = true;
        }
      }
    }
    return { lines: out, truncated };
  } finally {
    closeSync(fd);
  }
}

/** Formats a symbol row like the plan example: `OrderService class  L40-L520`. */
function formatSymbol(symbol: { name: string; kind: string; startLine?: number; endLine?: number }): string {
  const suffix = symbol.kind === "function" || symbol.kind === "method" ? "()" : "";
  const range =
    symbol.startLine !== undefined && symbol.endLine !== undefined
      ? `L${symbol.startLine}-L${symbol.endLine}`
      : symbol.startLine !== undefined
        ? `L${symbol.startLine}`
        : "";
  return `${symbol.name}${suffix} ${symbol.kind}  ${range}`.trimEnd();
}

/**
 * Registers all 13 tools on the controller. Lazily wires the git and index
 * services into the service bag when a later task has not already done so.
 * Returns the number of tools registered (13).
 */
export function registerAllTools(controller: McpServerController, services: DaemonServices): number {
  if (services.gitService === undefined) {
    services.gitService = createGitService({
      config: services.config,
      logger: services.logger,
      // Configured §50 diff budget, read at call time so PUT /api/settings takes
      // effect without a restart. Falls back to the shared constant.
      maxGitDiffBytes: () =>
        services.settings !== undefined
          ? limitsFromSettings(services.settings.get()).maxGitDiffBytes
          : DEFAULT_LIMITS.maxGitDiffBytes,
    });
  }
  if (services.indexService === undefined) {
    services.indexService = createIndexService({
      dataDir: services.config.appDataDir,
      registry: services.registry,
      logger: services.logger,
      ...(services.settings !== undefined
        ? { extraPatterns: services.settings.get().customIgnorePatterns }
        : {}),
    });
  }
  const git = services.gitService;
  const indexService = services.indexService;

  /**
   * Resolves the effective §50 limits at call time so a settings update takes
   * effect immediately. Without a settings store (tool tests) it is always
   * {@link DEFAULT_LIMITS} — identical to the constants-as-defaults behaviour
   * the tool tests were written against.
   */
  const limits = (): ResolvedLimits =>
    services.settings !== undefined ? limitsFromSettings(services.settings.get()) : DEFAULT_LIMITS;

  const register = <S extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: S,
    handler: (input: z.output<S>) => Promise<ToolOutcome>,
  ): void => {
    controller.registerTool(name, defineTool(name, { description, inputSchema, handler }));
  };

  register("list_repositories", `Lists the local repositories currently authorised for MCP access. Use this first to discover which repo_id to pass to every other tool — before deciding what to analyse. Returns only repository ids, names, a language summary, file counts, index status and git availability; it never exposes filesystem paths and never reads file contents.`, listRepositoriesInputSchema, async () => {
    const authorized = services.registry.list().filter((r) => r.enabled && r.mcpEnabled);
    const gitAvailable = await git.isAvailable();
    const repositories = authorized.map((repo) => {
      let fileCount = repo.fileCount;
      let languages: string[] = [];
      if (repo.indexStatus === "ready") {
        const db = openIndexDb(repo.id, services.config.appDataDir);
        try {
          fileCount = db.getStats().files;
          languages = languagesFromDb(db, 1000);
        } finally {
          db.close();
        }
      }
      return {
        id: repo.id,
        name: repo.name,
        language_summary: languages,
        file_count: fileCount,
        index_status: repo.indexStatus,
        git_available: gitAvailable,
      };
    });
    return {
      result: okJson({ repositories, count: repositories.length }),
      audit: { inputSummary: `authorized=${repositories.length}` },
    };
  });

  register("get_repository_overview", `Cheap orientation over a repository: repository type, languages, manifests, top-level modules, test directories, git branch and index status. Use this BEFORE list_directory_tree, search_code or read_file so you know what to look for (progressive exploration). It reads only the top level of the tree and index statistics — do not draw architectural conclusions from it alone; follow up with search_code and read_file.`, getRepositoryOverviewInputSchema, async (input) => {
    const summary = summarizeInput(input);
    const gate = gateRepository(services, input.repo_id, summary);
    if (!gate.ok) return gate;
    const repo = gate.value;
    const root = repo.canonicalRootPath;

    const matcher = createIgnoreMatcher();
    const topLevel: { name: string; type: "dir" | "file" }[] = [];
    const testDirNames = new Set(["test", "tests", "__tests__", "spec", "specs"]);
    const testDirs: string[] = [];
    const manifests: string[] = [];
    let rawEntries;
    try {
      rawEntries = readdirSync(root, { withFileTypes: true });
    } catch {
      return {
        result: fileNotFound("."),
        audit: { repository: repo.id, inputSummary: summary, result: "error" },
      };
    }
    rawEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of rawEntries) {
      const isDir = entry.isDirectory();
      const ignored = isDir ? matcher.isIgnored(entry.name, true) : matcher.isIgnored(entry.name, false);
      if (ignored) continue;
      if (isSensitivePath(root, entry.name)) continue;
      if (topLevel.length >= 100) break;
      topLevel.push({ name: entry.name, type: isDir ? "dir" : "file" });
      if (!isDir && MANIFEST_FILENAMES.has(entry.name)) manifests.push(entry.name);
      if (isDir) {
        if (testDirNames.has(entry.name)) {
          testDirs.push(entry.name);
        } else {
          // Look one level deeper for test directories (bounded).
          let children;
          try {
            children = readdirSync(join(root, entry.name), { withFileTypes: true });
          } catch {
            continue;
          }
          for (const child of children.slice(0, 100)) {
            if (child.isFile() && MANIFEST_FILENAMES.has(child.name)) {
              manifests.push(`${entry.name}/${child.name}`);
              break;
            }
            if (child.isDirectory() && testDirNames.has(child.name)) {
              testDirs.push(`${entry.name}/${child.name}`);
            }
          }
        }
      }
    }
    manifests.sort();
    testDirs.sort();

    let languages: string[] = [];
    let fileCount = repo.fileCount;
    let sourceFileCount: number | undefined;
    if (repo.indexStatus === "ready") {
      const db = openIndexDb(repo.id, services.config.appDataDir);
      try {
        const stats = db.getStats();
        fileCount = stats.files;
        languages = languagesFromDb(db, 2000);
        sourceFileCount = countSourceFiles(db, 2000);
      } finally {
        db.close();
      }
    }

    let gitBranch: string | null = null;
    if (await git.isAvailable()) {
      try {
        gitBranch = (await git.getStatus(root)).branch;
      } catch {
        gitBranch = null; // not a git repository — overview keeps working
      }
    }

    return {
      result: okJson({
        repo_id: repo.id,
        name: repo.name,
        repository_type: repositoryType(manifests, languages),
        languages,
        manifests,
        top_level_entries: topLevel,
        file_count: fileCount,
        ...(sourceFileCount !== undefined ? { source_file_count: sourceFileCount } : {}),
        test_directories: testDirs,
        git_branch: gitBranch,
        git_available: await git.isAvailable(),
        index_status: repo.indexStatus,
      }),
      audit: { repository: repo.id, inputSummary: summary },
    };
  });

  register("list_directory_tree", `Lists the file and directory layout of a repository, optionally scoped to a path, to a bounded depth (default 2). Skipped entries include ignored/generated directories (node_modules, dist, .git, ...) and sensitive files. Hard cap 2000 entries (default 500); when the cap is hit the response marks truncated so you can narrow the path. Use after get_repository_overview to navigate before searching or reading.`, listDirectoryTreeInputSchema, async (input) => {
    const summary = summarizeInput(input);
    const gate = gateRepository(services, input.repo_id, summary);
    if (!gate.ok) return gate;
    const repo = gate.value;
    const requested = input.path ?? ".";

    const denied = sensitiveDenial(repo, requested, summary);
    if (denied !== null) return denied;

    const s = sandbox(repo, requested, summary);
    if (!s.ok) return s;
    const abs = s.value;
    const rel = toRel(repo, abs);

    let st;
    try {
      st = statSync(abs);
    } catch {
      return {
        result: fileNotFound(requested),
        audit: { repository: repo.id, inputSummary: summary, result: "error" },
      };
    }
    if (!st.isDirectory()) {
      return {
        result: wrongType(requested, "directory"),
        audit: { repository: repo.id, inputSummary: summary, result: "error" },
      };
    }

    const matcher = createIgnoreMatcher();
    // §50 budget: the schema pre-fills the shared soft default (500); treat that
    // as "unspecified" so a configured soft default applies, then clamp to the
    // configured hard cap (itself bounded by the schema's absolute ceiling).
    const lim = limits();
    const entryBudget = Math.min(
      Math.max(
        1,
        Math.floor(input.max_entries === MAX_DIRECTORY_ENTRIES ? lim.maxDirectoryEntries : input.max_entries),
      ),
      Math.min(lim.hardMaxDirectoryEntries, HARD_MAX_DIRECTORY_ENTRIES),
    );
    const entries: { path: string; name: string; type: "dir" | "file" }[] = [];
    let truncated = false;
    const queue: { abs: string; rel: string; depth: number }[] = [
      { abs, rel: rel === "." ? "" : rel, depth: 0 },
    ];
    while (queue.length > 0 && !truncated) {
      const current = queue.shift() as { abs: string; rel: string; depth: number };
      if (current.depth >= input.depth) continue;
      let children;
      try {
        children = readdirSync(current.abs, { withFileTypes: true });
      } catch {
        continue; // an unreadable subdirectory is skipped, not fatal
      }
      children.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of children) {
        const childRel = current.rel === "" ? entry.name : `${current.rel}/${entry.name}`;
        if (isSensitivePath(repo.canonicalRootPath, childRel)) continue;
        const isDir = entry.isDirectory();
        const ignored = isDir ? matcher.isIgnored(childRel, true) : matcher.isIgnored(childRel, false);
        if (ignored) continue;
        if (entries.length >= entryBudget) {
          truncated = true;
          break;
        }
        entries.push({ path: childRel, name: entry.name, type: isDir ? "dir" : "file" });
        if (isDir) {
          queue.push({ abs: join(current.abs, entry.name), rel: childRel, depth: current.depth + 1 });
        }
      }
    }

    return {
      result: okJson({
        root: rel === "" || rel === "." ? "." : rel,
        depth: input.depth,
        entries,
        entries_returned: entries.length,
        truncated,
      }),
      audit: { repository: repo.id, inputSummary: summary, filesAccessed: entries.length },
    };
  });

  register("search_code", `Use this when you need to locate implementations, symbols, references, configuration keys, or architectural concepts. Search before requesting large file reads. Optional scoping by path, regex, case-sensitivity, glob and language; up to 200 results (default 50). Do not infer implementation behaviour from filenames alone. When you have found a relevant file, read it with read_file (or get_file_symbols on large files).`, searchCodeInputSchema, async (input) => {
    const summary = summarizeInput(input);
    const gate = gateRepository(services, input.repo_id, summary);
    if (!gate.ok) return gate;
    const repo = gate.value;

    // Sandbox the optional scope BEFORE searching — searchCode re-sandboxes
    // too, but this yields the structured denial + denied audit.
    if (input.path !== undefined) {
      const s = sandbox(repo, input.path, summary);
      if (!s.ok) return s;
    }

    const db = repo.indexStatus === "ready" ? openIndexDb(repo.id, services.config.appDataDir) : null;
    try {
      const lim = limits();
      const response = await searchCode(
        {
          repository: { id: repo.id, canonicalRootPath: repo.canonicalRootPath },
          db,
          rgPath: services.config.rgPath,
          dataDir: services.config.appDataDir,
          log: services.logger,
          // §50 configured budgets: the soft default governs an unspecified
          // request; the hard cap bounds any explicit request.
          limits: {
            maxSearchResults: lim.maxSearchResults,
            hardMaxSearchResults: lim.hardMaxSearchResults,
          },
        },
        {
          ...input,
          // The schema pre-fills the shared soft default (50); treat it as
          // "unspecified" so the configured soft default applies.
          max_results:
            input.max_results === MAX_SEARCH_RESULTS ? lim.maxSearchResults : input.max_results,
        },
      );
      // §8 belt-and-braces: ripgrep skips hidden files by default, but the FTS
      // fallback indexes config files too — never surface a sensitive-file hit.
      const results = response.results.filter(
        (r) => !isSensitivePath(repo.canonicalRootPath, r.path),
      );
      const payload = {
        engine: response.engine,
        query: response.query,
        results,
        total_results: results.length,
        truncated: response.truncated,
        limits: {
          max_results: response.limits.maxResults,
          hard_max_results: response.limits.hardMaxResults,
        },
        ...(response.warnings !== undefined ? { warnings: response.warnings } : {}),
      };
      return {
        result: okJson(payload),
        audit: {
          repository: repo.id,
          inputSummary: summary,
          filesAccessed: results.length,
        },
      };
    } finally {
      if (db !== null) db.close();
    }
  });

  register("read_file", `Reads a source file with numbered lines, optionally a line range (start_line/end_line). Prefer targeted ranges over reading whole files; use get_file_symbols to navigate large files and search_code to locate relevant lines first. Returns at most 400 lines by default (up to 1000 via an explicit range) and 128 KiB; a larger result is truncated with a trailing {"truncated":true,"returned_lines":N,"next_start_line":M} line so you can page forward. Sensitive (credential) files and binary files are never returned.`, readFileInputSchema, async (input) => {
    const summary = summarizeInput(input);
    const gate = gateRepository(services, input.repo_id, summary);
    if (!gate.ok) return gate;
    const repo = gate.value;
    const requested = input.path;

    const denied = sensitiveDenial(repo, requested, summary);
    if (denied !== null) return denied;

    const s = sandbox(repo, requested, summary);
    if (!s.ok) return s;
    const abs = s.value;
    const rel = toRel(repo, abs);

    let st;
    try {
      st = statSync(abs);
    } catch {
      return {
        result: fileNotFound(requested),
        audit: { repository: repo.id, inputSummary: summary, result: "error" },
      };
    }
    if (!st.isFile()) {
      return {
        result: wrongType(requested, "file"),
        audit: { repository: repo.id, inputSummary: summary, result: "error" },
      };
    }

    if (isBinarySample(readFirstBytes(abs, BINARY_SNIFF_BYTES))) {
      return {
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "BINARY_FILE",
                path: rel,
                message: "The requested file is binary and cannot be read as text.",
                size_bytes: st.size,
                detected: "binary",
              }),
            },
          ],
        },
        audit: { repository: repo.id, inputSummary: summary, result: "denied", deniedReason: "binary_file" },
      };
    }

    const startLine = input.start_line ?? 1;
    if (input.end_line !== undefined && input.end_line < startLine) {
      return {
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "invalid_input",
                message: "end_line must be greater than or equal to start_line.",
              }),
            },
          ],
        },
        audit: { repository: repo.id, inputSummary: summary, result: "error" },
      };
    }
    const lim = limits();
    const lineBudget =
      input.end_line === undefined
        ? lim.maxReadLines
        : Math.min(input.end_line - startLine + 1, lim.hardMaxReadLines);

    const window = readFileWindow(abs, startLine, lineBudget, lim.maxReadBytes);
    let text = window.lines.join("\n");
    if (window.truncated) {
      text += `\n${JSON.stringify(
        truncationResult({ returnedLines: window.lines.length, nextStartLine: startLine + window.lines.length }),
      )}`;
    }
    return {
      result: { content: [{ type: "text", text }] },
      audit: {
        repository: repo.id,
        inputSummary: summary,
        filesAccessed: 1,
        linesAccessed: window.lines.length,
      },
    };
  });

  register("get_file_symbols", `Lists the symbols (classes, functions, methods, ...) declared in one file, grouped by their parent, with line ranges — e.g. "OrderService class  L40-L520" / "  createOrder()  L67-L120". Use this before read_file on a large file so you can request targeted line ranges instead of the whole file. Returns {symbols: []} when the file has no indexed symbols. Requires the repository index to be ready.`, getFileSymbolsInputSchema, async (input) => {
    const summary = summarizeInput(input);
    const gate = gateRepository(services, input.repo_id, summary);
    if (!gate.ok) return gate;
    const repo = gate.value;
    const requested = input.path;

    const denied = sensitiveDenial(repo, requested, summary);
    if (denied !== null) return denied;

    const s = sandbox(repo, requested, summary);
    if (!s.ok) return s;
    const rel = toRel(repo, s.value);

    let st;
    try {
      st = statSync(s.value);
    } catch {
      return {
        result: fileNotFound(requested),
        audit: { repository: repo.id, inputSummary: summary, result: "error" },
      };
    }
    if (!st.isFile()) {
      return {
        result: wrongType(requested, "file"),
        audit: { repository: repo.id, inputSummary: summary, result: "error" },
      };
    }

    return withIndexGate(services, repo, summary, async (db) => {
      const rows = getSymbolsForFile(db, rel);
      const parents = new Set(rows.map((r) => r.parentSymbol).filter((p): p is string => p !== undefined));
      const symbols = rows.map((row) =>
        `${row.parentSymbol !== undefined && parents.has(row.parentSymbol) ? "  " : ""}${formatSymbol(row)}`,
      );
      return {
        result: okJson({ path: rel, symbol_count: rows.length, symbols }),
        audit: { repository: repo.id, inputSummary: summary },
      };
    });
  });

  register("find_symbol", `Finds where a symbol (class, function, interface, ...) is declared by name across the repository, optionally filtered by kind. Up to 200 results (default 50). Use this to locate declarations before reading them. Once you know the declaring file and line, read it with read_file or use find_references to see where it is used. Requires the repository index to be ready.`, findSymbolInputSchema, async (input) => {
    const summary = summarizeInput(input);
    const gate = gateRepository(services, input.repo_id, summary);
    if (!gate.ok) return gate;
    const repo = gate.value;

    return withIndexGate(services, repo, summary, async (db) => {
      const lim = limits();
      const maxResults = Math.min(
        Math.max(
          1,
          Math.floor(input.max_results === MAX_SEARCH_RESULTS ? lim.maxSearchResults : input.max_results),
        ),
        Math.min(lim.hardMaxSearchResults, HARD_MAX_SEARCH_RESULTS),
      );
      const found = findSymbol(db, input.query, input.kind, maxResults + 1);
      const truncated = found.length > maxResults;
      const results = found.slice(0, maxResults).map((r) => ({
        name: r.name,
        kind: r.kind,
        path: r.path,
        start_line: r.line,
        ...(r.signature !== undefined ? { signature: r.signature } : {}),
      }));
      return {
        result: okJson({ query: input.query, results, total: results.length, truncated }),
        audit: { repository: repo.id, inputSummary: summary, filesAccessed: results.length },
      };
    });
  });

  register("find_references", `Finds where a symbol is referenced across the repository — use this to understand a symbol's usages before changing behaviour or writing a plan. Index-backed hits are exact; textual-fallback hits are labelled approximate: true. Optionally scope to a path. Up to 200 results (default 50). Requires the repository index to be ready.`, findReferencesInputSchema, async (input) => {
    const summary = summarizeInput(input);
    const gate = gateRepository(services, input.repo_id, summary);
    if (!gate.ok) return gate;
    const repo = gate.value;

    let scopeRel: string | undefined;
    if (input.path !== undefined) {
      const denied = sensitiveDenial(repo, input.path, summary);
      if (denied !== null) return denied;
      const s = sandbox(repo, input.path, summary);
      if (!s.ok) return s;
      scopeRel = toRel(repo, s.value);
    }

    return withIndexGate(services, repo, summary, async (db) => {
      const result = findReferences({
        db,
        symbolQuery: input.symbol,
        path: scopeRel,
        maxResults: input.max_results,
      });
      return {
        result: okJson({
          symbol: input.symbol,
          results: result.results,
          total: result.total,
          truncated: result.truncated,
        }),
        audit: { repository: repo.id, inputSummary: summary, filesAccessed: result.results.length },
      };
    });
  });

  register("trace_dependencies", `Traces cross-file flow: what a file imports/depends on (direction=dependencies) or what depends on it (direction=dependents), bounded to depth 5 and 200 nodes with a truncated flag when a cap is hit. Use after search_code/read_file when you need to reason about how modules connect. Requires the repository index to be ready.`, traceDependenciesInputSchema, async (input) => {
    const summary = summarizeInput(input);
    const gate = gateRepository(services, input.repo_id, summary);
    if (!gate.ok) return gate;
    const repo = gate.value;

    const denied = sensitiveDenial(repo, input.path, summary);
    if (denied !== null) return denied;

    const s = sandbox(repo, input.path, summary);
    if (!s.ok) return s;
    const rel = toRel(repo, s.value);

    return withIndexGate(services, repo, summary, async (db) => {
      let trace;
      try {
        const lim = limits();
        trace = traceDependencies({
          db,
          filePath: rel,
          direction: input.direction,
          // §50 depth budget: the schema pre-fills the shared default (5); the
          // configured budget acts as a ceiling so lowering it takes effect.
          maxDepth: Math.min(input.depth, lim.maxDependencyDepth),
          maxNodes: lim.maxDependencyNodes,
        });
      } catch (err) {
        if (err instanceof DependencyFileNotFoundError) {
          return {
            result: fileNotFound(input.path),
            audit: { repository: repo.id, inputSummary: summary, result: "error" },
          };
        }
        throw err;
      }

      // Assign each node its BFS distance from the start file (edge depth).
      const depths = new Map<string, number>([[rel, 0]]);
      const adjacency = new Map<string, string[]>();
      for (const edge of trace.edges) {
        const list = adjacency.get(edge.from);
        if (list === undefined) adjacency.set(edge.from, [edge.to]);
        else list.push(edge.to);
      }
      const queue = [rel];
      while (queue.length > 0) {
        const current = queue.shift() as string;
        const currentDepth = depths.get(current) ?? 0;
        for (const next of adjacency.get(current) ?? []) {
          if (depths.has(next)) continue;
          depths.set(next, currentDepth + 1);
          queue.push(next);
        }
      }

      return {
        result: okJson({
          path: rel,
          direction: input.direction,
          nodes: trace.nodes.map((node) => ({ path: node.path, depth: depths.get(node.path) ?? 0 })),
          edges: trace.edges,
          truncated: trace.truncated,
        }),
        audit: { repository: repo.id, inputSummary: summary, filesAccessed: trace.nodes.length },
      };
    });
  });

  register("get_git_status", `Shows the working-tree state of a repository: current branch, staged, unstaged and untracked changes, and ahead/behind vs its upstream. Use before planning changes. Read-only — it never modifies the repository. Returns GIT_UNAVAILABLE when git is missing or the directory is not a git repository.`, getGitStatusInputSchema, async (input) => {
    const summary = summarizeInput(input);
    const gate = gateRepository(services, input.repo_id, summary);
    if (!gate.ok) return gate;
    const repo = gate.value;

    let status;
    try {
      status = await git.getStatus(repo.canonicalRootPath);
    } catch (err) {
      return {
        result: daemonErrorToMcpResult(err),
        audit: { repository: repo.id, inputSummary: summary, result: "error" },
      };
    }
    // §8: never surface secret files. get_git_status has no path scope to deny,
    // but its changed-file lists must still not name sensitive paths.
    const isSensitive = (path: string): boolean => isSensitivePath(repo.canonicalRootPath, path);
    const staged = status.staged.filter((f) => !isSensitive(f.path));
    const unstaged = status.unstaged.filter((f) => !isSensitive(f.path));
    const untracked = status.untracked.filter((path) => !isSensitive(path));
    return {
      result: okJson({
        branch: status.branch,
        has_remote: status.hasRemote,
        staged,
        unstaged,
        untracked,
        ahead_behind: status.aheadBehind,
      }),
      audit: {
        repository: repo.id,
        inputSummary: summary,
        filesAccessed: staged.length + unstaged.length + untracked.length,
      },
    };
  });

  register("get_git_diff", `Shows the exact changes of a repository: the working-tree diff by default, or base..head, optionally scoped to one path. Returns changed files, stats and the unified diff text (truncated at 256 KiB — request a single path for a large diff). Read-only. Use after get_git_status to inspect what changed.`, getGitDiffInputSchema, async (input) => {
    const summary = summarizeInput(input);
    const gate = gateRepository(services, input.repo_id, summary);
    if (!gate.ok) return gate;
    const repo = gate.value;

    let pathRel: string | undefined;
    if (input.path !== undefined) {
      const denied = sensitiveDenial(repo, input.path, summary);
      if (denied !== null) return denied;
      const s = sandbox(repo, input.path, summary);
      if (!s.ok) return s;
      pathRel = toRel(repo, s.value);
    }

    let diff;
    try {
      diff = await git.getDiff(repo.canonicalRootPath, { base: input.base, head: input.head, path: pathRel });
      // §8 belt-and-braces: a diff scoped to a sensitive path is denied above,
      // but an UNscoped diff could still carry sensitive-file hunks. Filter the
      // change set — drop sensitive paths from changed_files/stats and re-render
      // the diff text restricted to the remaining safe paths (git only emits
      // hunks for the paths it is told to diff, so no secret content can
      // survive). A change set that is entirely sensitive yields an empty diff.
      if (pathRel === undefined) {
        const sensitivePaths = diff.changedFiles
          .filter((f) => isSensitivePath(repo.canonicalRootPath, f.path))
          .map((f) => f.path);
        if (sensitivePaths.length > 0) {
          const safePaths = diff.changedFiles
            .filter((f) => !isSensitivePath(repo.canonicalRootPath, f.path))
            .map((f) => f.path);
          diff =
            safePaths.length === 0
              ? {
                  changedFiles: [],
                  stats: { filesChanged: 0, insertions: 0, deletions: 0 },
                  diff: "",
                  truncated: false,
                }
              : await git.getDiff(repo.canonicalRootPath, {
                  base: input.base,
                  head: input.head,
                  paths: safePaths,
                });
        }
      }
    } catch (err) {
      return {
        result: daemonErrorToMcpResult(err),
        audit: { repository: repo.id, inputSummary: summary, result: "error" },
      };
    }
    return {
      result: okJson({
        changed_files: diff.changedFiles.map((f) => ({
          path: f.path,
          added_lines: f.addedLines,
          removed_lines: f.removedLines,
        })),
        stats: {
          files_changed: diff.stats.filesChanged,
          insertions: diff.stats.insertions,
          deletions: diff.stats.deletions,
        },
        diff: diff.diff,
        truncated: diff.truncated,
      }),
      audit: { repository: repo.id, inputSummary: summary, filesAccessed: diff.changedFiles.length },
    };
  });

  register("get_git_log", `Shows the commit history: recent commits with hash, author, date and subject, capped at 100 commits, optionally limited to commits touching a path. Use to understand recent activity before planning. Read-only.`, getGitLogInputSchema, async (input) => {
    const summary = summarizeInput(input);
    const gate = gateRepository(services, input.repo_id, summary);
    if (!gate.ok) return gate;
    const repo = gate.value;

    let pathRel: string | undefined;
    if (input.path !== undefined) {
      const denied = sensitiveDenial(repo, input.path, summary);
      if (denied !== null) return denied;
      const s = sandbox(repo, input.path, summary);
      if (!s.ok) return s;
      pathRel = toRel(repo, s.value);
    }

    let log;
    try {
      log = await git.getLog(repo.canonicalRootPath, { maxCount: input.max_count, path: pathRel });
    } catch (err) {
      return {
        result: daemonErrorToMcpResult(err),
        audit: { repository: repo.id, inputSummary: summary, result: "error" },
      };
    }
    return {
      result: okJson({
        commits: log.commits.map((c) => ({
          hash: c.hash,
          short_hash: c.shortHash,
          author: c.author,
          date: c.date,
          subject: c.subject,
        })),
        truncated: log.truncated,
      }),
      audit: { repository: repo.id, inputSummary: summary, filesAccessed: log.commits.length },
    };
  });

  register("get_index_status", `Reports whether a repository's index (symbols, dependencies, references, full-text) is ready, how many files/symbols/dependencies are indexed, when it was last indexed, pending updates and any indexing errors. Call this when an index-backed tool (get_file_symbols, find_symbol, find_references, trace_dependencies) reports INDEX_NOT_READY, to understand the current state.`, getIndexStatusInputSchema, async (input) => {
    const summary = summarizeInput(input);
    const gate = gateRepository(services, input.repo_id, summary);
    if (!gate.ok) return gate;
    const repo = gate.value;

    const status = indexService.getIndexStatus(repo.id);
    return {
      result: okJson({
        repo_id: repo.id,
        index_status: status.indexStatus,
        indexed_files: status.indexedFiles,
        symbols: status.symbols,
        dependencies: status.dependencies,
        chunks: status.chunks,
        last_indexed_at: status.lastIndexedAt,
        pending_updates: status.pendingUpdates,
        last_error: status.lastError,
        supported_languages: status.supportedLanguages,
      }),
      audit: { repository: repo.id, inputSummary: summary },
    };
  });

  return TOOL_NAMES.length;
}
