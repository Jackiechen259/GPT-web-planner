/**
 * Daemon session secret (plan §53).
 *
 * A single cryptographically random secret is generated once per daemon launch.
 * It is held in the daemon services bag for the FUTURE management/Activity
 * endpoints (Task 19) to require; it is never exposed over MCP and never logged.
 *
 * NOTE: the plan forbids unauthenticated management APIs. No public management
 * endpoint exists yet — this module only provides the secret. TODO(Task 19):
 * add the management routes that authenticate with this secret.
 */
import { randomBytes } from "node:crypto";

/**
 * Generates a fresh 32-byte random session secret, base64url-encoded (43 chars,
 * 256 bits of entropy).
 */
export function generateSessionSecret(): string {
  return randomBytes(32).toString("base64url");
}
