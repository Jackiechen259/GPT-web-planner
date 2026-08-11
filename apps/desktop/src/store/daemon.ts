import { create } from "zustand";
import type { DaemonStatus } from "../lib/tauri";
import { daemonStatus, startDaemon as invokeStart, stopDaemon as invokeStop } from "../lib/tauri";

const initialStatus: DaemonStatus = {
  state: "stopped",
  pid: null,
  port: null,
  health_at: null,
  error: null,
};

interface DaemonStore {
  status: DaemonStatus;
  busy: boolean;
  logLine: string | null;
  refresh: () => Promise<void>;
  start: (port: number) => Promise<void>;
  stop: () => Promise<void>;
}

export const useDaemonStore = create<DaemonStore>()((set, get) => ({
  status: initialStatus,
  busy: false,
  logLine: null,

  refresh: async () => {
    const status = await daemonStatus();
    set({ status });
  },

  start: async (port) => {
    // Idempotent: never restart an already-running daemon.
    if (get().status.state === "running") return;
    set({ busy: true, logLine: null });
    try {
      const status = await invokeStart(port);
      if (status.error) {
        set({ status, logLine: `Daemon error: ${status.error}` });
      } else if (status.state === "running") {
        set({ status, logLine: `Daemon healthy on 127.0.0.1:${status.port ?? port}` });
      } else {
        set({ status, logLine: `Daemon starting on port ${port}…` });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ logLine: `start_daemon failed: ${message}` });
      set((s) => ({ status: { ...s.status, state: "failed", error: message } }));
    } finally {
      set({ busy: false });
    }
  },

  stop: async () => {
    set({ busy: true });
    try {
      await invokeStop();
      set({ status: { ...initialStatus }, logLine: "Daemon stopped." });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ logLine: `stop_daemon failed: ${message}` });
    } finally {
      set({ busy: false });
    }
  },
}));

/** Resets the store to its initial state (used between tests). */
export function resetDaemonStore(): void {
  useDaemonStore.setState({ status: initialStatus, busy: false, logLine: null });
}
