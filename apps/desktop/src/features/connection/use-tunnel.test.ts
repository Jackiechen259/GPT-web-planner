import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CredentialState,
  DiscoveryResult,
  DoctorReport,
  InitReport,
  TunnelConfig,
  TunnelStatus,
} from "./tunnel-service";
import * as tunnelService from "./tunnel-service";
import {
  hydrateTunnel,
  resetTunnelStore,
  stopTunnelPolling,
  useTunnelStore,
} from "./use-tunnel";

// The store talks to the Rust host only through ./tunnel-service; mock it so
// these tests exercise the store's logic without a Tauri runtime (mirrors the
// App.test.tsx pattern for src/lib/tauri).
vi.mock("./tunnel-service", () => ({
  clearTunnelConfig: vi.fn(),
  clearTunnelCredential: vi.fn(),
  discoverTunnelClient: vi.fn(),
  getTunnelConfig: vi.fn(),
  getTunnelCredentialState: vi.fn(),
  getTunnelStatus: vi.fn(),
  openSetupInstructions: vi.fn(),
  restartTunnel: vi.fn(),
  runTunnelDoctor: vi.fn(),
  runTunnelInit: vi.fn(),
  saveTunnelConfig: vi.fn(),
  setTunnelApiKey: vi.fn(),
  startTunnel: vi.fn(),
  stopTunnel: vi.fn(),
}));

const mocked = vi.mocked(tunnelService);

const runningStatus: TunnelStatus = {
  configured: true,
  client_found: true,
  running: true,
  connected: true,
  error: null,
  log_tail: ["Secure MCP Tunnel connected"],
};

const stoppedStatus: TunnelStatus = {
  configured: true,
  client_found: true,
  running: false,
  connected: false,
  error: null,
  log_tail: [],
};

const config: TunnelConfig = {
  tunnel_id: "t-123",
  profile_name: "default",
  tunnel_client_path: null,
  mcp_endpoint: "http://127.0.0.1:39871/mcp",
};

const credentialPresent: CredentialState = { present: true, remembered: true };
const credentialAbsent: CredentialState = { present: false, remembered: false };

const discovery: DiscoveryResult = {
  found: true,
  path: "C:\\bin\\tunnel-client.exe",
  source: "path",
  error: null,
};

const initReport: InitReport = {
  client_found: true,
  client_path: "C:\\bin\\tunnel-client.exe",
  config_ok: true,
  config_error: null,
  credential_present: true,
  ready: true,
};

const doctorOk: DoctorReport = { ok: true, output: "Doctor check passed.", error: null };

beforeEach(() => {
  vi.clearAllMocks();
  resetTunnelStore();
  localStorage.clear();
  mocked.getTunnelStatus.mockResolvedValue(stoppedStatus);
  mocked.startTunnel.mockResolvedValue(runningStatus);
  mocked.stopTunnel.mockResolvedValue(stoppedStatus);
  mocked.restartTunnel.mockResolvedValue(runningStatus);
  mocked.saveTunnelConfig.mockResolvedValue(config);
  mocked.clearTunnelConfig.mockResolvedValue({ ...config, tunnel_id: "" });
  mocked.setTunnelApiKey.mockResolvedValue(undefined);
  mocked.clearTunnelCredential.mockResolvedValue(undefined);
  mocked.getTunnelConfig.mockResolvedValue(config);
  mocked.getTunnelCredentialState.mockResolvedValue(credentialPresent);
  mocked.discoverTunnelClient.mockResolvedValue(discovery);
  mocked.runTunnelInit.mockResolvedValue(initReport);
  mocked.runTunnelDoctor.mockResolvedValue(doctorOk);
});

describe("useTunnel store", () => {
  it("refreshes and surfaces the tunnel status from tunnel_status", async () => {
    mocked.getTunnelStatus.mockResolvedValue(runningStatus);

    await useTunnelStore.getState().refresh();

    expect(mocked.getTunnelStatus).toHaveBeenCalledTimes(1);
    expect(useTunnelStore.getState().status).toEqual(runningStatus);
    expect(useTunnelStore.getState().status.connected).toBe(true);
    expect(useTunnelStore.getState().status.log_tail).toContain("Secure MCP Tunnel connected");
  });

  it("start() calls tunnel_start and surfaces the running status", async () => {
    await useTunnelStore.getState().start();

    expect(mocked.startTunnel).toHaveBeenCalledTimes(1);
    expect(useTunnelStore.getState().status).toEqual(runningStatus);
    expect(useTunnelStore.getState().status.running).toBe(true);
    // Polling is armed while running; stop it so the test process can exit.
    stopTunnelPolling();
  });

  it("stop() calls tunnel_stop and returns to a stopped status", async () => {
    await useTunnelStore.getState().stop();

    expect(mocked.stopTunnel).toHaveBeenCalledTimes(1);
    expect(useTunnelStore.getState().status).toEqual(stoppedStatus);
    expect(useTunnelStore.getState().status.running).toBe(false);
  });

  it("saveConfig() calls save_tunnel_config with the exact config", async () => {
    await useTunnelStore.getState().saveConfig(config);

    expect(mocked.saveTunnelConfig).toHaveBeenCalledWith(config);
    expect(useTunnelStore.getState().config).toEqual(config);
  });

  it("clearConfig() calls clear_tunnel_config and resets the stored config", async () => {
    useTunnelStore.setState({ config });
    await useTunnelStore.getState().clearConfig();

    expect(mocked.clearTunnelConfig).toHaveBeenCalledTimes(1);
    expect(useTunnelStore.getState().config?.tunnel_id).toBe("");
  });

  it("discover() calls discover_tunnel_client and surfaces the result", async () => {
    const result = await useTunnelStore.getState().discover();

    expect(mocked.discoverTunnelClient).toHaveBeenCalledTimes(1);
    expect(result).toEqual(discovery);
    expect(useTunnelStore.getState().discovery).toEqual(discovery);
  });

  it("runDoctor() calls run_doctor and surfaces the sanitized report", async () => {
    const report = await useTunnelStore.getState().runDoctor();

    expect(mocked.runTunnelDoctor).toHaveBeenCalledTimes(1);
    expect(report).toEqual(doctorOk);
    expect(useTunnelStore.getState().doctor).toEqual(doctorOk);
  });

  it("clearCredential() reflects the absent credential state", async () => {
    useTunnelStore.setState({ credential: credentialPresent });
    await useTunnelStore.getState().clearCredential();

    expect(mocked.clearTunnelCredential).toHaveBeenCalledTimes(1);
    expect(useTunnelStore.getState().credential).toEqual(credentialAbsent);
  });

  it("hydrateTunnel loads config, credential state and init report", async () => {
    await hydrateTunnel();

    expect(mocked.getTunnelConfig).toHaveBeenCalledTimes(1);
    expect(mocked.getTunnelCredentialState).toHaveBeenCalledTimes(1);
    expect(mocked.runTunnelInit).toHaveBeenCalledTimes(1);
    expect(useTunnelStore.getState().config).toEqual(config);
    expect(useTunnelStore.getState().credential).toEqual(credentialPresent);
    expect(useTunnelStore.getState().init).toEqual(initReport);
  });

  it("never stores the API key in state or localStorage", async () => {
    const secret = "sk-super-secret-do-not-leak-123456789";

    await useTunnelStore.getState().setApiKey(secret, true);

    // The key is forwarded to the host command only.
    expect(mocked.setTunnelApiKey).toHaveBeenCalledWith(secret, true);

    // It must not appear anywhere in store state (even transiently).
    const serialized = JSON.stringify(useTunnelStore.getState());
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("sk-super-secret");

    // It must not appear in localStorage / sessionStorage.
    for (let i = 0; i < localStorage.length; i += 1) {
      const keyName = localStorage.key(i);
      if (keyName !== null) {
        expect(localStorage.getItem(keyName)).not.toContain(secret);
      }
    }
    expect(sessionStorage.length).toBe(0);
  });
});
