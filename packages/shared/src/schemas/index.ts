/**
 * Zod schemas for RepoBridge's MCP tool inputs and error responses.
 *
 * Field names are snake_case: MCP tool inputs arrive as snake_case JSON and
 * these schemas are the contract the daemon's MCP tools consume (§19–§28).
 * Defaults and hard limits come from the plan (§19–§28 tool specs and §50
 * response limits). Shapes marked as placeholders are refined in later phases.
 */
import { z } from "zod";
import {
  HARD_MAX_DIRECTORY_ENTRIES,
  HARD_MAX_SEARCH_RESULTS,
  MAX_DEPENDENCY_DEPTH,
  MAX_DIRECTORY_ENTRIES,
  MAX_SEARCH_RESULTS,
} from "../constants/index.js";

/** Selects a repository; the daemon resolves the id to a local path. */
const repoId = z.string().min(1);

/** list_repositories (§19). */
export const listRepositoriesInputSchema = z.object({}).strict();

/** get_repository_overview (§20). */
export const getRepositoryOverviewInputSchema = z.object({ repo_id: repoId }).strict();

/** list_directory_tree (§21): default depth 2, soft 500 entries, hard 2000. */
export const listDirectoryTreeInputSchema = z
  .object({
    repo_id: repoId,
    path: z.string().min(1).optional(),
    depth: z.number().int().min(1).default(2),
    max_entries: z
      .number()
      .int()
      .min(1)
      .max(HARD_MAX_DIRECTORY_ENTRIES)
      .default(MAX_DIRECTORY_ENTRIES),
  })
  .strict();

/** search_code (§22): default 50 results, hard 200. */
export const searchCodeInputSchema = z
  .object({
    repo_id: repoId,
    query: z.string().min(1),
    path: z.string().min(1).optional(),
    regex: z.boolean().optional(),
    case_sensitive: z.boolean().optional(),
    glob: z.string().min(1).optional(),
    language: z.string().min(1).optional(),
    max_results: z.number().int().min(1).max(HARD_MAX_SEARCH_RESULTS).default(MAX_SEARCH_RESULTS),
  })
  .strict();

/** read_file (§23): line range is optional; size/line limits are enforced by the daemon. */
export const readFileInputSchema = z
  .object({
    repo_id: repoId,
    path: z.string().min(1),
    start_line: z.number().int().min(1).optional(),
    end_line: z.number().int().min(1).optional(),
  })
  .strict();

/** get_file_symbols (§24). */
export const getFileSymbolsInputSchema = z
  .object({ repo_id: repoId, path: z.string().min(1) })
  .strict();

/** find_symbol (§25): default 50 results, hard 200. */
export const findSymbolInputSchema = z
  .object({
    repo_id: repoId,
    query: z.string().min(1),
    kind: z.string().min(1).optional(),
    max_results: z.number().int().min(1).max(HARD_MAX_SEARCH_RESULTS).default(MAX_SEARCH_RESULTS),
  })
  .strict();

/** find_references (§26): default 50 results, hard 200. */
export const findReferencesInputSchema = z
  .object({
    repo_id: repoId,
    symbol: z.string().min(1),
    path: z.string().min(1).optional(),
    max_results: z.number().int().min(1).max(HARD_MAX_SEARCH_RESULTS).default(MAX_SEARCH_RESULTS),
  })
  .strict();

/** trace_dependencies (§27): direction default "dependencies", hard depth 5. */
export const traceDependenciesInputSchema = z
  .object({
    repo_id: repoId,
    path: z.string().min(1),
    direction: z.enum(["dependencies", "dependents"]).default("dependencies"),
    depth: z.number().int().min(1).max(MAX_DEPENDENCY_DEPTH).default(MAX_DEPENDENCY_DEPTH),
  })
  .strict();

/** get_git_status (§28a). */
export const getGitStatusInputSchema = z.object({ repo_id: repoId }).strict();

/** get_git_diff (§28b). */
export const getGitDiffInputSchema = z
  .object({
    repo_id: repoId,
    base: z.string().min(1).optional(),
    head: z.string().min(1).optional(),
    path: z.string().min(1).optional(),
  })
  .strict();

/** get_git_log (§28c): hard max 100; the daemon applies its own default count. */
export const getGitLogInputSchema = z
  .object({
    repo_id: repoId,
    max_count: z.number().int().min(1).max(100).optional(),
    path: z.string().min(1).optional(),
  })
  .strict();

/** get_index_status (§28d). */
export const getIndexStatusInputSchema = z.object({ repo_id: repoId }).strict();

/** Sensitive-file denial response (§8). */
export const sensitiveFileDeniedSchema = z
  .object({
    error: z.literal("sensitive_file_denied"),
    path: z.string(),
    message: z.string(),
  })
  .strict();
