/**
 * ripgrep binary discovery (plan §14).
 *
 * Production must NOT assume `rg` exists globally — it may be bundled later at
 * an app-managed location or pointed at by config. Discovery walks a fixed
 * precedence chain and returns the first binary that passes a real
 * `--version` probe:
 *
 *   1. config override (`rgPath`, e.g. a user-supplied custom build);
 *   2. the app-managed location (`<dataDir>/bin/rg[.exe]`, where a later
 *      release task bundles the binary);
 *   3. the system PATH (a bare `rg` command resolved by the OS).
 *
 * A candidate that fails the probe is skipped and discovery falls through, so
 * a bogus `rgPath` never hard-fails the daemon — it just logs a warning and
 * the next source is tried. When every source fails, `path` is `null` and the
 * caller falls back to the FTS index.
 *
 * Spawning uses `node:child_process` `spawn` with argument arrays only (plan
 * §32 — never a shell string). `Bun.spawn` is avoided because on Windows it
 * does not perform PATHEXT/`.exe` resolution for bare command names, so `rg`
 * would not be found from PATH even when installed.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../logging/index.js";

/** Where the resolved ripgrep binary came from. `null` when not found. */
export type RipgrepSource = "custom" | "app-managed" | "path" | null;

export interface RipgrepDiscovery {
  /** Absolute path to the validated binary, or `"rg"` for the PATH source. */
  path: string | null;
  source: RipgrepSource;
}

export interface FindRipgrepOptions {
  /** Config override (daemon `rgPath`). Tried first. */
  rgPath?: string;
  /** Daemon data directory; the app-managed binary lives at `<dataDir>/bin`. */
  dataDir?: string;
}

/** How long a `--version` probe may take before the candidate is rejected. */
export const RG_PROBE_TIMEOUT_MS = 3_000;

/**
 * Runs `binaryPath --version` with a short timeout and reports whether the
 * binary is a working ripgrep (exit 0 and output mentioning "ripgrep").
 */
export async function validateRipgrepBinary(binaryPath: string, log: Logger): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(binaryPath, ["--version"], { windowsHide: true });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (!ok) {
        log.debug("ripgrep candidate rejected", { binaryPath });
      }
      resolve(ok);
    };

    const timer = setTimeout(() => {
      child.kill();
      finish(false);
    }, RG_PROBE_TIMEOUT_MS);

    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    // Both streams are consumed via `data` events here; a stream error must
    // not surface as an uncaught exception in the long-lived daemon. It is
    // non-fatal — the `close` handler below decides the probe outcome.
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    child.on("error", (err) => {
      clearTimeout(timer);
      log.debug("ripgrep candidate could not be spawned", {
        binaryPath,
        error: err.message,
      });
      finish(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const ok = code === 0 && /ripgrep/i.test(stdout);
      if (!ok && code !== 0) {
        log.debug("ripgrep candidate failed its version probe", {
          binaryPath,
          exitCode: code,
          stderr: stderr.slice(0, 200),
        });
      }
      finish(ok);
    });
  });
}

/** Candidate binary names at the app-managed `<dataDir>/bin` location. */
function appManagedCandidates(dataDir: string): string[] {
  if (process.platform === "win32") {
    return [join(dataDir, "bin", "rg.exe"), join(dataDir, "bin", "rg")];
  }
  return [join(dataDir, "bin", "rg")];
}

/**
 * Walks the discovery chain (config → app-managed → PATH) and returns the
 * first candidate that passes a `--version` probe, or `{ path: null, source:
 * null }` when none does.
 */
export async function findRipgrepBinary(
  log: Logger,
  options: FindRipgrepOptions = {},
): Promise<RipgrepDiscovery> {
  // 1. Config override.
  if (options.rgPath !== undefined && options.rgPath !== "") {
    if (await validateRipgrepBinary(options.rgPath, log)) {
      return { path: options.rgPath, source: "custom" };
    }
    log.warn("configured ripgrep path is not a usable binary; continuing discovery", {
      rgPath: options.rgPath,
    });
  }

  // 2. App-managed bundle location.
  if (options.dataDir !== undefined && options.dataDir !== "") {
    for (const candidate of appManagedCandidates(options.dataDir)) {
      if (!existsSync(candidate)) continue;
      if (await validateRipgrepBinary(candidate, log)) {
        return { path: candidate, source: "app-managed" };
      }
    }
  }

  // 3. System PATH. A bare name relies on the OS to resolve `rg`/`rg.exe`.
  if (await validateRipgrepBinary("rg", log)) {
    return { path: "rg", source: "path" };
  }

  return { path: null, source: null };
}
