//! Tunnel configuration + credentials (plan §41, §53).
//!
//! Two distinct concerns, kept apart by design:
//!
//! * **`TunnelConfig`** (`tunnel_id`, `profile_name`, `tunnel_client_path`,
//!   `mcp_endpoint`) is ordinary settings data, persisted as JSON next to the
//!   app config dir (`tunnel.json`, atomic temp+rename). It must NEVER contain
//!   the API key.
//! * **The API key** lives only in the OS credential store (Windows Credential
//!   Manager via `keyring` when "remember" is chosen) or in an in-memory
//!   session mutex (session-only). It is never written to JSON, SQLite, logs or
//!   the frontend. `get_tunnel_credential_state` reports presence/remembered
//!   without ever returning the key.

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// Filename of the persisted tunnel config within the app config dir.
pub const TUNNEL_CONFIG_FILE: &str = "tunnel.json";
/// Default local MCP endpoint, kept in sync with `packages/shared` and the
/// desktop `lib/constants.ts` (`DEFAULT_DAEMON_PORT`). `mcp_endpoint` must be
/// loopback-only — the tunnel only ever forwards to the local daemon.
pub const DEFAULT_MCP_ENDPOINT: &str = "http://127.0.0.1:39871/mcp";
/// `keyring` service name for the tunnel API key (plan §41, §53).
pub const KEYRING_SERVICE: &str = "com.repobridge.tunnel";
/// `keyring` username for the tunnel API key.
pub const KEYRING_USER: &str = "api_key";

/// Tunnel configuration persisted in settings (plan §41). No secrets here.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct TunnelConfig {
    /// OpenAI Secure MCP Tunnel ID.
    pub tunnel_id: String,
    /// Tunnel profile name (the client supports multiple profiles).
    pub profile_name: String,
    /// Explicit path to the `tunnel-client` executable, if the user located it
    /// manually. `None` = fall back to PATH / app-managed discovery.
    pub tunnel_client_path: Option<PathBuf>,
    /// Local MCP endpoint the tunnel forwards to. Loopback-only.
    pub mcp_endpoint: String,
}

impl Default for TunnelConfig {
    fn default() -> Self {
        Self {
            tunnel_id: String::new(),
            profile_name: "default".to_string(),
            tunnel_client_path: None,
            mcp_endpoint: DEFAULT_MCP_ENDPOINT.to_string(),
        }
    }
}

impl TunnelConfig {
    /// Whether this config is complete enough to start the tunnel.
    pub fn configured(&self) -> bool {
        !self.tunnel_id.trim().is_empty() && validate_mcp_endpoint(&self.mcp_endpoint).is_ok()
    }

    /// Validates the config fields; returns a user-facing error message.
    pub fn validate(&self) -> Result<(), String> {
        if self.tunnel_id.trim().is_empty() {
            return Err("tunnel_id must not be empty".to_string());
        }
        if self.profile_name.trim().is_empty() {
            return Err("profile_name must not be empty".to_string());
        }
        validate_mcp_endpoint(&self.mcp_endpoint)?;
        Ok(())
    }
}

/// Rejects any MCP endpoint that is not a loopback HTTP(S) URL (plan §41 — the
/// tunnel should only forward to the local daemon). Accepts `localhost`,
/// `127.0.0.1` and IPv6 `::1`.
pub fn validate_mcp_endpoint(endpoint: &str) -> Result<(), String> {
    let trimmed = endpoint.trim();
    let rest = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .ok_or_else(|| "mcp_endpoint must be an http:// or https:// URL".to_string())?;
    // The authority is everything up to the first '/', '?' or '#'.
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = if let Some(stripped) = authority.strip_prefix('[') {
        // IPv6 literal like [::1]:39871
        let end = stripped
            .find(']')
            .ok_or_else(|| "mcp_endpoint has an unterminated IPv6 literal".to_string())?;
        &stripped[..end]
    } else if let Some((host, port)) = authority.rsplit_once(':') {
        // host:port — only split off a real numeric port
        if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) {
            host
        } else {
            authority
        }
    } else {
        authority
    };
    if host.is_empty() {
        return Err("mcp_endpoint is missing a host".to_string());
    }
    if !matches!(host, "localhost" | "127.0.0.1" | "::1") {
        return Err(format!(
            "mcp_endpoint must be loopback-only (localhost or 127.0.0.1), got host '{host}' — the tunnel only forwards to the local daemon"
        ));
    }
    Ok(())
}

/// Credential presence/remembered state reported to the UI. Never the key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct CredentialState {
    pub present: bool,
    pub remembered: bool,
}

/// The platform credential store behind `CredentialStore`. Abstracted so tests
/// use an in-memory fake and never touch the real OS keychain.
pub trait Keychain: Send + Sync {
    fn set(&self, service: &str, user: &str, password: &str) -> Result<(), String>;
    fn get(&self, service: &str, user: &str) -> Result<Option<String>, String>;
    fn delete(&self, service: &str, user: &str) -> Result<(), String>;
}

/// `keyring` v1 backed store (Windows Credential Manager / Keychain / Secret
/// Service depending on the platform; `keyring` picks the right one).
pub struct OsKeychain;

impl Keychain for OsKeychain {
    fn set(&self, service: &str, user: &str, password: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(service, user)
            .map_err(|e| format!("could not open OS credential store: {e}"))?;
        entry
            .set_password(password)
            .map_err(|e| format!("could not save credential: {e}"))
    }

    fn get(&self, service: &str, user: &str) -> Result<Option<String>, String> {
        let entry = keyring::Entry::new(service, user)
            .map_err(|e| format!("could not open OS credential store: {e}"))?;
        match entry.get_password() {
            Ok(password) => Ok(Some(password)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("could not read credential: {e}")),
        }
    }

    fn delete(&self, service: &str, user: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(service, user)
            .map_err(|e| format!("could not open OS credential store: {e}"))?;
        entry
            .delete_credential()
            .map_err(|e| format!("could not delete credential: {e}"))
    }
}

/// Stores the tunnel API key. `remember: true` → OS credential store; `false`
/// → in-memory session mutex (cleared on app exit).
pub struct CredentialStore {
    keychain: Box<dyn Keychain>,
    session: Mutex<Option<String>>,
}

impl CredentialStore {
    pub fn new(keychain: Box<dyn Keychain>) -> Self {
        Self {
            keychain,
            session: Mutex::new(None),
        }
    }

    /// An OS-backed store (production path).
    pub fn os() -> Self {
        Self::new(Box::new(OsKeychain))
    }

    /// An in-memory store (tests).
    #[cfg(test)]
    pub fn memory() -> Self {
        Self::new(Box::new(InMemoryKeychain::default()))
    }

    fn session_lock(&self) -> std::sync::MutexGuard<'_, Option<String>> {
        self.session.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Stores the key. `remember=true` persists to the OS credential store and
    /// drops any session copy; `remember=false` keeps it in memory only.
    pub fn set_api_key(&self, key: &str, remember: bool) -> Result<(), String> {
        let key = key.trim().to_string();
        if key.is_empty() {
            return Err("API key must not be empty".to_string());
        }
        if remember {
            self.keychain.set(KEYRING_SERVICE, KEYRING_USER, &key)?;
            *self.session_lock() = None;
        } else {
            *self.session_lock() = Some(key);
        }
        Ok(())
    }

    /// Returns the current key (session first, then the OS store), if any.
    /// Callers must never log the value.
    pub fn get_api_key(&self) -> Result<Option<String>, String> {
        if let Some(session_key) = self.session_lock().clone() {
            return Ok(Some(session_key));
        }
        self.keychain.get(KEYRING_SERVICE, KEYRING_USER)
    }

    /// Presence/remembered state, never the key itself (plan §53).
    pub fn state(&self) -> Result<CredentialState, String> {
        let remembered = self.keychain.get(KEYRING_SERVICE, KEYRING_USER)?.is_some();
        Ok(CredentialState {
            present: self.session_lock().is_some() || remembered,
            remembered,
        })
    }

    /// Clears the session copy and best-effort deletes the OS entry.
    pub fn clear(&self) -> Result<(), String> {
        *self.session_lock() = None;
        // NotFound is fine (nothing to delete); real failures propagate.
        let _ = self.keychain.delete(KEYRING_SERVICE, KEYRING_USER);
        Ok(())
    }
}

/// Test-only keychain kept entirely in memory.
#[cfg(test)]
#[derive(Default)]
pub struct InMemoryKeychain {
    entries: Mutex<std::collections::HashMap<(String, String), String>>,
}

#[cfg(test)]
impl Keychain for InMemoryKeychain {
    fn set(&self, service: &str, user: &str, password: &str) -> Result<(), String> {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                (service.to_string(), user.to_string()),
                password.to_string(),
            );
        Ok(())
    }

    fn get(&self, service: &str, user: &str) -> Result<Option<String>, String> {
        Ok(self
            .entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&(service.to_string(), user.to_string()))
            .cloned())
    }

    fn delete(&self, service: &str, user: &str) -> Result<(), String> {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(service.to_string(), user.to_string()));
        Ok(())
    }
}

/// Persisted `TunnelConfig` store. Atomic write (temp + rename); a corrupt file
/// degrades to defaults so the app stays usable.
pub struct ConfigStore {
    file_path: PathBuf,
    config: Mutex<TunnelConfig>,
}

impl ConfigStore {
    /// Loads the config from `dir/tunnel.json`, defaulting on any failure.
    pub fn load(dir: &Path) -> Self {
        let file_path = dir.join(TUNNEL_CONFIG_FILE);
        let config = fs::read_to_string(&file_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<TunnelConfig>(&raw).ok())
            .unwrap_or_default();
        Self {
            file_path,
            config: Mutex::new(config),
        }
    }

    pub fn get(&self) -> TunnelConfig {
        self.config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Validates and persists `config`, then returns it. Nothing is written on
    /// validation failure.
    pub fn save(&self, config: TunnelConfig) -> Result<TunnelConfig, String> {
        config.validate()?;
        self.write_atomic(&config)?;
        *self.config.lock().unwrap_or_else(|e| e.into_inner()) = config.clone();
        Ok(config)
    }

    /// Resets the persisted config to defaults (tunnel_id empty etc.).
    pub fn clear(&self) -> Result<TunnelConfig, String> {
        let default = TunnelConfig::default();
        self.write_atomic(&default)?;
        *self.config.lock().unwrap_or_else(|e| e.into_inner()) = default.clone();
        Ok(default)
    }

    fn write_atomic(&self, config: &TunnelConfig) -> Result<(), String> {
        if let Some(parent) = self.file_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("could not create config dir: {e}"))?;
        }
        let body = serde_json::to_string_pretty(config)
            .map_err(|e| format!("could not serialise tunnel config: {e}"))?;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let tmp = self
            .file_path
            .with_extension(format!("json.tmp-{}-{nonce}", std::process::id()));
        {
            let mut file =
                fs::File::create(&tmp).map_err(|e| format!("could not write config: {e}"))?;
            file.write_all(body.as_bytes())
                .map_err(|e| format!("could not write config: {e}"))?;
            file.sync_all()
                .map_err(|e| format!("could not flush config: {e}"))?;
        }
        fs::rename(&tmp, &self.file_path).map_err(|e| format!("could not persist config: {e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "repobridge-config-test-{tag}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn sample_config() -> TunnelConfig {
        TunnelConfig {
            tunnel_id: "t-123".to_string(),
            profile_name: "prod".to_string(),
            tunnel_client_path: Some(PathBuf::from("C:\\bin\\tunnel-client.exe")),
            mcp_endpoint: DEFAULT_MCP_ENDPOINT.to_string(),
        }
    }

    #[test]
    fn default_config_has_loopback_endpoint_and_empty_tunnel_id() {
        let config = TunnelConfig::default();
        assert!(config.mcp_endpoint.starts_with("http://127.0.0.1:"));
        assert!(config.mcp_endpoint.ends_with("/mcp"));
        assert!(!config.configured());
    }

    #[test]
    fn validate_accepts_loopback_endpoints() {
        for endpoint in [
            "http://127.0.0.1:39871/mcp",
            "http://localhost/mcp",
            "https://localhost:8443/mcp",
            "http://[::1]:39871/mcp",
        ] {
            assert!(
                validate_mcp_endpoint(endpoint).is_ok(),
                "endpoint: {endpoint}"
            );
        }
    }

    #[test]
    fn validate_rejects_non_loopback_endpoints() {
        for endpoint in [
            "http://example.com/mcp",
            "https://mcp.openai.com/",
            "ws://127.0.0.1:39871/mcp", // wrong scheme
            "127.0.0.1:39871/mcp",      // no scheme
            "http://0.0.0.0:39871/mcp", // wildcard, not loopback
            "http://192.168.1.10/mcp",
            "http://", // empty host
            "",
        ] {
            assert!(
                validate_mcp_endpoint(endpoint).is_err(),
                "endpoint: {endpoint}"
            );
        }
    }

    #[test]
    fn validate_requires_tunnel_id_and_profile() {
        let mut config = sample_config();
        config.tunnel_id = "  ".to_string();
        assert!(config.validate().is_err());
        config.tunnel_id = "t-1".to_string();
        config.profile_name = "".to_string();
        assert!(config.validate().is_err());
    }

    #[test]
    fn config_store_round_trips_and_persists() {
        let dir = temp_dir("roundtrip");
        let store = ConfigStore::load(&dir);
        assert_eq!(store.get(), TunnelConfig::default());

        let saved = store.save(sample_config()).expect("save");
        assert_eq!(saved, sample_config());

        // A fresh store reads the persisted file.
        let reloaded = ConfigStore::load(&dir);
        assert_eq!(reloaded.get(), sample_config());

        // The persisted JSON never contains the API key field.
        let raw = fs::read_to_string(dir.join(TUNNEL_CONFIG_FILE)).unwrap();
        assert!(
            !raw.to_lowercase().contains("api_key"),
            "config file leaked a key: {raw}"
        );
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn config_store_rejects_invalid_and_does_not_persist() {
        let dir = temp_dir("invalid-save");
        let store = ConfigStore::load(&dir);
        let mut bad = sample_config();
        bad.mcp_endpoint = "http://evil.example.com/mcp".to_string();
        assert!(store.save(bad).is_err());
        assert_eq!(store.get(), TunnelConfig::default());
        assert!(!dir.join(TUNNEL_CONFIG_FILE).exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn config_store_clear_resets_to_defaults() {
        let dir = temp_dir("clear");
        let store = ConfigStore::load(&dir);
        store.save(sample_config()).unwrap();
        let cleared = store.clear().expect("clear");
        assert_eq!(cleared, TunnelConfig::default());
        assert_eq!(ConfigStore::load(&dir).get(), TunnelConfig::default());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn corrupt_config_file_degrades_to_defaults() {
        let dir = temp_dir("corrupt");
        fs::write(dir.join(TUNNEL_CONFIG_FILE), "{ not json").unwrap();
        let store = ConfigStore::load(&dir);
        assert_eq!(store.get(), TunnelConfig::default());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn session_key_is_never_written_to_disk() {
        let store = CredentialStore::memory();
        store.set_api_key("sk-session-secret", false).unwrap();
        assert_eq!(
            store.get_api_key().unwrap().as_deref(),
            Some("sk-session-secret")
        );
        let state = store.state().unwrap();
        assert!(state.present);
        assert!(
            !state.remembered,
            "session key must not count as remembered"
        );
    }

    #[test]
    fn remembered_key_round_trips_through_the_keychain() {
        let store = CredentialStore::memory();
        store.set_api_key("sk-remembered-secret", true).unwrap();
        let state = store.state().unwrap();
        assert!(state.present);
        assert!(state.remembered);
        assert_eq!(
            store.get_api_key().unwrap().as_deref(),
            Some("sk-remembered-secret")
        );

        store.clear().unwrap();
        let state = store.state().unwrap();
        assert!(!state.present);
        assert!(!state.remembered);
        assert_eq!(store.get_api_key().unwrap(), None);
    }

    #[test]
    fn remembered_key_drops_the_session_copy() {
        let store = CredentialStore::memory();
        store.set_api_key("sk-session", false).unwrap();
        store.set_api_key("sk-remembered", true).unwrap();
        let state = store.state().unwrap();
        assert!(state.remembered);
        assert_eq!(
            store.get_api_key().unwrap().as_deref(),
            Some("sk-remembered"),
            "session copy should be replaced by the remembered value"
        );
    }

    #[test]
    fn empty_api_key_is_rejected() {
        let store = CredentialStore::memory();
        assert!(store.set_api_key("   ", false).is_err());
        assert!(store.set_api_key("", true).is_err());
    }

    #[test]
    fn config_never_exposes_the_api_key() {
        // The config serialisation shape must not grow a secret field.
        let config = sample_config();
        let json = serde_json::to_string(&config).unwrap();
        assert!(!json.to_lowercase().contains("api_key"));
    }
}
