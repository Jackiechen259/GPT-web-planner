// prepare-sidecar.mjs
//
// Builds the RepoBridge daemon and copies the standalone executable into
// `src-tauri/binaries/` under the host target-triple name that Tauri expects
// for `bundle.externalBin` (e.g. repobridge-daemon-x86_64-pc-windows-msvc.exe).
//
// Idempotent — safe to run repeatedly. `tauri dev` and `tauri build` both
// depend on it (they are wired via `predev`/`prebuild`), and `tauri-build`
// copies the sidecar next to the app binary on every cargo invocation.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopDir = join(__dirname, "..");
const repoRoot = join(desktopDir, "..", "..");
const isWindows = process.platform === "win32";
const daemonName = isWindows ? "repobridge-daemon.exe" : "repobridge-daemon";
const daemonOut = join(repoRoot, "packages", "daemon", daemonName);
const binariesDir = join(desktopDir, "src-tauri", "binaries");

function run(cmd, args, cwd) {
  // On Windows the pnpm CLI is a .cmd shim that needs a shell. Build a single
  // command string from fixed, internal arguments (never user input) and run
  // it via cmd.exe to keep output free of Node's DEP0190 deprecation warning.
  const res = isWindows
    ? spawnSync("cmd.exe", ["/d", "/s", "/c", [cmd, ...args].join(" ")], { cwd, stdio: "inherit" })
    : spawnSync(cmd, args, { cwd, stdio: "inherit" });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`command failed (${res.status}): ${cmd} ${args.join(" ")}`);
  }
}

function detectTargetTriple() {
  const res = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error("could not run `rustc -vV` — is the Rust toolchain on PATH?");
  }
  const hostLine = res.stdout
    .split("\n")
    .find((line) => line.trim().startsWith("host:"));
  const targetTriple = hostLine?.split(":")[1]?.trim();
  if (!targetTriple) throw new Error("could not parse `rustc -vV` host line");
  return targetTriple;
}

console.log("[prepare-sidecar] building @repobridge/daemon…");
run("pnpm", ["--filter", "@repobridge/daemon", "build"], repoRoot);

const targetTriple = detectTargetTriple();
console.log(`[prepare-sidecar] host target triple: ${targetTriple}`);

if (!existsSync(daemonOut)) {
  throw new Error(`daemon executable not found at ${daemonOut}`);
}

mkdirSync(binariesDir, { recursive: true });
const suffix = isWindows ? ".exe" : "";
const dest = join(binariesDir, `repobridge-daemon-${targetTriple}${suffix}`);
copyFileSync(daemonOut, dest);
console.log(`[prepare-sidecar] sidecar ready → ${dest}`);
