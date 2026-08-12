//! Tunnel client discovery (plan §40).
//!
//! Finds the official `tunnel-client` executable by checking, in order:
//!
//! 1. the configured path in settings (source `custom`);
//! 2. every directory on `PATH` (source `path`);
//! 3. the known app-managed location `{app_local_data_dir}/bin/tunnel-client`
//!    (source `app-managed`).
//!
//! A candidate is only accepted after a harmless `--version` (fallback
//! `--help`) run succeeds within a short timeout. Nothing is ever downloaded
//! (plan §40); if no client is found the UI renders "Secure MCP Tunnel client
//! was not found." with a "Locate tunnel-client" picker and an "Open official
//! setup instructions" action (`open_setup_instructions` command).
//!
//! ## Documented CLI assumption
//!
//! `tunnel-client --version` prints a version line and exits 0; `--help` prints
//! usage. Correct the flags here if the real binary differs — a one-line change.

use crate::tunnel::sanitize::sanitize;
use serde::Serialize;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::sync::Arc;
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

/// File names probed inside each PATH directory (Windows also allows `.cmd`/`.bat`).
const CANDIDATE_NAMES: &[&str] = if cfg!(windows) {
    &[
        "tunnel-client.exe",
        "tunnel-client.cmd",
        "tunnel-client.bat",
    ]
} else {
    &["tunnel-client"]
};
/// Per-candidate validation timeout for `--version` / `--help`.
const VALIDATE_TIMEOUT: Duration = Duration::from_secs(5);

/// Where a discovered client came from (plan §40 sources).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscoverySource {
    /// Path explicitly configured in the tunnel settings.
    Custom,
    /// Found on the system `PATH`.
    Path,
    /// Found in the app-managed binary directory.
    AppManaged,
}

/// Result of `discover_tunnel_client`, reported to the frontend.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DiscoveryResult {
    pub found: bool,
    pub path: Option<PathBuf>,
    pub source: Option<DiscoverySource>,
    pub error: Option<String>,
}

impl DiscoveryResult {
    fn not_found(error: String) -> Self {
        Self {
            found: false,
            path: None,
            source: None,
            error: Some(error),
        }
    }
}

/// Inputs a discovery pass needs. `path` is taken explicitly (rather than
/// reading the process env) so tests can control it without mutating a global.
#[derive(Debug, Clone)]
pub struct DiscoveryEnv {
    /// `{app_local_data_dir}/bin` — the app-managed binary directory.
    pub app_managed_dir: PathBuf,
    /// The `PATH` value to scan (`OsString`, same shape as `env::var_os`).
    pub path: std::ffi::OsString,
}

impl DiscoveryEnv {
    /// Builds a discovery environment from the process environment.
    pub fn from_process(app_managed_dir: PathBuf) -> Self {
        Self {
            app_managed_dir,
            path: std::env::var_os("PATH").unwrap_or_default(),
        }
    }
}

/// The "Open official setup instructions" target (plan §40). Confirmed to exist
/// (the help centre article for "Secure MCP Tunnel"); re-check in manual
/// validation — a one-line change.
pub const SETUP_INSTRUCTIONS_URL: &str =
    "https://help.openai.com/en/articles/10296811-secure-mcp-tunnel";

/// Runs `program` with `args`, capturing stdout+stderr, waiting up to
/// `timeout`. On timeout the child is killed (no orphan). Returns
/// `(exited_ok, combined_output)`.
///
/// Used for the harmless `--version`/`--help` validation and for the client's
/// `doctor` self-check (a bounded, terminating command — never the long-running
/// `run` process, which the manager spawns and supervises directly).
pub fn run_captured_with_timeout(
    program: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<(bool, String), String> {
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("failed to run {}: {err}", program.display()))?;

    let mut stdout = child.stdout.take().expect("stdout is piped");
    let mut stderr = child.stderr.take().expect("stderr is piped");
    let (out_tx, out_rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        let mut buf = String::new();
        let _ = stdout.read_to_string(&mut buf);
        let _ = out_tx.send(buf);
    });
    let (err_tx, err_rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        let mut buf = String::new();
        let _ = stderr.read_to_string(&mut buf);
        let _ = err_tx.send(buf);
    });

    let child = Arc::new(Mutex::new(child));
    let (done_tx, done_rx) = mpsc::channel::<std::process::ExitStatus>();
    {
        let waiter = Arc::clone(&child);
        thread::spawn(move || {
            let status = loop {
                if let Ok(mut c) = waiter.lock() {
                    if let Ok(Some(status)) = c.try_wait() {
                        break status;
                    }
                }
                thread::sleep(Duration::from_millis(10));
            };
            let _ = done_tx.send(status);
        });
    }

    let (success, timed_out) = match done_rx.recv_timeout(timeout) {
        Ok(status) => (status.success(), false),
        Err(_) => {
            // Timeout (or the waiter died): kill to avoid an orphan, then reap.
            if let Ok(mut c) = child.lock() {
                let _ = c.kill();
                let _ = c.wait();
            }
            (false, true)
        }
    };

    // The child has exited, so the reader threads have hit EOF and their sends
    // are in flight. A short receive drains them.
    let mut output = out_rx
        .recv_timeout(Duration::from_millis(200))
        .unwrap_or_default();
    let stderr = err_rx
        .recv_timeout(Duration::from_millis(200))
        .unwrap_or_default();
    if !stderr.is_empty() {
        if !output.is_empty() {
            output.push('\n');
        }
        output.push_str(&stderr);
    }

    if timed_out {
        return Err(format!(
            "{} did not finish within {timeout:?}; output so far:\n{}",
            program.display(),
            sanitize(&output)
        ));
    }
    Ok((success, output))
}

/// Runs `program --version` (fallback `--help`) and reports whether it exited 0
/// within the timeout — the harmless validation from plan §40 step 4.
fn validate_client(path: &Path) -> bool {
    for args in [&["--version"][..], &["--help"][..]] {
        if run_captured_with_timeout(path, args, VALIDATE_TIMEOUT).is_ok_and(|(ok, _)| ok) {
            return true;
        }
    }
    false
}

/// Path to the client under an app-managed binary directory.
fn app_managed_candidates(app_managed_dir: &Path) -> Vec<PathBuf> {
    CANDIDATE_NAMES
        .iter()
        .map(|name| app_managed_dir.join(name))
        .collect()
}

/// Finds the first valid client among `candidates` (in the given order).
fn first_valid<'a>(candidates: impl IntoIterator<Item = &'a Path>) -> Option<PathBuf> {
    candidates
        .into_iter()
        .find(|path| path.is_file() && validate_client(path))
        .map(Path::to_path_buf)
}

/// The plan §40 discovery pass.
///
/// Checks, in order: configured path → PATH → app-managed. A candidate that
/// exists but fails `--version`/`--help` validation is skipped in favour of the
/// next source; the error string reports every attempt so the UI can explain.
pub fn discover_tunnel_client(
    configured_path: Option<&Path>,
    env: &DiscoveryEnv,
) -> DiscoveryResult {
    let mut notes: Vec<String> = Vec::new();

    if let Some(configured) = configured_path {
        if configured.is_file() && validate_client(configured) {
            return DiscoveryResult {
                found: true,
                path: Some(configured.to_path_buf()),
                source: Some(DiscoverySource::Custom),
                error: None,
            };
        }
        notes.push(format!(
            "configured path {} is not a valid tunnel-client",
            configured.display()
        ));
    }

    let path_dirs: Vec<_> = std::env::split_paths(&env.path).collect();
    let mut path_candidates: Vec<PathBuf> = Vec::new();
    for dir in &path_dirs {
        for name in CANDIDATE_NAMES {
            path_candidates.push(dir.join(name));
        }
    }
    if let Some(found) = first_valid(path_candidates.iter().map(|p| p.as_path())) {
        return DiscoveryResult {
            found: true,
            path: Some(found),
            source: Some(DiscoverySource::Path),
            error: None,
        };
    }
    if path_dirs.is_empty() {
        notes.push("no PATH directories to search".to_string());
    } else {
        notes.push("no valid tunnel-client found on PATH".to_string());
    }

    let app_candidates = app_managed_candidates(&env.app_managed_dir);
    if let Some(found) = first_valid(app_candidates.iter().map(|p| p.as_path())) {
        return DiscoveryResult {
            found: true,
            path: Some(found),
            source: Some(DiscoverySource::AppManaged),
            error: None,
        };
    }
    notes.push(format!(
        "no tunnel-client under the app-managed dir {}",
        env.app_managed_dir.display()
    ));

    DiscoveryResult::not_found(notes.join("; "))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tunnel::testutil::{temp_dir, write_fake_client};
    use std::fs;
    use std::path::PathBuf;

    fn empty_path_env() -> std::ffi::OsString {
        std::env::join_paths::<_, PathBuf>([]).expect("join empty path")
    }

    #[test]
    fn configured_path_wins_over_path_and_app_managed() {
        let root = temp_dir("cfg-wins");
        let custom_dir = root.join("custom");
        let app_managed_dir = root.join("bin");
        let path_dir = root.join("pathdir");
        fs::create_dir_all(&app_managed_dir).expect("app-managed dir");
        fs::create_dir_all(&path_dir).expect("path dir");

        let custom = write_fake_client(&custom_dir, "ok");
        let app = write_fake_client(&app_managed_dir, "ok");
        let path_client = write_fake_client(&path_dir, "ok");

        let env = DiscoveryEnv {
            app_managed_dir: app_managed_dir.clone(),
            path: std::env::join_paths([&path_dir]).expect("join path"),
        };
        let result = discover_tunnel_client(Some(&custom), &env);

        assert!(result.found);
        assert_eq!(result.path.as_deref(), Some(custom.as_path()));
        assert_eq!(result.source, Some(DiscoverySource::Custom));
        // Sanity: the other two exist and would validate too.
        assert!(app.is_file() && path_client.is_file());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn falls_back_to_path_when_configured_path_is_invalid() {
        let root = temp_dir("cfg-invalid");
        let custom_dir = root.join("custom");
        let path_dir = root.join("pathdir");
        fs::create_dir_all(&custom_dir).expect("custom dir");
        fs::create_dir_all(&path_dir).expect("path dir");
        // Configured path exists but is NOT a valid client (no --version handler → exits 1).
        let bogus = custom_dir.join("tunnel-client.cmd");
        fs::write(&bogus, "@echo off\nexit /b 1\n").expect("write bogus client");
        let on_path = write_fake_client(&path_dir, "ok");

        let env = DiscoveryEnv {
            app_managed_dir: root.join("bin"),
            path: std::env::join_paths([&path_dir]).expect("join path"),
        };
        let result = discover_tunnel_client(Some(&bogus), &env);

        assert!(result.found, "should fall back to PATH: {result:?}");
        assert_eq!(result.path.as_deref(), Some(on_path.as_path()));
        assert_eq!(result.source, Some(DiscoverySource::Path));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn falls_back_to_app_managed_when_path_is_empty() {
        let root = temp_dir("app-managed");
        let app_managed_dir = root.join("bin");
        let client = write_fake_client(&app_managed_dir, "ok");

        let env = DiscoveryEnv {
            app_managed_dir: app_managed_dir.clone(),
            path: empty_path_env(),
        };
        let result = discover_tunnel_client(None, &env);

        assert!(
            result.found,
            "app-managed client should be found: {result:?}"
        );
        assert_eq!(result.path.as_deref(), Some(client.as_path()));
        assert_eq!(result.source, Some(DiscoverySource::AppManaged));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn reports_not_found_when_no_source_has_a_valid_client() {
        let root = temp_dir("not-found");
        let env = DiscoveryEnv {
            app_managed_dir: root.join("missing-bin"),
            path: empty_path_env(),
        };
        let result = discover_tunnel_client(None, &env);

        assert!(!result.found);
        assert_eq!(result.path, None);
        assert_eq!(result.source, None);
        assert!(result.error.is_some());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn ignores_fail_mode_client_during_validation() {
        let root = temp_dir("fail-mode");
        let path_dir = root.join("pathdir");
        fs::create_dir_all(&path_dir).expect("path dir");
        let failing = write_fake_client(&path_dir, "fail");
        // Validation runs `--version`; the fail-mode fake answers that OK, so it
        // IS accepted (validation is about "runs at all", not the doctor result).
        let env = DiscoveryEnv {
            app_managed_dir: root.join("bin"),
            path: std::env::join_paths([&path_dir]).expect("join path"),
        };
        let result = discover_tunnel_client(None, &env);
        assert!(result.found, "fail-mode client still validates: {result:?}");
        assert_eq!(result.path.as_deref(), Some(failing.as_path()));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn run_captured_with_timeout_collects_output() {
        let root = temp_dir("capture");
        let dir = root.join("bin");
        let client = write_fake_client(&dir, "ok");
        let (ok, output) =
            run_captured_with_timeout(&client, &["--version"], Duration::from_secs(5))
                .expect("client runs");
        assert!(ok);
        assert!(
            output.contains("tunnel-client 0.1.0"),
            "unexpected: {output}"
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn run_captured_with_timeout_kills_on_timeout() {
        let root = temp_dir("timeout");
        let dir = root.join("bin");
        let client = write_fake_client(&dir, "ok");
        let result = run_captured_with_timeout(&client, &["run"], Duration::from_millis(100));
        assert!(
            result.is_err(),
            "long-running `run` should time out: {result:?}"
        );
        fs::remove_dir_all(&root).ok();
    }
}
