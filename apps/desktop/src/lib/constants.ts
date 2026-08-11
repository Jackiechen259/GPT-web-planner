/**
 * Loopback host and default port of the RepoBridge daemon.
 *
 * Mirrors the values in `@repobridge/shared` (`DEFAULT_MCP_PORT` / `MCP_HOST`).
 * The frontend passes the port to the `start_daemon` Tauri command; the daemon
 * binds to loopback only, so it is unreachable from the network.
 */
export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 39871;
