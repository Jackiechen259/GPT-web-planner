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
            StatusEvent::Stopped => DaemonStatus::stopped(),
        }
    }
}

/// A state change applied to the daemon status (pure data, no I/O).
#[derive(Debug, Clone)]
pub enum StatusEvent {
    Spawned { pid: u32, port: u16 },
    HealthOk,
    HealthFailed(String),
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

    pub fn status(&self) -> DaemonStatus {
        self.status
            .lock()
            .expect("daemon status mutex poisoned")
            .clone()
    }

    pub fn has_child(&self) -> bool {
        self.child
            .lock()
            .expect("daemon child mutex poisoned")
            .is_some()
    }

    pub fn store_child(&self, child: Child) {
        *self.child.lock().expect("daemon child mutex poisoned") = Some(child);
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
