/**
 * Shared TypeScript types for RepoBridge.
 *
 * Shapes marked "loose" are placeholders that later phases refine.
 */

/** Indexing status of a repository. */
export type IndexStatus = "not_indexed" | "indexing" | "ready" | "error";

/** A local repository exposed to ChatGPT Web (§6). */
export interface Repository {
  id: string;
  name: string;
  rootPath: string;
  canonicalRootPath: string;
  enabled: boolean;
  mcpEnabled: boolean;
  indexStatus: IndexStatus;
  lastIndexedAt?: string;
  fileCount: number;
  symbolCount: number;
  createdAt: string;
  updatedAt: string;
}

/** One recorded audit/access event (§33). */
export interface AuditEvent {
  timestamp: string;
  tool: string;
  repository: string;
  inputSummary: string;
  /** Number of files accessed by the call. */
  filesAccessed: number;
  linesAccessed: number;
  bytesReturned: number;
  durationMs: number;
  /** Outcome, e.g. "success" | "denied" | "error". */
  result: string;
  deniedReason?: string;
  /**
   * Repo-relative paths of the files the call accessed (plan §33/§34 Activity
   * UI). Optional and additive: tools that only report a count leave it unset
   * and the durable store keeps just the count. Never file contents.
   */
  filesAccessedPaths?: readonly string[];
}

/** Error codes returned by the daemon (§58). */
export type DaemonErrorCode =
  | "REPOSITORY_NOT_FOUND"
  | "REPOSITORY_ROOT_NOT_FOUND"
  | "REPOSITORY_DISABLED"
  | "PATH_OUTSIDE_REPOSITORY"
  | "SENSITIVE_FILE_DENIED"
  | "FILE_NOT_FOUND"
  | "FILE_TOO_LARGE"
  | "BINARY_FILE"
  | "INDEX_NOT_READY"
  | "SEARCH_LIMIT_EXCEEDED"
  | "GIT_UNAVAILABLE"
  | "GIT_COMMAND_FAILED"
  | "PARSER_FAILED"
  | "TUNNEL_UNAVAILABLE"
  | "DAEMON_INTERNAL_ERROR";

/** How a file is classified (§10). */
export type FileClassification =
  "source" | "config" | "documentation" | "manifest" | "test" | "generated" | "binary" | "unknown";

/** Truncation metadata attached to truncated responses (§50). */
export interface TruncationMetadata {
  truncated: boolean;
  returnedLines: number;
  nextStartLine: number;
}

/** A single code search hit (loose shape, refined in a later phase). */
export interface SearchResult {
  filePath: string;
  line: number;
  column: number;
  snippet: string;
}

/** A symbol in a file (loose shape, refined in a later phase). */
export interface SymbolInfo {
  name: string;
  kind: string;
  filePath: string;
  line: number;
  column: number;
}

/** An entry in a directory tree listing (loose shape, refined in a later phase). */
export interface DirectoryEntry {
  name: string;
  path: string;
  type: "file" | "directory";
}
