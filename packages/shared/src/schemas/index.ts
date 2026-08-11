/**
 * Zod schemas for RepoBridge's MCP tool inputs and error responses.
 *
 * Defaults and hard limits come from the plan (§19–§28 tool specs and §50
 * response limits). Shapes marked as placeholders are refined in later phases.
 */
import { z } from "zod";
import {
  HARD_MAX_DIRECTORY_ENTRIES,
  HARD_MAX_READ_LINES,
  HARD_MAX_SEARCH_RESULTS,
  MAX_DIRECTORY_ENTRIES,
  MAX_READ_LINES,
  MAX_SEARCH_RESULTS,
} from "../constants/index.js";

/** Selects a repository; the daemon resolves the id to a local path. */
const repositoryId = z.string().min(1);

/** list_repositories (§19). */
export const listRepositoriesInputSchema = z.object({}).strict();

/** get_repository_overview (§20). */
export const getRepositoryOverviewInputSchema = z.object({ repositoryId }).strict();

/** list_directory_tree (§21): default depth 2, soft 500 entries, hard 2000. */
export const listDirectoryTreeInputSchema = z
  .object({
    repositoryId,
    path: z.string().min(1).default("/"),
    depth: z.number().int().min(1).max(5).default(2), // depth hard max: placeholder, confirm against plan
    maxEntries: z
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
    repositoryId,
    query: z.string().min(1),
    maxResults: z.number().int().min(1).max(HARD_MAX_SEARCH_RESULTS).default(MAX_SEARCH_RESULTS),
  })
  .strict();

/** read_file (§23): default 400 lines, hard 1000. */
export const readFileInputSchema = z
  .object({
    repositoryId,
    path: z.string().min(1),
    startLine: z.number().int().min(1).optional(),
    maxLines: z.number().int().min(1).max(HARD_MAX_READ_LINES).default(MAX_READ_LINES),
  })
  .strict();

/** get_file_symbols (§24). */
export const getFileSymbolsInputSchema = z
  .object({ repositoryId, path: z.string().min(1) })
  .strict();

/** find_symbol (§25). */
export const findSymbolInputSchema = z.object({ repositoryId, query: z.string().min(1) }).strict();

/** find_references (§26). */
export const findReferencesInputSchema = z
  .object({ repositoryId, query: z.string().min(1) })
  .strict();

/**
 * trace_dependencies (§27): direction is a placeholder enum ("outbound" =
 * what the file depends on, "inbound" = what depends on it); hard depth 5.
 */
export const traceDependenciesInputSchema = z
  .object({
    repositoryId,
    path: z.string().min(1),
    direction: z.enum(["inbound", "outbound"]).default("outbound"),
    maxDepth: z.number().int().min(1).max(5).default(5),
  })
  .strict();

/** get_git_status (§28a). */
export const getGitStatusInputSchema = z.object({ repositoryId }).strict();

/** get_git_diff (§28b). */
export const getGitDiffInputSchema = z
  .object({
    repositoryId,
    base: z.string().min(1).optional(),
    head: z.string().min(1).optional(),
  })
  .strict();

/** get_git_log (§28c): default count 50, hard 100. */
export const getGitLogInputSchema = z
  .object({
    repositoryId,
    path: z.string().min(1).optional(),
    maxCount: z.number().int().min(1).max(100).default(50), // hard max 100, per §28
  })
  .strict();

/** get_index_status (§28d). */
export const getIndexStatusInputSchema = z.object({ repositoryId }).strict();

/** Sensitive-file denial response (§8). */
export const sensitiveFileDeniedSchema = z
  .object({
    error: z.literal("sensitive_file_denied"),
    path: z.string(),
    message: z.string(),
  })
  .strict();
