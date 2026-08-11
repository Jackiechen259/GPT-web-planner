use serde::Serialize;
use std::process::Child;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// Lifecycle state of the RepoBridge daemon, reported to the frontend.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DaemonState {
    Stopped,
    Starting,
    Running,
    Failed,
}

/// Observable status of the daemon, returned by the `daemon_status` command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DaemonStatus {
    pub state: DaemonState,
    pub pid: Option<u32>,
    pub port: Option<u16>,
    /// Unix epoch milliseconds of the last successful health check.
    pub health_at: Option<u64>,
    pub error: Option<String>,
}

impl DaemonStatus {
    pub fn stopped() -> Self {
        Self {
            state: DaemonState::Stopped,
            pid: None,
            port: None,
            health_at: None,
            error: None,
        }
    }

    /// Applies a pure state transition. Kept free of any process I/O so the
    /// lifecycle logic is unit-testable without spawning anything.
    pub fn transition(&self, event: StatusEvent) -> Self {
        match event {
            StatusEvent::Spawned { pid, port } => DaemonStatus {
                state: DaemonState::Starting,
                pid: Some(pid),
                port: Some(port),
                health_at: None,
                error: None,
            },
            StatusEvent::HealthOk => DaemonStatus {
                state: DaemonState::Running,
                error: None,
                health_at: Some(now_millis()),
                ..self.clone()
            },
            StatusEvent::HealthFailed(error) => DaemonStatus {
                state: DaemonState::Failed,
                pid: None,
                port: None,
                health_at: None,
                error: Some(error),
            },
            // A daemon that exits on its own (crash) is indistinguishable from
            // a health failure at the status level, so it maps to the same
            // Failed shape.
            StatusEvent::Crashed(error) => DaemonStatus {
                state: DaemonState::Failed,
                pid: None,
                port: None,
                health_at: None,
                error: Some(error),
            },
            StatusEvent::Stopped => DaemonStatus::stopped(),
        }
    }
}

/// A state change applied to the daemon status (pure data, no I/O).
#[derive(Debug, Clone)]
pub enum StatusEvent {
    Spawned {
        pid: u32,
        port: u16,
    },
    HealthOk,
    HealthFailed(String),
    /// The daemon process exited on its own (crashed) while we owned it.
    Crashed(String),
    Stopped,
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Process-manager state owned by the Tauri host. The `Child` handle lets the
/// host own the daemon's lifecycle: it is stored here so it can be killed on
/// `stop_daemon` and on app exit (no zombie daemons).
pub struct DaemonManager {
    child: Mutex<Option<Child>>,
    status: Mutex<DaemonStatus>,
}

impl Default for DaemonManager {
    fn default() -> Self {
        Self {
            child: Mutex::new(None),
            status: Mutex::new(DaemonStatus::stopped()),
        }
    }
}

impl DaemonManager {
    /// Transitions the observable status (locked).
    pub fn apply(&self, event: StatusEvent) {
        let mut status = self.status.lock().expect("daemon status mutex poisoned");
        let next = status.transition(event);
        *status = next;
    }

    /// Returns the observable status. If the daemon child has exited on its
    /// own (crashed) it is reaped here, so `daemon_status` never reports a
    /// stale `Running` for a dead process.
    pub fn status(&self) -> DaemonStatus {
        self.reap_if_exited();
        self.status
            .lock()
            .expect("daemon status mutex poisoned")
            .clone()
    }

    /// Reaps a stored child whose process has already exited and reflects the
    /// crash in the status. No-op while the process is alive or the slot is
    /// empty. Lock order is child → status, matching `apply_health_result`.
    fn reap_if_exited(&self) {
        let mut child = self.child.lock().expect("daemon child mutex poisoned");
        let exited = child
            .as_mut()
            .is_some_and(|c| c.try_wait().ok().flatten().is_some());
        if exited {
            let pid = child.as_ref().map(Child::id);
            child.take();
            drop(child);
            let mut status = self.status.lock().expect("daemon status mutex poisoned");
            let next = status.transition(StatusEvent::Crashed(format!(
                "daemon exited unexpectedly{}",
                pid.map(|p| format!(" (pid {p})")).unwrap_or_default()
            )));
            *status = next;
        }
    }

    /// Applies the outcome of a background health poll, but only if the
    /// manager still owns the daemon child. A user-initiated stop that ran
    /// while the poll was in flight takes the child first, so a late `Ok` or
    /// `Err` cannot overwrite the `Stopped` state with a stale status. The
    /// child lock is held across the check and the transition, making the
    /// decision atomic with respect to `take_child`/`stop_daemon`. On failure
    /// the owned child is killed before `HealthFailed` is applied. Returns
    /// `true` when an event was applied.
    pub fn apply_health_result(&self, result: Result<(), String>) -> bool {
        let mut child = self.child.lock().expect("daemon child mutex poisoned");
        if child.is_none() {
            return false;
        }
        if result.is_err() {
            if let Some(mut owned) = child.take() {
                let _ = owned.kill();
                let _ = owned.wait();
            }
        }
        let event = match result {
            Ok(()) => StatusEvent::HealthOk,
            Err(error) => StatusEvent::HealthFailed(error),
        };
        let mut status = self.status.lock().expect("daemon status mutex poisoned");
        let next = status.transition(event);
        *status = next;
        true
    }

    /// Serializes the start path: the live-check, spawn and store all happen
    /// while holding the child mutex, so two concurrent `start_daemon`
    /// invocations (e.g. React StrictMode double-effect in dev) cannot both
    /// spawn. Returns `Ok(None)` when a live daemon already owns the slot (the
    /// caller should no-op). A stored child whose process has exited (crashed)
    /// is reaped first, so a fresh start is allowed and a dead handle can never
    /// replace a live child. The spawned child is stored exactly once, under
    /// the same lock that checked the slot. `spawn` must produce the `Child`
    /// and an arbitrary value; the child's pid is returned to the caller.
    pub fn spawn_if_idle<T>(
        &self,
        spawn: impl FnOnce() -> Result<(Child, T), String>,
    ) -> Result<Option<(u32, T)>, String> {
        let mut child = self.child.lock().expect("daemon child mutex poisoned");
        let live = child
            .as_mut()
            .is_some_and(|c| c.try_wait().ok().flatten().is_none());
        if live {
            return Ok(None);
        }
        child.take(); // reap a crashed child (no-op when the slot was empty)
        let (spawned, value) = spawn()?;
        let pid = spawned.id();
        *child = Some(spawned);
        Ok(Some((pid, value)))
    }

    /// Takes the stored child handle, clearing it. Returns `None` if the
    /// daemon is not running (idempotent).
    pub fn take_child(&self) -> Option<Child> {
        self.child
            .lock()
            .expect("daemon child mutex poisoned")
            .take()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    /// Env marker that switches the sentinel tests below into "spawned child"
    /// mode. Kept out of the normal `cargo test` run (no args collision with
    /// the libtest harness).
    const TEST_CHILD_ENV: &str = "REPOBRIDGE_TEST_CHILD";

    /// Spawns a copy of the test binary that runs only the `sleep_sentinel`
    /// test — a live `Child` whose process stays alive until the test kills it.
    fn spawn_live_child() -> Child {
        let exe = std::env::current_exe().expect("test binary path");
        Command::new(exe)
            .arg("sleep_sentinel")
            .env(TEST_CHILD_ENV, "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn self child")
    }

    /// Spawns a copy of the test binary that runs only the `exited_child_sentinel`
    /// test and returns a `Child` whose process has already exited — a "crashed"
    /// daemon handle. Waiting for exit keeps `try_wait()` deterministic.
    fn spawn_exited_child() -> Child {
        let exe = std::env::current_exe().expect("test binary path");
        let mut child = Command::new(exe)
            .arg("exited_child_sentinel")
            .env(TEST_CHILD_ENV, "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn self child");
        let deadline = Instant::now() + Duration::from_secs(5);
        while child.try_wait().ok().flatten().is_none() {
            assert!(
                Instant::now() < deadline,
                "sentinel child did not exit in time"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        child
    }

    /// Sentinel test: blocks only when spawned as a live child.
    #[test]
    fn sleep_sentinel() {
        if std::env::var(TEST_CHILD_ENV).is_ok() {
            std::thread::sleep(Duration::from_secs(60));
        }
    }

    /// Sentinel test: used as the short-lived body of `spawn_exited_child`.
    /// Under the normal harness this is a trivial no-op pass.
    #[test]
    fn exited_child_sentinel() {}

    /// Kills and reaps the stored child (test cleanup for live sentinels).
    fn kill_stored(manager: &DaemonManager) {
        if let Some(mut child) = manager.take_child() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    #[test]
    fn health_result_does_not_overwrite_a_stop() {
        let manager = DaemonManager::default();
        manager.apply(StatusEvent::Spawned {
            pid: 42,
            port: 38002,
        });
        manager.apply(StatusEvent::Stopped);

        // The health thread finishes after the user stopped: the child slot is
        // empty, so a late Ok/Err must be ignored and Stopped preserved.
        assert!(!manager.apply_health_result(Ok(())));
        assert!(!manager.apply_health_result(Err("late failure".to_string())));
        assert_eq!(manager.status(), DaemonStatus::stopped());
    }

    #[test]
    fn health_result_marks_running_when_child_is_still_owned() {
        let manager = DaemonManager::default();
        let child = spawn_live_child();
        let pid = child.id();
        assert!(manager.spawn_if_idle(|| Ok((child, ()))).unwrap().is_some());
        manager.apply(StatusEvent::Spawned { pid, port: 38003 });

        assert!(manager.apply_health_result(Ok(())));
        let status = manager.status();
        assert_eq!(status.state, DaemonState::Running);
        assert!(status.health_at.is_some());
        assert_eq!(status.pid, Some(pid));

        kill_stored(&manager);
    }

    #[test]
    fn health_result_failure_kills_owned_child_and_marks_failed() {
        let manager = DaemonManager::default();
        let child = spawn_live_child();
        let pid = child.id();
        assert!(manager.spawn_if_idle(|| Ok((child, ()))).unwrap().is_some());
        manager.apply(StatusEvent::Spawned { pid, port: 38004 });

        assert!(manager.apply_health_result(Err("health timeout".to_string())));
        assert!(
            manager.take_child().is_none(),
            "failed child should have been killed and taken"
        );
        let status = manager.status();
        assert_eq!(status.state, DaemonState::Failed);
        assert_eq!(status.error.as_deref(), Some("health timeout"));
        assert_eq!(status.pid, None);
    }

    #[test]
    fn second_start_noops_while_one_is_in_flight() {
        let manager = DaemonManager::default();
        let first = spawn_live_child();
        let first_pid = first.id();
        assert_eq!(
            manager.spawn_if_idle(|| Ok((first, ()))).unwrap(),
            Some((first_pid, ()))
        );

        // A second concurrent start must not run its spawn closure.
        let second: Result<Option<(u32, ())>, String> = manager.spawn_if_idle(|| {
            panic!("second start must not spawn while a daemon is owned");
        });
        assert_eq!(second, Ok(None));

        // The stored child is still the first (live) one.
        let mut stored = manager.take_child().expect("first child still stored");
        assert_eq!(stored.id(), first_pid);
        let _ = stored.kill();
        let _ = stored.wait();
    }

    #[test]
    fn start_reaps_a_crashed_child_before_spawning_again() {
        let manager = DaemonManager::default();
        assert!(manager
            .spawn_if_idle(|| Ok((spawn_exited_child(), ())))
            .unwrap()
            .is_some());

        let fresh = spawn_exited_child();
        let fresh_pid = fresh.id();
        assert_eq!(
            manager.spawn_if_idle(|| Ok((fresh, ()))).unwrap(),
            Some((fresh_pid, ()))
        );
        assert_eq!(manager.take_child().map(|c| c.id()), Some(fresh_pid));
    }

    #[test]
    fn status_reaps_a_crashed_daemon() {
        let manager = DaemonManager::default();
        let child = spawn_exited_child();
        let pid = child.id();
        assert!(manager.spawn_if_idle(|| Ok((child, ()))).unwrap().is_some());
        manager.apply(StatusEvent::Spawned { pid, port: 38005 });

        let status = manager.status();
        assert_eq!(status.state, DaemonState::Failed);
        assert!(status
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("unexpectedly"));
        assert_eq!(status.pid, None);
        assert!(
            manager.take_child().is_none(),
            "crashed child should have been reaped"
        );

        // Subsequent reads are stable (the crash is reflected once).
        assert_eq!(manager.status(), status);
    }
}
