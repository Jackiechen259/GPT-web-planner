/**
 * HTTP server bootstrap for the RepoBridge daemon.
 *
 * The daemon binds exclusively to the configured loopback host (plan §3
 * forbids 0.0.0.0 / LAN interfaces by default — only local processes can reach
 * it). `GET /health` reports process liveness; `POST /mcp` is a placeholder
 * until the real MCP server lands in a later task (plan §18–§30).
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

function handleRequest(req: Request): Response {
  const { pathname } = new URL(req.url);

  if (req.method === "GET" && pathname === "/health") {
    return Response.json({
      status: "ok",
      version: VERSION,
      pid: process.pid,
      uptimeMs: Math.round(process.uptime() * 1000),
    });
  }

  if (req.method === "POST" && pathname === MCP_ENDPOINT_PATH) {
    return Response.json(
      { error: "not_implemented", message: "MCP endpoint arrives in a later task." },
      { status: 501 },
    );
  }

  return Response.json({ error: "not_found", message: "Not found." }, { status: 404 });
}

/**
 * Starts the HTTP server on the configured host/port. Throws {@link PortInUseError}
 * when the port is already occupied. The entrypoint turns that into a clear log
 * line and a non-zero exit.
 *
 * TODO(plan §18): "If occupied, offer another free local port" — auto port
 * fallback is a later task; for now an occupied port is a fatal startup error.
 */
export function startServer(config: DaemonConfig, logger: Logger): ServerHandle {
  const server = bindServer(config);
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

/** Binds the loopback listener, mapping EADDRINUSE to {@link PortInUseError}. */
function bindServer(config: DaemonConfig): Server<undefined> {
  try {
    return Bun.serve({
      hostname: config.host,
      port: config.port,
      fetch: handleRequest,
    });
  } catch (err) {
    if (isEaddrInUse(err)) {
      throw new PortInUseError(config.host, config.port);
    }
    throw err;
  }
}
