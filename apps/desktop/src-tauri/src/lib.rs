mod daemon;
mod state;

use state::DaemonManager;
use std::sync::Arc;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(Arc::new(DaemonManager::default()))
        .invoke_handler(tauri::generate_handler![
            daemon::daemon_status,
            daemon::start_daemon,
            daemon::stop_daemon
        ])
        .build(tauri::generate_context!())
        .expect("error while building RepoBridge app")
        .run(|app_handle, event| {
            // plan §54: the host owns the daemon lifecycle — on app exit, make
            // sure no zombie daemon survives us.
            if let tauri::RunEvent::Exit = event {
                daemon::stop_child_on_exit(app_handle);
            }
        });
}
