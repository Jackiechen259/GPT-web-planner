//! Shared test helpers for the tunnel module (compiled only under `#[cfg(test)]`).
//!
//! `write_fake_client` creates a fake `tunnel-client` script that the discovery
//! and lifecycle tests drive in place of the real (absent) OpenAI binary. The
//! fake is a `.cmd` batch file on Windows and a shell script elsewhere, so
//! discovery can spawn it directly via `std::process::Command`.

#![cfg(test)]

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Writes a fake `tunnel-client` into `dir` and returns its path.
///
/// * `--version` / `--help` exit 0 (satisfies plan §40 validation).
/// * `doctor` prints "Doctor check passed." and exits 0.
/// * `run` prints a connected marker then loops until killed (the lifecycle
///   tests rely on the kill reaping the whole cmd.exe tree — no orphans).
/// * With `mode == "fail"` every command exits 1 and prints a secret-bearing
///   error line (exercises sanitization).
pub fn write_fake_client(dir: &Path, mode: &str) -> PathBuf {
    fs::create_dir_all(dir).expect("create fake client dir");
    let path = dir.join("tunnel-client.cmd");
    let _ = fs::remove_file(&path);
    // NB: cmd.exe cannot `goto` a label declared INSIDE a parenthesised `if`
    // block, so each branch is a top-level label reached by `goto`.
    let body = if mode == "fail" {
        r#"@echo off
if "%1"=="--version" goto :version
echo Error: provider rejected api_key=sk-abc123DEF456
exit /b 1

:version
echo tunnel-client 0.1.0 (fake)
exit /b 0
"#
    } else {
        r#"@echo off
if "%1"=="--version" goto :version
if "%1"=="--help" goto :help
if "%1"=="doctor" goto :doctor
if "%1"=="run" goto :run
echo Unknown command: %1
exit /b 1

:version
echo tunnel-client 0.1.0 (fake)
exit /b 0

:help
echo Usage: tunnel-client [run^|doctor]
exit /b 0

:doctor
echo Doctor check passed.
exit /b 0

:run
echo Secure MCP Tunnel connected
echo tunnel_id=fake-tunnel ready
:loop
ping 127.0.0.1 -n 2 > nul
goto loop
"#
    };
    fs::write(&path, body).expect("write fake client");
    path
}

/// A unique, cleaned temp directory for one test (deleted by the test itself).
pub fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "repobridge-tunnel-test-{tag}-{}-{}",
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
