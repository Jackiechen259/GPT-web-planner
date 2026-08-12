/**
 * MCP error-result mapping (plan §58) and truncation metadata (plan §50).
 *
 * RepoBridge surfaces failures to ChatGPT as structured, machine-readable tool
 * errors rather than raw exceptions: the daemon's errors carry a
 * {@link DaemonErrorCode} and the MCP layer converts them into a text result of
 * the form `{"error": "<CODE>", "message": "<human msg>"}` so the client can
 * explain exactly why a call failed (plan §58).
 */
import type { DaemonErrorCode, TruncationMetadata } from "@repobridge/shared";

/** A text content block for an MCP tool result. */
export interface McpTextContent {
  type: "text";
  text: string;
}

/**
 * The MCP tool-result shape the framework's tool handlers return. Structurally
 * compatible with the SDK's `CallToolResult` (content blocks + optional
 * `isError`), which is how registered handlers are relayed to the client.
 */
export interface McpToolResult {
  content: McpTextContent[];
  isError?: boolean;
}

/** Every daemon error code the MCP layer knows how to surface (§58). */
const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<DaemonErrorCode>([
  "REPOSITORY_NOT_FOUND",
  "REPOSITORY_DISABLED",
  "PATH_OUTSIDE_REPOSITORY",
  "SENSITIVE_FILE_DENIED",
  "FILE_NOT_FOUND",
  "FILE_TOO_LARGE",
  "BINARY_FILE",
  "INDEX_NOT_READY",
  "SEARCH_LIMIT_EXCEEDED",
  "GIT_UNAVAILABLE",
  "GIT_COMMAND_FAILED",
  "PARSER_FAILED",
  "TUNNEL_UNAVAILABLE",
  "DAEMON_INTERNAL_ERROR",
]);

/** Extracts a daemon error code from a thrown value, if it carries a known one. */
function errorCodeOf(err: unknown): DaemonErrorCode | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && KNOWN_ERROR_CODES.has(code) ? (code as DaemonErrorCode) : undefined;
}

/** Human-readable message from a thrown value. */
function messageOf(err: unknown): string {
  return err instanceof Error && err.message !== "" ? err.message : String(err);
}

/**
 * Converts a daemon error into an MCP error result. Known §58 codes are passed
 * through; anything unexpected collapses to DAEMON_INTERNAL_ERROR so a client
 * never sees an unstructured raw error.
 */
export function daemonErrorToMcpResult(err: unknown): McpToolResult {
  const code = errorCodeOf(err) ?? "DAEMON_INTERNAL_ERROR";
  const message = messageOf(err);
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: code, message }) }],
  };
}

/**
 * Builds the §50 truncation metadata a tool embeds in its structured result
 * when it had to cut a response short. Accepts the camelCase shared metadata
 * and emits the snake_case wire shape the client is documented to receive.
 */
export function truncationResult(
  partial: Pick<TruncationMetadata, "returnedLines" | "nextStartLine">,
): { truncated: true; returned_lines: number; next_start_line: number } {
  return {
    truncated: true,
    returned_lines: partial.returnedLines,
    next_start_line: partial.nextStartLine,
  };
}
