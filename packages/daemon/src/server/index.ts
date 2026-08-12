/**
 * HTTP server bootstrap for the RepoBridge daemon.
 *
 * The daemon binds exclusively to the configured loopback host (plan §3
 * forbids 0.0.0.0 / LAN interfaces by default — only local processes can reach
 * it). `GET /health` reports process liveness; `GET/POST/DELETE /mcp` are
 * delegated to the MCP framework when an {@link mcpHandler} is supplied
 * (plan §18–§30), falling back to a 501 placeholder otherwise.
 */
import type { Server } from "bun";
import { MCP_ENDPOINT_PATH } from "@repobridge/shared";
import type { DaemonConfig } from "../config/index.js";
import type { Logger } from "../logging/index.js";
import { VERSION } from "../version.js";

/** Handle to a running HTTP server. */
export interface ServerHandle {
  /** Closes the listener and terminates active connections. */
  stop(): Promise<void>;
  /** The port actually bound (differs from config.port when it was 0/ephemeral). */
  port: number;
  /** Base URL of the running server, e.g. "http://127.0.0.1:39871". */
  url: string;
}

/**
 * A request handler for a routed path. Returns a web-standard Response, which
 * Bun.serve relays to the client verbatim (including SSE streaming bodies).
 */
export type HttpRequestHandler = (request: Request) => Promise<Response> | Response;

export interface StartServerOptions {
  /**
   * When supplied, `GET/POST/DELETE /mcp` requests are delegated to it. Without
   * it, `POST /mcp` answers 501 and other /mcp methods answer 404.
   */
  mcpHandler?: HttpRequestHandler;
  /**
   * When supplied, requests under `/api/*` are delegated to it (the management
   * control plane, Task 19). The handler is responsible for authenticating
   * every `/api/*` request; `/health` and `/mcp` are never routed here.
   */
  managementHandler?: HttpRequestHandler;
}

/** HTTP methods routed to the MCP handler when one is configured. */
const MCP_METHODS: ReadonlySet<string> = new Set(["GET", "POST", "DELETE"]);

/** Prefix of the authenticated management API (control plane). */
const API_PREFIX = "/api/";

/** Thrown when the configured port is already bound by another process. */
export class PortInUseError extends Error {
  readonly code = "EADDRINUSE";
  constructor(
    readonly host: string,
    readonly port: number,
  ) {
    super(`port ${port} on ${host} is already in use`);
    this.name = "PortInUseError";
  }
}

function isEaddrInUse(err: unknown): err is { code: string } {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code: unknown }).code === "EADDRINUSE"
  );
}

function handleRequest(
  req: Request,
  mcpHandler?: HttpRequestHandler,
  managementHandler?: HttpRequestHandler,
): Response | Promise<Response> {
  const { pathname } = new URL(req.url);

  if (req.method === "GET" && pathname === "/health") {
    return Response.json({
      status: "ok",
      version: VERSION,
      pid: process.pid,
      uptimeMs: Math.round(process.uptime() * 1000),
    });
  }

  if (pathname.startsWith(API_PREFIX)) {
    if (managementHandler !== undefined) {
      return managementHandler(req);
    }
    // No management handler wired — the control plane is not available.
    return Response.json(
      { error: "not_implemented", message: "Management API is not configured." },
      { status: 501 },
    );
  }

  if (pathname === MCP_ENDPOINT_PATH) {
    if (mcpHandler !== undefined && MCP_METHODS.has(req.method)) {
      return mcpHandler(req);
    }
    if (req.method === "POST") {
      return Response.json(
        { error: "not_implemented", message: "MCP endpoint arrives in a later task." },
        { status: 501 },
      );
    }
  }

  return Response.json({ error: "not_found", message: "Not found." }, { status: 404 });
}

/**
 * Starts the HTTP server on the configured host/port. Throws {@link PortInUseError}
 * when the port is already occupied. The entrypoint turns that into a clear log
 * line and a non-zero exit; `startMcpServer` drives the port-fallback loop.
 */
export function startServer(
  config: DaemonConfig,
  logger: Logger,
  options: StartServerOptions = {},
): ServerHandle {
  const server = bindServer(config, options.mcpHandler, options.managementHandler);
  logger.info("http server listening", {
    host: config.host,
    port: server.port,
    url: server.url.href,
  });

  return {
    port: server.port ?? config.port,
    url: server.url.href,
    async stop(): Promise<void> {
      await server.stop(true);
    },
  };
}

/**
 * Binds the loopback listener, mapping EADDRINUSE to {@link PortInUseError}.
 * SSE streams are long-lived, so `idleTimeout` is disabled — otherwise Bun
 * would tear down the MCP event stream after 10s.
 */
function bindServer(
  config: DaemonConfig,
  mcpHandler?: HttpRequestHandler,
  managementHandler?: HttpRequestHandler,
): Server<undefined> {
  try {
    return Bun.serve({
      hostname: config.host,
      port: config.port,
      idleTimeout: 0,
      fetch: (request) => handleRequest(request, mcpHandler, managementHandler),
    });
  } catch (err) {
    if (isEaddrInUse(err)) {
      throw new PortInUseError(config.host, config.port);
    }
    throw err;
  }
}
