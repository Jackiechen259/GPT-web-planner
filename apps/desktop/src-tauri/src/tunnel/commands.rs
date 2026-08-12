//! Tauri commands exposing the Secure MCP Tunnel to the frontend (plan §39–§42).
//!
//! Every command is a thin wrapper over [`TunnelManager`]; no business logic
//! lives here. The API key never crosses these boundaries except into
//! `set_tunnel_api_key` (from the transient input field) and out of
//! `get_tunnel_credential_state` as a boolean pair.

use crate::tunnel::config::{CredentialState, TunnelConfig};
use crate::tunnel::discovery::{DiscoveryResult, SETUP_INSTRUCTIONS_URL};
use crate::tunnel::manager::{DoctorReport, InitReport, TunnelManager, TunnelStatus};
use std::sync::Arc;
use tauri::{AppHandle, State};

#[tauri::command]
pub fn discover_tunnel_client(
    state: State<'_, Arc<TunnelManager>>,
) -> Result<DiscoveryResult, String> {
    state.discover()
}

#[tauri::command]
pub fn get_tunnel_config(state: State<'_, Arc<TunnelManager>>) -> TunnelConfig {
    state.config()
}

#[tauri::command]
pub fn save_tunnel_config(
    state: State<'_, Arc<TunnelManager>>,
    config: TunnelConfig,
) -> Result<TunnelConfig, String> {
    state.save_config(config)
}

#[tauri::command]
pub fn clear_tunnel_config(state: State<'_, Arc<TunnelManager>>) -> Result<TunnelConfig, String> {
    state.clear_config()
}

#[tauri::command]
pub fn set_tunnel_api_key(
    state: State<'_, Arc<TunnelManager>>,
    key: String,
    remember: bool,
) -> Result<(), String> {
    state.set_api_key(&key, remember)
}

#[tauri::command]
pub fn get_tunnel_credential_state(
    state: State<'_, Arc<TunnelManager>>,
) -> Result<CredentialState, String> {
    state.credential_state()
}

#[tauri::command]
pub fn clear_tunnel_credential(state: State<'_, Arc<TunnelManager>>) -> Result<(), String> {
    state.clear_credential()
}

/// Host-side prerequisite check (plan §42 "init"): client found + config valid
/// + credential present.
#[tauri::command]
pub fn tunnel_init(state: State<'_, Arc<TunnelManager>>) -> Result<InitReport, String> {
    state.init()
}

/// Runs the client's `doctor` self-check with a bounded timeout.
#[tauri::command]
pub fn run_doctor(state: State<'_, Arc<TunnelManager>>) -> Result<DoctorReport, String> {
    state.doctor()
}

#[tauri::command]
pub fn tunnel_start(state: State<'_, Arc<TunnelManager>>) -> Result<TunnelStatus, String> {
    state.start()
}

#[tauri::command]
pub fn tunnel_stop(state: State<'_, Arc<TunnelManager>>) -> Result<TunnelStatus, String> {
    state.stop()
}

#[tauri::command]
pub fn tunnel_restart(state: State<'_, Arc<TunnelManager>>) -> Result<TunnelStatus, String> {
    state.restart()
}

#[tauri::command]
pub fn tunnel_status(state: State<'_, Arc<TunnelManager>>) -> TunnelStatus {
    state.status()
}

/// Opens the official setup instructions (plan §40 "Open official setup
/// instructions").
#[tauri::command]
pub fn open_setup_instructions(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(SETUP_INSTRUCTIONS_URL, None::<&str>)
        .map_err(|err| format!("could not open setup instructions: {err}"))
}
