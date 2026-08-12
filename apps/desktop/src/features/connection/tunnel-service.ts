import { invoke } from "@tauri-apps/api/core";

/**
 * Typed service layer for the Secure MCP Tunnel (plan §39–§42).
 *
 * These are thin wrappers over the Rust host commands — the frontend never
 * speaks to `tunnel-client` directly. The API key is passed to
 * {@link setTunnelApiKey} only from a transient input field and is NEVER
 * stored in frontend state, localStorage, logs or settings JSON; the host
 * keeps it in the OS credential store (remember) or in-memory (session).
 */

/** Tunnel configuration persisted in settings (plan §41). No secrets here. */
export interface TunnelConfig {
  tunnel_id: string;
  profile_name: string;
  /** Explicit path to `tunnel-client`, or null to use PATH/app-managed. */
  tunnel_client_path: string | null;
  /** Loopback-only MCP endpoint the tunnel forwards to. */
  mcp_endpoint: string;
}

export type TunnelDiscoverySource = "custom" | "app-managed" | "path";

export interface DiscoveryResult {
  found: boolean;
  path: string | null;
  source: TunnelDiscoverySource | null;
  error: string | null;
}

/** Presence/remembered state of the API key. Never the key itself (§53). */
export interface CredentialState {
  present: boolean;
  remembered: boolean;
}

/** Host-side prerequisite check (`tunnel_init`). */
export interface InitReport {
  client_found: boolean;
  client_path: string | null;
  config_ok: boolean;
  config_error: string | null;
  credential_present: boolean;
  ready: boolean;
}

/** Output of the client's `doctor` self-check (already sanitized). */
export interface DoctorReport {
  ok: boolean;
  output: string;
  error: string | null;
}

/** Observable tunnel status (`tunnel_status`). */
export interface TunnelStatus {
  configured: boolean;
  client_found: boolean;
  running: boolean;
  connected: boolean;
  error: string | null;
  /** Bounded, sanitized tail of the client's stdout/stderr. */
  log_tail: string[];
}

/** Plan §40 discovery pass. */
export function discoverTunnelClient(): Promise<DiscoveryResult> {
  return invoke<DiscoveryResult>("discover_tunnel_client");
}

export function getTunnelConfig(): Promise<TunnelConfig> {
  return invoke<TunnelConfig>("get_tunnel_config");
}

export function saveTunnelConfig(config: TunnelConfig): Promise<TunnelConfig> {
  return invoke<TunnelConfig>("save_tunnel_config", { config });
}

export function clearTunnelConfig(): Promise<TunnelConfig> {
  return invoke<TunnelConfig>("clear_tunnel_config");
}

/**
 * Stores the API key. `remember=false` keeps it in memory for this session
 * only; `true` persists to the OS credential store. The key never touches
 * frontend state or localStorage.
 */
export function setTunnelApiKey(key: string, remember: boolean): Promise<void> {
  return invoke<void>("set_tunnel_api_key", { key, remember });
}

export function getTunnelCredentialState(): Promise<CredentialState> {
  return invoke<CredentialState>("get_tunnel_credential_state");
}

export function clearTunnelCredential(): Promise<void> {
  return invoke<void>("clear_tunnel_credential");
}

/** Host-side prerequisite check: client + config + credential. */
export function runTunnelInit(): Promise<InitReport> {
  return invoke<InitReport>("tunnel_init");
}

/** Runs the client's `doctor` self-check. */
export function runTunnelDoctor(): Promise<DoctorReport> {
  return invoke<DoctorReport>("run_doctor");
}

export function startTunnel(): Promise<TunnelStatus> {
  return invoke<TunnelStatus>("tunnel_start");
}

export function stopTunnel(): Promise<TunnelStatus> {
  return invoke<TunnelStatus>("tunnel_stop");
}

export function restartTunnel(): Promise<TunnelStatus> {
  return invoke<TunnelStatus>("tunnel_restart");
}

export function getTunnelStatus(): Promise<TunnelStatus> {
  return invoke<TunnelStatus>("tunnel_status");
}

/** Opens the official setup instructions (plan §40). */
export function openSetupInstructions(): Promise<void> {
  return invoke<void>("open_setup_instructions");
}
