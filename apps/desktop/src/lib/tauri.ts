import { invoke } from "@tauri-apps/api/core";

/**
 * Lifecycle states of the RepoBridge daemon, as reported by the Rust host.
 * Mirrors `DaemonState` in `src-tauri/src/state.rs`.
 */
export type DaemonState = "stopped" | "starting" | "running" | "failed";

/** Observable status of the daemon, returned by the `daemon_status` command. */
export interface DaemonStatus {
  state: DaemonState;
  pid: number | null;
  port: number | null;
  /** Unix epoch milliseconds of the last successful health check. */
  health_at: number | null;
  error: string | null;
}

/** Thin typed wrapper around the Tauri `invoke` bridge. */
export function daemonStatus(): Promise<DaemonStatus> {
  return invoke<DaemonStatus>("daemon_status");
}

export function startDaemon(port: number): Promise<DaemonStatus> {
  return invoke<DaemonStatus>("start_daemon", { port });
}

export function stopDaemon(): Promise<void> {
  return invoke<void>("stop_daemon");
}
