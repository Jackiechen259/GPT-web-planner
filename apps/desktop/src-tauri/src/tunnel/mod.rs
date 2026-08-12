//! Secure MCP Tunnel integration (plan §39–§42, Phase 9).
//!
//! RepoBridge does NOT implement the tunnel protocol — it discovers, configures
//! and supervises OpenAI's official `tunnel-client`, which connects outbound to
//! OpenAI and forwards MCP requests to the local RepoBridge daemon. The actual
//! end-to-end connection requires a real OpenAI tunnel + account and is
//! validated manually in a later phase; this module delivers discovery,
//! credential-safe configuration, lifecycle (init/doctor/run/stop/restart),
//! diagnostics, and the state that the Connection page + setup wizard render.
//!
//! ## Documented `tunnel-client` CLI assumption
//!
//! The official binary is NOT present on this machine and must not be
//! downloaded (plan §40). Every flag this module passes to the client is a
//! **documented assumption** and is centralised in `manager.rs` (arg template)
//! and `discovery.rs` (`--version`/`--help` validation) so that correcting the
//! real CLI is a one-line change per flag. Assumed interface:
//!
//! ```text
//! tunnel-client --version                 # prints a version line, exits 0
//! tunnel-client --help                    # prints usage, exits 0
//! tunnel-client run --tunnel-id <id> --profile <profile> --mcp-endpoint <url>
//! tunnel-client doctor                    # self-check, exits 0 on success
//! ```
//!
//! The API key is passed to the client via the `OPENAI_API_KEY` environment
//! variable (never a CLI flag, never on disk). `connected` is inferred from the
//! client's stdout ("connected"/"tunnel ready"/"session ready" markers) — a
//! documented heuristic to be refined during manual validation.
//!
//! ## Credential handling (plan §41, §53)
//!
//! The API key lives ONLY in the OS credential store (Windows Credential
//! Manager via `keyring`, when "remember" is chosen) or in an in-memory
//! session mutex (session-only). It is never written to the settings JSON,
//! SQLite, logs, or the frontend.

pub mod commands;
pub mod config;
pub mod discovery;
pub mod manager;
pub mod sanitize;
#[cfg(test)]
pub(crate) mod testutil;
