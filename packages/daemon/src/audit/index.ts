/**
 * Audit log (plan §33) — in-memory recorder wiring MCP tool calls into a
 * ring buffer. The security task upgrades it to SQLite persistence.
 */
export * from "./recorder.js";
