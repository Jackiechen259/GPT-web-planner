/**
 * HTTP boundary adapter between Bun.serve and the web-standard MCP transport.
 *
 * Bun's `Request`/`Response` already implement the web-standard fetch API, and
 * the MCP SDK's `WebStandardStreamableHTTPServerTransport` consumes a standard
 * `Request` and returns a standard `Response`. These helpers keep that boundary
 * explicit: the server layer hands the SDK a pristine, normalized `Request`
 * (never mutating the socket-tied original) and returns a plain `Response`
 * (body stream passed through — it is read once by the SSE client).
 */
import { MCP_ENDPOINT_PATH } from "@repobridge/shared";

/** HTTP methods the MCP endpoint accepts (GET = SSE stream, POST = JSON-RPC, DELETE = session teardown). */
export const MCP_METHODS: ReadonlySet<string> = new Set(["GET", "POST", "DELETE"]);

/**
 * Normalizes the request Bun.serve delivers into a fresh web-standard `Request`
 * carrying the same method, URL, headers and (lazily) body. `new Request(req)`
 * performs a standard copy; the body stream is shared and consumed exactly once
 * by the MCP transport.
 */
export function bunRequestToWeb(request: Request): Request {
  return new Request(request);
}

/**
 * Re-wraps the MCP transport's `Response` into a plain `Response` with the same
 * status, status text and headers. The body stream is passed through untouched
 * (a single-consumer SSE or JSON stream) — nothing is buffered.
 */
export function toBunResponse(response: Response): Response {
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** True when `pathname` is the MCP endpoint path (shared constant). */
export function isMcpPath(pathname: string): boolean {
  return pathname === MCP_ENDPOINT_PATH;
}
