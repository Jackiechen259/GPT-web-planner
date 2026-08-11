//! Sidecar lifecycle for the RepoBridge daemon.
//!
//! The daemon is bundled as a Tauri external binary (`bundle.externalBin` in
//! `tauri.conf.json`). `tauri-build` copies the triple-suffixed file from
//! `src-tauri/binaries/` to the directory next to the running app binary on
//! every cargo invocation. We spawn it with a plain `std::process::Command`
//! resolved relative to the app binary — the same layout Tauri's own shell
//! plugin uses for sidecars — so there is no Node/Bun dependency at runtime.
//!
//! Lifecycle ownership (plan §54): the Tauri host spawns the daemon as a
//! child process, health-polls `GET /health`, tracks the pid, and kills the
//! child on `stop_daemon` and on app exit so no zombie daemon is left behind.

use crate::state::{DaemonManager, DaemonStatus, StatusEvent};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Manager, State};

/// How long to wait for the daemon's `/health` endpoint before giving up.
pub const HEALTH_TIMEOUT: Duration = Duration::from_secs(10);
/// How often to retry the health check while waiting.
pub const HEALTH_POLL_INTERVAL: Duration = Duration::from_millis(250);

const DEFAULT_HOST: &str = "127.0.0.1";

#[cfg(windows)]
const SIDECAR_FILE_NAME: &str = "repobridge-daemon.exe";
#[cfg(not(windows))]
const SIDECAR_FILE_NAME: &str = "repobridge-daemon";

/// Resolves the bundled sidecar executable next to the running app binary.
///
/// Under `cargo test` the test binary lives in `target/debug/deps`, one level
/// down from where `tauri-build` copies the sidecar (`target/debug`), so we
/// step up a directory in that case — mirroring the shell plugin's behaviour.
pub fn sidecar_path() -> std::io::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    let mut dir = exe
        .parent()
        .ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::NotFound, "current exe has no parent")
        })?
        .to_path_buf();
    if dir.file_name().is_some_and(|name| name == "deps") {
        if let Some(parent) = dir.parent() {
            dir = parent.to_path_buf();
        }
    }
    Ok(dir.join(SIDECAR_FILE_NAME))
}

/// Performs a minimal HTTP GET against the daemon's `/health` endpoint using a
/// plain TCP stream — no extra dependency is needed for a loopback call.
fn http_get_health(port: u16, timeout: Duration) -> Result<String, String> {
    let mut stream = TcpStream::connect((DEFAULT_HOST, port))
        .map_err(|err| format!("connect to {DEFAULT_HOST}:{port} failed: {err}"))?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|err| format!("set read timeout failed: {err}"))?;
    stream
        .write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .map_err(|err| format!("write request failed: {err}"))?;
    let mut buf = Vec::new();
    stream
        .read_to_end(&mut buf)
        .map_err(|err| format!("read response failed: {err}"))?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn response_is_ok(response: &str) -> bool {
    response.starts_with("HTTP/1.1 200") || response.starts_with("HTTP/1.0 200")
}

/// Polls the daemon's health endpoint until it reports OK or `timeout` elapses.
fn poll_health(port: u16, timeout: Duration) -> Result<(), String> {
    let deadline = SystemTime::now() + timeout;
    loop {
        if http_get_health(port, Duration::from_secs(2))
            .is_ok_and(|response| response_is_ok(&response))
        {
            return Ok(());
        }
        if SystemTime::now() >= deadline {
            return Err(format!(
                "daemon did not answer /health on port {port} within {timeout:?}"
            ));
        }
        std::thread::sleep(HEALTH_POLL_INTERVAL);
    }
}

fn kill_child(manager: &DaemonManager) {
    if let Some(mut child) = manager.take_child() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[tauri::command]
pub fn daemon_status(state: State<'_, Arc<DaemonManager>>) -> DaemonStatus {
    state.status()
}

/// Launches the bundled daemon sidecar on the given port and reports its
/// status. Health polling happens on a background thread so the UI can render
/// the "Starting" state immediately; the state flips to "Running" (or
/// "Failed") when the poll completes. Idempotent: no-op if already starting or
/// running, even under concurrent invocations (React StrictMode double-effect
/// in dev) — the live-check, spawn and store are atomic under the manager's
/// child lock.
#[tauri::command]
pub fn start_daemon(
    state: State<'_, Arc<DaemonManager>>,
    port: u16,
) -> Result<DaemonStatus, String> {
    if port < 1024 {
        return Err(format!("port {port} is reserved; pick a port >= 1024"));
    }

    let sidecar =
        sidecar_path().map_err(|err| format!("could not locate sidecar binary: {err}"))?;
    if !sidecar.exists() {
        return Err(format!(
            "sidecar binary not found at {} — run `pnpm prepare-sidecar` before `tauri dev`/`tauri build`",
            sidecar.display()
        ));
    }

    let mut command = Command::new(&sidecar);
    command.arg("--port").arg(port.to_string());
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Avoid flashing a console window for the child on Windows.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    // A concurrent second start no-ops here (spawn is never even attempted),
    // so a port-losing process can never be spawned and its dead handle can
    // never overwrite a live child.
    let Some((pid, ())) = state.spawn_if_idle(|| {
        let child = command
            .spawn()
            .map_err(|err| format!("failed to start daemon: {err}"))?;
        Ok((child, ()))
    })?
    else {
        return Ok(state.status());
    };
    state.apply(StatusEvent::Spawned { pid, port });

    // Health polling off the main thread — the command returns immediately.
    // The result is applied only if this manager still owns the child, so a
    // user-initiated stop that runs while we poll is never overwritten by a
    // stale "Running"/"Failed" (the child lock is gone by then).
    let manager = Arc::clone(state.inner());
    std::thread::spawn(move || {
        manager.apply_health_result(poll_health(port, HEALTH_TIMEOUT));
    });

    Ok(state.status())
}

/// Stops the daemon: kills the child process and clears the status.
#[tauri::command]
pub fn stop_daemon(state: State<'_, Arc<DaemonManager>>) -> Result<(), String> {
    kill_child(&state);
    state.apply(StatusEvent::Stopped);
    Ok(())
}

/// Best-effort shutdown used on app exit (plan §54 — no zombie daemons).
/// Never fails the shutdown sequence.
pub fn stop_child_on_exit(app: &AppHandle) {
    let manager = Arc::clone(app.state::<Arc<DaemonManager>>().inner());
    kill_child(&manager);
    manager.apply(StatusEvent::Stopped);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::DaemonState;
    use std::net::{TcpListener, TcpStream};

    #[test]
    fn status_transitions_stopped_to_running_to_stopped() {
        let mut status = DaemonStatus::stopped();

        status = status.transition(StatusEvent::Spawned {
            pid: 42,
            port: 38000,
        });
        assert_eq!(status.state, DaemonState::Starting);
        assert_eq!(status.pid, Some(42));
        assert_eq!(status.port, Some(38000));

        status = status.transition(StatusEvent::HealthOk);
        assert_eq!(status.state, DaemonState::Running);
        assert!(status.health_at.is_some());
        assert_eq!(status.pid, Some(42));

        status = status.transition(StatusEvent::Stopped);
        assert_eq!(status.state, DaemonState::Stopped);
        assert_eq!(status.pid, None);
        assert_eq!(status.port, None);
    }

    #[test]
    fn failed_health_check_marks_status_failed_and_clears_process_info() {
        let mut status = DaemonStatus::stopped();
        status = status.transition(StatusEvent::Spawned {
            pid: 7,
            port: 38001,
        });
        status = status.transition(StatusEvent::HealthFailed("boom".to_string()));

        assert_eq!(status.state, DaemonState::Failed);
        assert_eq!(status.error.as_deref(), Some("boom"));
        assert_eq!(status.pid, None);
        assert_eq!(status.port, None);
    }

    #[test]
    fn health_check_parses_an_http_200() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let body = r#"{"status":"ok","version":"0.1.0","pid":123,"uptimeMs":1}"#;
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 1024];
            let _ = stream.read(&mut request);
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).unwrap();
        });

        let response = http_get_health(port, Duration::from_secs(5)).unwrap();
        assert!(response_is_ok(&response), "unexpected response: {response}");
        server.join().unwrap();
    }

    #[test]
    fn health_check_fails_when_nothing_is_listening() {
        // Reserve a port and immediately release it so nothing is listening.
        let port = {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };

        let result = http_get_health(port, Duration::from_millis(300));
        assert!(result.is_err());
    }

    /// End-to-end lifecycle check against the real bundled daemon: spawn it on
    /// a high free port, wait for `/health`, then kill it and confirm the port
    /// is released (no orphaned process). Skips when the sidecar has not been
    /// built yet (run `pnpm prepare-sidecar` first).
    #[test]
    fn spawns_and_stops_the_real_daemon_sidecar() {
        let sidecar = match sidecar_path() {
            Ok(path) if path.exists() => path,
            _ => {
                eprintln!("skipping: sidecar not built (run `pnpm prepare-sidecar`)");
                return;
            }
        };
        // Use a high free port, never the default 39871.
        let port = {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };

        let mut child = Command::new(&sidecar)
            .arg("--port")
            .arg(port.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("sidecar should spawn");

        let healthy = poll_health(port, Duration::from_secs(10)).is_ok();
        assert!(healthy, "daemon on port {port} should become healthy");

        child.kill().expect("kill should succeed");
        let _ = child.wait();

        assert!(
            http_get_health(port, Duration::from_millis(300)).is_err(),
            "daemon process should have exited; port {port} should be closed"
        );
    }

    #[test]
    fn tcp_connect_to_closed_port_fails() {
        // Guard against the health test's premise: nothing listens on a free port.
        let port = {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };
        assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
    }
}
