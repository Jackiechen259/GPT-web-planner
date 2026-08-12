//! Tunnel lifecycle management (plan §42, §54, §56).
//!
//! The manager owns the `tunnel-client` child process, captures + sanitises its
//! stdout/stderr into a bounded tail, and exposes status to the frontend. It
//! follows the same shape as `crate::state::DaemonManager` (serialized spawn
//! under the child mutex, reap-on-status, kill on stop and on app exit) so no
//! tunnel process is ever orphaned.
//!
//! ## Documented `tunnel-client` CLI assumption (correct in ONE place)
//!
//! The official binary is not present on this machine and must not be
//! downloaded (plan §40). These are the flags RepoBridge passes:
//!
//! ```text
//! tunnel-client run --tunnel-id <id> --profile <profile> --mcp-endpoint <url>
//! tunnel-client doctor
//! ```
//!
//! The API key is passed via the `OPENAI_API_KEY` environment variable, never
//! as a CLI flag (so the arg template can never leak it) and never on disk.
//! `connected` is inferred from client output markers ("connected"/"tunnel
//! ready"/"session ready") — a heuristic refined during manual validation.

use crate::tunnel::config::{ConfigStore, CredentialStore, TunnelConfig};
use crate::tunnel::discovery::{
    discover_tunnel_client, run_captured_with_timeout, DiscoveryEnv, DiscoveryResult,
};
use crate::tunnel::sanitize::sanitize;
use serde::Serialize;
use std::collections::VecDeque;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, ChildStderr, ChildStdout, Command, Stdio};
use std::sync::Arc;
use std::sync::Mutex;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Manager};

/// Bounded size of the captured output tail.
pub const MAX_LOG_LINES: usize = 200;
/// Timeout for the client's `doctor` self-check.
pub const DOCTOR_TIMEOUT: Duration = Duration::from_secs(30);
/// Delay before the startup auto-start pass (lets the daemon boot first; the
/// tunnel only contacts the local endpoint per-request, so a short delay is
/// cheap insurance against a cold-start request).
pub const AUTOSTART_DELAY: Duration = Duration::from_millis(1500);

/// `run` subcommand (documented assumption).
pub const RUN_SUBCOMMAND: &str = "run";
/// `doctor` subcommand (documented assumption).
pub const DOCTOR_SUBCOMMAND: &str = "doctor";
/// Env var the API key is passed through (documented assumption).
pub const API_KEY_ENV_VAR: &str = "OPENAI_API_KEY";
/// Flag names for the `run` argument template (documented assumption).
pub const FLAG_TUNNEL_ID: &str = "--tunnel-id";
pub const FLAG_PROFILE: &str = "--profile";
pub const FLAG_MCP_ENDPOINT: &str = "--mcp-endpoint";

/// Stdout/stderr markers that indicate the tunnel has connected. Documented
/// heuristic (plan §42 "Connected" status); refined during manual validation.
pub const CONNECTED_MARKERS: &[&str] = &["connected", "tunnel ready", "session ready"];

/// Observable tunnel status reported to the frontend.
#[derive(Debug, Clone, Serialize)]
pub struct TunnelStatus {
    pub configured: bool,
    pub client_found: bool,
    pub running: bool,
    pub connected: bool,
    pub error: Option<String>,
    pub log_tail: Vec<String>,
}

/// Report from the host-side `tunnel_init` prerequisite check.
#[derive(Debug, Clone, Serialize)]
pub struct InitReport {
    pub client_found: bool,
    pub client_path: Option<String>,
    pub config_ok: bool,
    pub config_error: Option<String>,
    pub credential_present: bool,
    pub ready: bool,
}

/// Report from the client's `doctor` self-check.
#[derive(Debug, Clone, Serialize)]
pub struct DoctorReport {
    pub ok: bool,
    pub output: String,
    pub error: Option<String>,
}

/// Internal run flags for the owned client process.
#[derive(Debug, Clone, Default, PartialEq)]
struct RunFlags {
    running: bool,
    connected: bool,
    error: Option<String>,
}

/// State shared with the stdout/stderr reader threads.
struct TunnelInner {
    child: Mutex<Option<Child>>,
    log_tail: Mutex<VecDeque<String>>,
    flags: Mutex<RunFlags>,
    discovery: Mutex<Option<DiscoveryResult>>,
}

impl Default for TunnelInner {
    fn default() -> Self {
        Self {
            child: Mutex::new(None),
            log_tail: Mutex::new(VecDeque::new()),
            flags: Mutex::new(RunFlags::default()),
            discovery: Mutex::new(None),
        }
    }
}

/// Owns the tunnel config store, credential store and the client lifecycle.
pub struct TunnelManager {
    config_store: ConfigStore,
    credentials: CredentialStore,
    app_managed_dir: std::path::PathBuf,
    inner: Arc<TunnelInner>,
}

impl TunnelManager {
    /// Creates the manager. `config_dir` is where `tunnel.json` lives;
    /// `app_managed_dir` is the `bin/` directory discovery checks last.
    pub fn new(config_dir: &Path, app_managed_dir: &Path) -> Self {
        Self {
            config_store: ConfigStore::load(config_dir),
            credentials: CredentialStore::os(),
            app_managed_dir: app_managed_dir.to_path_buf(),
            inner: Arc::new(TunnelInner::default()),
        }
    }

    /// Test constructor: in-memory credentials + explicit credential store.
    #[cfg(test)]
    pub fn with_credentials(
        config_dir: &Path,
        app_managed_dir: &Path,
        credentials: CredentialStore,
    ) -> Self {
        Self {
            config_store: ConfigStore::load(config_dir),
            credentials,
            app_managed_dir: app_managed_dir.to_path_buf(),
            inner: Arc::new(TunnelInner::default()),
        }
    }

    pub fn config(&self) -> TunnelConfig {
        self.config_store.get()
    }

    pub fn save_config(&self, config: TunnelConfig) -> Result<TunnelConfig, String> {
        self.config_store.save(config)
    }

    pub fn clear_config(&self) -> Result<TunnelConfig, String> {
        self.config_store.clear()
    }

    pub fn set_api_key(&self, key: &str, remember: bool) -> Result<(), String> {
        self.credentials.set_api_key(key, remember)
    }

    pub fn credential_state(&self) -> Result<crate::tunnel::config::CredentialState, String> {
        self.credentials.state()
    }

    pub fn clear_credential(&self) -> Result<(), String> {
        self.credentials.clear()
    }

    fn push_log_line(&self, raw: &str) {
        self.inner.push_log_line(raw);
    }

    /// Runs a fresh discovery pass and caches the result for `status`.
    pub fn discover(&self) -> Result<DiscoveryResult, String> {
        let configured_path = self.config_store.get().tunnel_client_path.clone();
        let env = DiscoveryEnv::from_process(self.app_managed_dir.clone());
        let result = discover_tunnel_client(configured_path.as_deref(), &env);
        *self
            .inner
            .discovery
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(result.clone());
        Ok(result)
    }

    /// The `tunnel_init` host-side prerequisite check (plan §42 "init").
    pub fn init(&self) -> Result<InitReport, String> {
        let config = self.config_store.get();
        let config_error = config.validate().err();
        let config_ok = config_error.is_none();
        let discovery = self.discover()?;
        let credential = self.credentials.state()?;
        let ready = discovery.found && config_ok && credential.present;
        Ok(InitReport {
            client_found: discovery.found,
            client_path: discovery.path.as_ref().map(|p| p.display().to_string()),
            config_ok,
            config_error,
            credential_present: credential.present,
            ready,
        })
    }

    /// Runs the client's `doctor` self-check with a bounded timeout. The
    /// report's output is sanitized before it reaches the UI/logs.
    pub fn doctor(&self) -> Result<DoctorReport, String> {
        let discovery = self.discover()?;
        if !discovery.found {
            return Ok(DoctorReport {
                ok: false,
                output: String::new(),
                error: Some("Secure MCP Tunnel client was not found.".to_string()),
            });
        }
        let client = discovery.path.clone().expect("found implies path");
        match run_captured_with_timeout(&client, &[DOCTOR_SUBCOMMAND], DOCTOR_TIMEOUT) {
            Ok((ok, output)) => {
                let clean = sanitize(&output);
                self.push_log_line(&clean);
                let error = if ok {
                    None
                } else {
                    Some("doctor reported failures (see output)".to_string())
                };
                Ok(DoctorReport {
                    ok,
                    output: clean,
                    error,
                })
            }
            Err(err) => {
                let clean = sanitize(&err);
                self.push_log_line(&clean);
                Ok(DoctorReport {
                    ok: false,
                    output: String::new(),
                    error: Some(clean),
                })
            }
        }
    }

    /// Starts the tunnel. Requires: a valid config, a discovered client and an
    /// API key (session or remembered). Spawns the client with the fixed arg
    /// template, passing the key via env. Idempotent when already running.
    pub fn start(&self) -> Result<TunnelStatus, String> {
        let config = self.config_store.get();
        config.validate()?;

        let discovery = self.discover()?;
        if !discovery.found {
            return Err(
                "Secure MCP Tunnel client was not found. Use \"Locate tunnel-client\" or open the official setup instructions."
                    .to_string(),
            );
        }
        let api_key = self.credentials.get_api_key()?.ok_or_else(|| {
            "No tunnel API key is set. Set one (session-only or remembered) before starting the tunnel."
                .to_string()
        })?;
        let client = discovery.path.clone().expect("found implies path");
        let args = build_run_args(&config);

        // Serialized spawn: the live-check, spawn and store happen under the
        // child mutex so concurrent starts (StrictMode double-effect) can't
        // both spawn. A crashed child is reaped first.
        let mut child_slot = self.inner.child.lock().unwrap_or_else(|e| e.into_inner());
        let live = child_slot
            .as_mut()
            .is_some_and(|c| c.try_wait().ok().flatten().is_none());
        if live {
            return Ok(self.status());
        }
        child_slot.take();

        let mut command = Command::new(&client);
        command.args(&args);
        command.current_dir(
            client
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new(".")),
        );
        command.env(API_KEY_ENV_VAR, &api_key);
        command.stdin(Stdio::null());
        command.stdout(Stdio::piped());
        command.stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // Avoid flashing a console window for the child on Windows.
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command
            .spawn()
            .map_err(|err| format!("failed to start tunnel client {}: {err}", client.display()))?;
        let pid = child.id();
        let stdout = child.stdout.take().expect("stdout is piped");
        let stderr = child.stderr.take().expect("stderr is piped");
        *child_slot = Some(child);
        drop(child_slot);

        // Initialise the run flags BEFORE the reader threads start so a
        // "connected" marker read during startup is honoured rather than
        // silently overwritten by this assignment (which would leave the
        // tunnel "running but not connected" forever).
        {
            let mut flags = self.inner.flags.lock().unwrap_or_else(|e| e.into_inner());
            *flags = RunFlags {
                running: true,
                connected: false,
                error: None,
            };
        }
        self.spawn_output_readers(stdout, stderr);
        self.push_log_line(&format!("tunnel client started (pid {pid})"));
        self.push_log_line(&format!(
            "tunnel {} profile {} -> {}",
            config.tunnel_id, config.profile_name, config.mcp_endpoint
        ));
        Ok(self.status())
    }

    /// Stops the tunnel: kills + reaps the child, clears run flags. Idempotent.
    pub fn stop(&self) -> Result<TunnelStatus, String> {
        self.kill_child();
        {
            let mut flags = self.inner.flags.lock().unwrap_or_else(|e| e.into_inner());
            *flags = RunFlags::default();
        }
        self.push_log_line("tunnel client stopped");
        Ok(self.status())
    }

    /// Stops then starts (when prerequisites still hold).
    pub fn restart(&self) -> Result<TunnelStatus, String> {
        self.stop()?;
        self.start()
    }

    /// Current observable status. Reaps a client that exited on its own.
    pub fn status(&self) -> TunnelStatus {
        self.reap_if_exited();
        let config = self.config_store.get();
        let flags = self
            .inner
            .flags
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let discovery = self
            .inner
            .discovery
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let log_tail = self
            .inner
            .log_tail
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .cloned()
            .collect();
        TunnelStatus {
            configured: config.configured(),
            client_found: discovery.as_ref().is_some_and(|d| d.found),
            running: flags.running,
            connected: flags.connected,
            error: flags.error,
            log_tail,
        }
    }

    fn kill_child(&self) {
        if let Some(mut child) = self
            .inner
            .child
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    /// Reaps a child that exited unexpectedly and reflects the crash. No-op
    /// while the process is alive or the slot is empty.
    fn reap_if_exited(&self) {
        let mut child = self.inner.child.lock().unwrap_or_else(|e| e.into_inner());
        let exited = child
            .as_mut()
            .is_some_and(|c| c.try_wait().ok().flatten().is_some());
        if exited {
            let pid = child.as_ref().map(Child::id);
            child.take();
            drop(child);
            let mut flags = self.inner.flags.lock().unwrap_or_else(|e| e.into_inner());
            flags.running = false;
            flags.connected = false;
            if flags.error.is_none() {
                flags.error = Some(format!(
                    "tunnel client exited unexpectedly{}",
                    pid.map(|p| format!(" (pid {p})")).unwrap_or_default()
                ));
            }
            drop(flags);
            self.push_log_line("tunnel client exited unexpectedly");
        }
    }

    /// Spawns the stdout/stderr reader threads. Each thread appends sanitized
    /// lines to the bounded tail and flips `connected` on the documented
    /// marker; both end when the process exits (pipe EOF), so there are no
    /// lingering threads after stop.
    fn spawn_output_readers(&self, stdout: ChildStdout, stderr: ChildStderr) {
        let inner = Arc::clone(&self.inner);
        thread::spawn(move || read_loop(stdout, &inner));
        let inner = Arc::clone(&self.inner);
        thread::spawn(move || read_loop(stderr, &inner));
    }

    /// Startup auto-start (plan §54 "restore configured state", §56 "only
    /// auto-start the tunnel if secure credentials have already been
    /// configured"). Never panics — failures land in the log tail.
    pub fn try_autostart(&self) -> Result<TunnelStatus, String> {
        let config = self.config_store.get();
        config
            .validate()
            .map_err(|e| format!("auto-start skipped, tunnel not configured: {e}"))?;
        let credential = self.credentials.state()?;
        if !credential.present {
            return Err("auto-start skipped: no tunnel API key configured".to_string());
        }
        self.push_log_line("auto-start: credentials found, starting tunnel…");
        self.start()
    }
}

/// Builds the fixed `run` argument template from a validated config. The API
/// key is deliberately NOT part of the args — it travels via env only.
pub fn build_run_args(config: &TunnelConfig) -> Vec<String> {
    vec![
        RUN_SUBCOMMAND.to_string(),
        FLAG_TUNNEL_ID.to_string(),
        config.tunnel_id.clone(),
        FLAG_PROFILE.to_string(),
        config.profile_name.clone(),
        FLAG_MCP_ENDPOINT.to_string(),
        config.mcp_endpoint.clone(),
    ]
}

impl TunnelInner {
    fn push_log_line(&self, raw: &str) {
        let line = sanitize(raw);
        let lower = line.to_ascii_lowercase();
        if CONNECTED_MARKERS.iter().any(|m| lower.contains(m)) {
            let mut flags = self.flags.lock().unwrap_or_else(|e| e.into_inner());
            // Only honour the connected marker while a tunnel is actually
            // running. Doctor output and stale buffered lines read from a dying
            // child can contain "connected"/"ready" and must not flip
            // `connected` on a stopped tunnel.
            if flags.running {
                flags.connected = true;
            }
        }
        let mut tail = self.log_tail.lock().unwrap_or_else(|e| e.into_inner());
        for part in line.lines() {
            let trimmed = part.trim_end().to_string();
            if !trimmed.is_empty() {
                tail.push_back(trimmed);
            }
        }
        while tail.len() > MAX_LOG_LINES {
            tail.pop_front();
        }
    }
}

fn read_loop<R: std::io::Read>(reader: R, inner: &TunnelInner) {
    let mut buffered = BufReader::new(reader);
    let mut line = String::new();
    loop {
        line.clear();
        match buffered.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => inner.push_log_line(&line),
        }
    }
}

/// Best-effort shutdown used on app exit (plan §54: stop tunnel → ... → stop
/// daemon). Never fails the shutdown sequence.
pub fn stop_tunnel_on_exit(app: &AppHandle) {
    if let Some(manager) = app.try_state::<Arc<TunnelManager>>() {
        manager.kill_child();
        if let Ok(mut flags) = manager.inner.flags.lock() {
            *flags = RunFlags::default();
        }
    }
}

/// Kicks off the startup auto-start pass on a background thread. §56 gating
/// (`try_autostart`) runs off the main thread so app startup never blocks on
/// discovery/version validation.
pub fn kickoff_autostart(manager: Arc<TunnelManager>) {
    thread::spawn(move || {
        thread::sleep(AUTOSTART_DELAY);
        match manager.try_autostart() {
            Ok(_) => {}
            Err(message) => manager.push_log_line(&message),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tunnel::config::{CredentialStore, TunnelConfig};
    use crate::tunnel::testutil::{temp_dir, write_fake_client};
    use std::fs;
    use std::time::Instant;

    /// A manager wired to a fake client and in-memory credentials.
    fn fake_manager(root: &Path, client_dir: &Path, key: &str) -> TunnelManager {
        let client = write_fake_client(client_dir, "ok");
        let config_dir = root.join("config");
        let app_managed_dir = root.join("bin");
        fs::create_dir_all(&config_dir).unwrap();
        let manager = TunnelManager::with_credentials(
            &config_dir,
            &app_managed_dir,
            CredentialStore::memory(),
        );
        let config = TunnelConfig {
            tunnel_id: "t-1".to_string(),
            profile_name: "default".to_string(),
            tunnel_client_path: Some(client),
            mcp_endpoint: "http://127.0.0.1:39871/mcp".to_string(),
        };
        manager.save_config(config).unwrap();
        manager.set_api_key(key, false).unwrap();
        manager
    }

    /// Polls `predicate` until it holds or the deadline passes.
    fn wait_until<F: Fn() -> bool>(what: &str, predicate: F) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !predicate() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            thread::sleep(Duration::from_millis(50));
        }
    }

    #[cfg(windows)]
    fn process_is_alive(pid: u32) -> Option<bool> {
        let out = Command::new("tasklist")
            .arg("/FI")
            .arg(format!("PID eq {pid}"))
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&out.stdout).to_lowercase();
        Some(!text.contains("no tasks"))
    }

    #[cfg(not(windows))]
    fn process_is_alive(pid: u32) -> Option<bool> {
        Some(std::path::Path::new(&format!("/proc/{pid}")).exists())
    }

    #[test]
    fn arg_template_never_contains_raw_secrets() {
        let config = TunnelConfig {
            tunnel_id: "t-1".to_string(),
            profile_name: "default".to_string(),
            tunnel_client_path: None,
            mcp_endpoint: "http://127.0.0.1:39871/mcp".to_string(),
        };
        let args = build_run_args(&config);
        let joined = args.join(" ");
        assert!(joined.contains("run"));
        assert!(joined.contains("--tunnel-id t-1"));
        assert!(joined.contains("--mcp-endpoint"));
        assert!(
            !joined.contains("sk-"),
            "arg template must never carry a key"
        );
        assert!(
            !args.iter().any(|a| a.contains(API_KEY_ENV_VAR)),
            "the env var name must not appear as an argument"
        );
    }

    #[test]
    fn start_then_stop_fake_client_reaches_connected() {
        let root = temp_dir("start-stop");
        let client_dir = root.join("client");
        fs::create_dir_all(&client_dir).unwrap();
        let manager = fake_manager(&root, &client_dir, "sk-test-key");

        let status = manager.start().expect("start should succeed");
        assert!(status.running, "tunnel should be running");
        assert!(status.configured);
        assert!(status.client_found);

        // The fake client prints "Secure MCP Tunnel connected" then loops.
        wait_until("connected marker", || manager.status().connected);
        let status = manager.status();
        assert!(status.connected, "connected heuristic should flip");

        // Log tail holds the connected marker, sanitized.
        assert!(
            status.log_tail.iter().any(|l| l.contains("connected")),
            "log should contain the marker: {:?}",
            status.log_tail
        );
        // The sanitizer must have stripped the key from any captured line.
        assert!(
            status.log_tail.iter().all(|l| !l.contains("sk-test-key")),
            "log must not contain the API key"
        );

        manager.stop().expect("stop should succeed");
        let status = manager.status();
        assert!(!status.running);
        assert!(!status.connected);
        assert!(status.log_tail.iter().any(|l| l.contains("stopped")));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn stop_reaps_the_child_process() {
        let root = temp_dir("reap");
        let client_dir = root.join("client");
        fs::create_dir_all(&client_dir).unwrap();
        let manager = fake_manager(&root, &client_dir, "sk-test-key");

        manager.start().expect("start");
        // Grab the pid before stop.
        let pid = {
            let child = manager.inner.child.lock().unwrap();
            child.as_ref().expect("child stored").id()
        };
        assert_eq!(process_is_alive(pid), Some(true), "client should be alive");

        manager.stop().expect("stop");
        assert_eq!(
            process_is_alive(pid),
            Some(false),
            "client must be dead (no orphan)"
        );
        assert!(
            manager.inner.child.lock().unwrap().is_none(),
            "child slot should be empty after stop"
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn stop_is_idempotent_when_not_running() {
        let root = temp_dir("idem-stop");
        let manager = fake_manager(&root, &root, "sk-test-key");
        manager
            .stop()
            .expect("stop on a stopped manager is a no-op");
        manager.stop().expect("stop again");
        let status = manager.status();
        assert!(!status.running);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn start_requires_a_configured_tunnel_id() {
        let root = temp_dir("need-config");
        let manager = TunnelManager::with_credentials(
            &root.join("config"),
            &root.join("bin"),
            CredentialStore::memory(),
        );
        manager.set_api_key("sk-test-key", false).unwrap();
        // Config left at defaults (empty tunnel_id).
        let err = manager.start().expect_err("start must fail without config");
        assert!(err.contains("tunnel_id"), "error should explain: {err}");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn start_requires_a_client() {
        let root = temp_dir("need-client");
        let config_dir = root.join("config");
        fs::create_dir_all(&config_dir).unwrap();
        // No fake client anywhere; PATH ignored for the manager (we rely on the
        // configured path which is set to a missing file).
        let manager = TunnelManager::with_credentials(
            &config_dir,
            &root.join("bin"),
            CredentialStore::memory(),
        );
        let config = TunnelConfig {
            tunnel_id: "t-1".to_string(),
            profile_name: "default".to_string(),
            tunnel_client_path: Some(root.join("bin").join("tunnel-client.exe")),
            mcp_endpoint: "http://127.0.0.1:39871/mcp".to_string(),
        };
        manager.save_config(config).unwrap();
        manager.set_api_key("sk-test-key", false).unwrap();

        let err = manager
            .start()
            .expect_err("start must fail without a client");
        assert!(
            err.contains("Secure MCP Tunnel client was not found"),
            "error should match plan §40 copy: {err}"
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn start_requires_a_credential() {
        let root = temp_dir("need-cred");
        let client_dir = root.join("client");
        fs::create_dir_all(&client_dir).unwrap();
        let manager = fake_manager(&root, &client_dir, "sk-test-key");
        manager.clear_credential().unwrap();
        let err = manager.start().expect_err("start must fail without a key");
        assert!(err.contains("API key"), "error should explain: {err}");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn restart_starts_a_new_client_after_stop() {
        let root = temp_dir("restart");
        let client_dir = root.join("client");
        fs::create_dir_all(&client_dir).unwrap();
        let manager = fake_manager(&root, &client_dir, "sk-test-key");

        manager.start().expect("start");
        let first_pid = {
            let child = manager.inner.child.lock().unwrap();
            child.as_ref().unwrap().id()
        };
        manager.restart().expect("restart");
        let second_pid = {
            let child = manager.inner.child.lock().unwrap();
            child.as_ref().expect("new child stored").id()
        };
        assert_ne!(first_pid, second_pid, "restart must spawn a fresh process");
        assert!(manager.status().running);
        assert_eq!(
            process_is_alive(first_pid),
            Some(false),
            "old client reaped"
        );
        manager.stop().expect("stop");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn doctor_reports_and_sanitizes_output() {
        let root = temp_dir("doctor");
        let client_dir = root.join("client");
        fs::create_dir_all(&client_dir).unwrap();
        let manager = fake_manager(&root, &client_dir, "sk-test-key");
        let report = manager.doctor().expect("doctor runs");
        assert!(report.ok, "fake doctor passes: {report:?}");
        assert!(report.output.contains("Doctor check passed"));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn init_reports_prerequisites() {
        let root = temp_dir("init");
        let client_dir = root.join("client");
        fs::create_dir_all(&client_dir).unwrap();
        let manager = fake_manager(&root, &client_dir, "sk-test-key");
        let report = manager.init().expect("init");
        assert!(report.client_found);
        assert!(report.config_ok);
        assert!(report.credential_present);
        assert!(report.ready);

        manager.clear_credential().unwrap();
        let report = manager.init().expect("init after clearing credential");
        assert!(!report.credential_present);
        assert!(!report.ready);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn autostart_requires_credentials() {
        let root = temp_dir("autostart");
        let client_dir = root.join("client");
        fs::create_dir_all(&client_dir).unwrap();
        let manager = fake_manager(&root, &client_dir, "sk-test-key");
        manager.stop().expect("noop");

        // Without a credential the auto-start is a no-op (plan §56).
        manager.clear_credential().unwrap();
        let err = manager
            .try_autostart()
            .expect_err("must refuse without creds");
        assert!(err.contains("API key"));
        assert!(!manager.status().running);

        // With a credential it starts.
        manager.set_api_key("sk-test-key", true).unwrap();
        let status = manager.try_autostart().expect("starts when creds exist");
        assert!(status.running);
        manager.stop().expect("stop");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn log_tail_is_bounded() {
        let root = temp_dir("bounded");
        let client_dir = root.join("client");
        fs::create_dir_all(&client_dir).unwrap();
        let manager = fake_manager(&root, &client_dir, "sk-test-key");
        for i in 0..(MAX_LOG_LINES + 50) {
            manager.push_log_line(&format!("line {i}"));
        }
        let tail = manager.status().log_tail;
        assert_eq!(tail.len(), MAX_LOG_LINES, "tail must stay bounded");
        assert!(tail.first().unwrap().starts_with("line 50"));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn status_never_reports_running_for_a_dead_client() {
        let root = temp_dir("crash");
        let client_dir = root.join("client");
        fs::create_dir_all(&client_dir).unwrap();
        let manager = fake_manager(&root, &client_dir, "sk-test-key");
        manager.start().expect("start");

        // Force the child to die behind our back (simulated crash).
        {
            let mut child = manager.inner.child.lock().unwrap();
            let c = child.as_mut().unwrap();
            let _ = c.kill();
            let _ = c.wait();
        }
        wait_until("crash reflected", || !manager.status().running);
        let status = manager.status();
        assert!(!status.running);
        assert!(!status.connected);
        assert!(status
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("unexpectedly"));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn connected_marker_emitted_at_startup_is_preserved() {
        let root = temp_dir("startup-marker");
        let client_dir = root.join("client");
        fs::create_dir_all(&client_dir).unwrap();
        let manager = fake_manager(&root, &client_dir, "sk-test-key");

        let status = manager.start().expect("start");
        assert!(status.running);

        // The fake client prints the marker as its FIRST output line, i.e.
        // effectively at startup. The reader threads must not lose it to the
        // start() flags assignment.
        wait_until("connected marker", || manager.status().connected);

        // Once set, `connected` must stay true (never overwritten back to false).
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            let status = manager.status();
            assert!(status.running, "tunnel must stay running");
            assert!(status.connected, "connected must stay true once set");
            thread::sleep(Duration::from_millis(20));
        }

        manager.stop().expect("stop");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn connected_marker_is_ignored_while_stopped() {
        let root = temp_dir("marker-while-stopped");
        let client_dir = root.join("client");
        fs::create_dir_all(&client_dir).unwrap();
        let manager = fake_manager(&root, &client_dir, "sk-test-key");

        // No tunnel running: doctor-like output or stale lines containing the
        // marker must not flip `connected`.
        manager.push_log_line("Secure MCP Tunnel connected");
        manager.push_log_line("tunnel ready");
        manager.push_log_line("session ready");
        let status = manager.status();
        assert!(!status.running);
        assert!(!status.connected, "markers must be ignored while stopped");

        // Same after a start/stop cycle: a stale buffered marker arriving after
        // stop() must not re-flip `connected`.
        manager.start().expect("start");
        wait_until("connected marker", || manager.status().connected);
        manager.stop().expect("stop");
        manager.push_log_line("Secure MCP Tunnel connected");
        let status = manager.status();
        assert!(!status.running);
        assert!(!status.connected, "stale marker must not set connected");
        fs::remove_dir_all(&root).ok();
    }
}
