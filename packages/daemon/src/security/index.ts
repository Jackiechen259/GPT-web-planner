/**
 * Security boundary (plan §7–§10, §50–§51, §58, §60).
 *
 * Every MCP tool routes path requests through `resolveRepositoryPath` (the
 * sandbox) and the sensitive-file denylist before touching the filesystem.
 * These checks are centralised here — later tasks must not re-implement them.
 */
export * from "./path-sandbox.js";
export * from "./sensitive-files.js";
export * from "./ignore.js";
export * from "./classify.js";
export * from "./limits.js";
