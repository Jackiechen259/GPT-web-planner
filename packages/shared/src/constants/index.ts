/**
 * Shared constants for RepoBridge.
 *
 * Values here are verbatim from the RepoBridge implementation plan
 * (§5 daemon endpoints, §50 response limits, §8 sensitive-file denylist,
 * §9 default ignore patterns).
 */

/** TCP port the local MCP daemon listens on. */
export const DEFAULT_MCP_PORT = 39871;

/** Loopback host the local MCP daemon binds to. */
export const MCP_HOST = "127.0.0.1";

/** HTTP path the daemon serves the MCP endpoint at. */
export const MCP_ENDPOINT_PATH = "/mcp";

/** Response limits (§50). "Soft" limits are the default for tool calls; "hard" limits are the absolute cap. */
export const MAX_DIRECTORY_ENTRIES = 500;
export const HARD_MAX_DIRECTORY_ENTRIES = 2000;
export const MAX_SEARCH_RESULTS = 50;
export const HARD_MAX_SEARCH_RESULTS = 200;
export const MAX_READ_LINES = 400;
export const HARD_MAX_READ_LINES = 1000;
export const MAX_READ_BYTES = 128 * 1024;
/**
 * Absolute byte ceiling for a single `read_file` call. The soft
 * `MAX_READ_BYTES` (128 KiB) is the default clients see, but a caller may raise
 * it — up to this hard cap, which no parameter may exceed. 8 MiB bounds a single
 * read comfortably above any legitimate source file while keeping memory use in
 * check.
 */
export const HARD_MAX_READ_BYTES = 8 * 1024 * 1024;
export const MAX_DEPENDENCY_NODES = 200;
export const MAX_DEPENDENCY_DEPTH = 5;
export const MAX_GIT_DIFF_BYTES = 256 * 1024;

/** Default sensitive-file denylist globs (§8). Files matching these are never read. */
export const DEFAULT_SENSITIVE_PATTERNS = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "credentials.json",
  "service-account*.json",
  "id_rsa",
  "id_ed25519",
  ".npmrc",
  ".pypirc",
  ".aws/",
  ".ssh/",
  ".gnupg/",
  "terraform.tfstate",
  "terraform.tfstate.*",
  "secrets.*",
  // The repository's own metadata (config, remotes, reflog, objects) is never
  // exposed over MCP (§62 hardening): `.git/config` etc. must be denied.
  ".git/",
] as const;

/** Default directories and files to skip when scanning a repository (§9). */
export const DEFAULT_IGNORE_PATTERNS = [
  ".git/",
  "node_modules/",
  "dist/",
  "build/",
  "coverage/",
  "target/",
  "vendor/",
  ".venv/",
  "venv/",
  ".next/",
  ".nuxt/",
  ".cache/",
  "tmp/",
  "temp/",
] as const;
