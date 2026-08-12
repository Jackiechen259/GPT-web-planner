import { create } from "zustand";
import type {
  CredentialState,
  DiscoveryResult,
  DoctorReport,
  InitReport,
  TunnelConfig,
  TunnelStatus,
} from "./tunnel-service";
import {
  clearTunnelConfig,
  clearTunnelCredential,
  discoverTunnelClient,
  getTunnelConfig,
  getTunnelCredentialState,
  getTunnelStatus,
  openSetupInstructions,
  restartTunnel,
  runTunnelDoctor,
  runTunnelInit,
  saveTunnelConfig,
  setTunnelApiKey,
  startTunnel,
  stopTunnel,
} from "./tunnel-service";

/** Poll interval while the tunnel is running/connected (plan §42). */
export const TUNNEL_POLL_MS = 5_000;

const initialStatus: TunnelStatus = {
  configured: false,
  client_found: false,
  running: false,
  connected: false,
  error: null,
  log_tail: [],
};

const initialDiscovery: DiscoveryResult = {
  found: false,
  path: null,
  source: null,
  error: null,
};

const initialCredential: CredentialState = {
  present: false,
  remembered: false,
};

interface TunnelStore {
  status: TunnelStatus;
  busy: boolean;
  init: InitReport | null;
  discovery: DiscoveryResult;
  config: TunnelConfig | null;
  credential: CredentialState;
  doctor: DoctorReport | null;
  /** Transient last action log line for the UI. */
  logLine: string | null;
  /** Never set from the API key; only ever set to a sanitized log string. */
  refresh: () => Promise<void>;
  poll: () => Promise<void>;
  startPolling: () => () => void;
  discover: () => Promise<DiscoveryResult>;
  saveConfig: (config: TunnelConfig) => Promise<void>;
  clearConfig: () => Promise<void>;
  setApiKey: (key: string, remember: boolean) => Promise<void>;
  clearCredential: () => Promise<void>;
  runDoctor: () => Promise<DoctorReport | null>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  restart: () => Promise<void>;
  openSetupInstructions: () => Promise<void>;
}

let pollTimer: ReturnType<typeof setInterval> | null = null;

/** Arms the background status poller (no-op while already polling). */
function startPolling(): () => void {
  if (pollTimer !== null) return () => {};
  pollTimer = setInterval(() => {
    void useTunnelStore.getState().poll();
  }, TUNNEL_POLL_MS);
  return () => {
    stopPolling();
  };
}

/** Stops the background status poller. */
function stopPolling(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

export const useTunnelStore = create<TunnelStore>()((set, get) => ({
  status: initialStatus,
  busy: false,
  init: null,
  discovery: initialDiscovery,
  config: null,
  credential: initialCredential,
  doctor: null,
  logLine: null,

  refresh: async () => {
    const status = await getTunnelStatus();
    set({ status });
  },

  poll: async () => {
    await get().refresh();
    // Keep polling while the tunnel is running/connected or still starting.
    if (get().status.running) {
      startPolling();
    } else {
      stopPolling();
    }
  },

  startPolling: () => startPolling(),

  discover: async () => {
    const discovery = await discoverTunnelClient();
    set({ discovery });
    return discovery;
  },

  saveConfig: async (config) => {
    set({ busy: true });
    try {
      const saved = await saveTunnelConfig(config);
      set({ config: saved, logLine: "Tunnel configuration saved." });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ logLine: `save_tunnel_config failed: ${message}` });
      throw err;
    } finally {
      set({ busy: false });
    }
  },

  clearConfig: async () => {
    set({ busy: true });
    try {
      const config = await clearTunnelConfig();
      set({ config, logLine: "Tunnel configuration cleared." });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ logLine: `clear_tunnel_config failed: ${message}` });
      throw err;
    } finally {
      set({ busy: false });
    }
  },

  setApiKey: async (key, remember) => {
    set({ busy: true });
    try {
      await setTunnelApiKey(key, remember);
      const credential = await getTunnelCredentialState();
      set({ credential, logLine: "Tunnel API key stored." });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ logLine: `set_tunnel_api_key failed: ${message}` });
      throw err;
    } finally {
      set({ busy: false });
    }
  },

  clearCredential: async () => {
    set({ busy: true });
    try {
      await clearTunnelCredential();
      set({ credential: initialCredential, logLine: "Tunnel API key cleared." });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ logLine: `clear_tunnel_credential failed: ${message}` });
      throw err;
    } finally {
      set({ busy: false });
    }
  },

  runDoctor: async () => {
    set({ busy: true });
    try {
      const doctor = await runTunnelDoctor();
      set({ doctor, logLine: doctor.ok ? "Doctor check passed." : `Doctor check failed: ${doctor.error ?? "unknown"}` });
      return doctor;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ logLine: `run_doctor failed: ${message}` });
      return null;
    } finally {
      set({ busy: false });
    }
  },

  start: async () => {
    set({ busy: true });
    try {
      const status = await startTunnel();
      set({ status });
      if (status.running) startPolling();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ logLine: `tunnel_start failed: ${message}` });
    } finally {
      set({ busy: false });
    }
  },

  stop: async () => {
    set({ busy: true });
    try {
      const status = await stopTunnel();
      set({ status });
      if (!status.running) stopPolling();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ logLine: `tunnel_stop failed: ${message}` });
    } finally {
      set({ busy: false });
    }
  },

  restart: async () => {
    set({ busy: true });
    try {
      const status = await restartTunnel();
      set({ status });
      if (status.running) startPolling();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ logLine: `tunnel_restart failed: ${message}` });
    } finally {
      set({ busy: false });
    }
  },

  openSetupInstructions: async () => {
    await openSetupInstructions();
  },
}));

/** Stops the background status poller (used on unmount and between tests). */
export function stopTunnelPolling(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/** Resets the store to its initial state (used between tests). */
export function resetTunnelStore(): void {
  stopTunnelPolling();
  useTunnelStore.setState({
    status: initialStatus,
    busy: false,
    init: null,
    discovery: initialDiscovery,
    config: null,
    credential: initialCredential,
    doctor: null,
    logLine: null,
  });
}

/** Loads config + credential + init report without touching the tunnel. */
export async function hydrateTunnel(): Promise<void> {
  const [config, credential, init] = await Promise.all([
    getTunnelConfig(),
    getTunnelCredentialState(),
    runTunnelInit(),
  ]);
  useTunnelStore.setState({ config, credential, init });
}
