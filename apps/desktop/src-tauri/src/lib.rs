mod daemon;
mod state;
mod tunnel;

use state::DaemonManager;
use std::sync::Arc;
use tauri::Manager;
use tunnel::manager::{kickoff_autostart, stop_tunnel_on_exit, TunnelManager};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(Arc::new(DaemonManager::default()))
        .setup(|app| {
            // Plan §54/§56: construct the tunnel manager (config + credential
            // stores live under the app dirs) and auto-start the tunnel only if
            // secure credentials are already configured — on a background
            // thread so startup never blocks on discovery.
            let config_dir = app.path().app_config_dir()?;
            let app_data_dir = app.path().app_local_data_dir()?;
            std::fs::create_dir_all(&config_dir)?;
            std::fs::create_dir_all(&app_data_dir)?;
            let manager = Arc::new(TunnelManager::new(&config_dir, &app_data_dir));
            kickoff_autostart(Arc::clone(&manager));
            app.manage(manager);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            daemon::daemon_status,
            daemon::start_daemon,
            daemon::stop_daemon,
            tunnel::commands::discover_tunnel_client,
            tunnel::commands::get_tunnel_config,
            tunnel::commands::save_tunnel_config,
            tunnel::commands::clear_tunnel_config,
            tunnel::commands::set_tunnel_api_key,
            tunnel::commands::get_tunnel_credential_state,
            tunnel::commands::clear_tunnel_credential,
            tunnel::commands::tunnel_init,
            tunnel::commands::run_doctor,
            tunnel::commands::tunnel_start,
            tunnel::commands::tunnel_stop,
            tunnel::commands::tunnel_restart,
            tunnel::commands::tunnel_status,
            tunnel::commands::open_setup_instructions,
        ])
        .build(tauri::generate_context!())
        .expect("error while building RepoBridge app")
        .run(|app_handle, event| {
            // plan §54 shutdown order: stop tunnel → flush indexes → stop
            // watchers → stop daemon. The host owns both child processes, so on
            // app exit no tunnel or daemon process survives us.
            if let tauri::RunEvent::Exit = event {
                stop_tunnel_on_exit(app_handle);
                daemon::stop_child_on_exit(app_handle);
            }
        });
}
