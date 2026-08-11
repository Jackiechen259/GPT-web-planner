/**
 * ripgrep binary discovery tests (plan §14): the `--version` validation probe
 * and the config → app-managed → PATH precedence chain, including graceful
 * fall-through when a configured path is unusable.
 *
 * A fake spawnable `rg` is a POSIX shell script; on Windows batch files are
 * not directly spawnable by node, so the source-detection tests that need a
 * real binary skip there. The "system PATH" test needs a real `rg` and skips
 * when none is on PATH.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../logging/index.js";
import { findRipgrepBinary, validateRipgrepBinary } from "./rg-binary.js";

const isWindows = process.platform === "win32";

/** True when a real `rg` is spawnable from PATH (fails fast on a missing one). */
function hasRgOnPath(): boolean {
  try {
    const r = spawnSync("rg", ["--version"], { windowsHide: true });
    return r.error === undefined && r.status === 0;
  } catch {
    return false;
  }
}

const tmpDirs: string[] = [];
let dataDir = "";

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function logger() {
  return createLogger({ level: "error", console: false });
}

/** Writes a fake `rg` shell script answering `--version` with "ripgrep". */
function writeFakeRg(dir: string): string {
  const p = join(dir, "rg");
  writeFileSync(p, "#!/bin/sh\necho 'ripgrep 14.1.0'\nexit 0\n");
  chmodSync(p, 0o755);
  return p;
}

beforeEach(() => {
  dataDir = makeTmpDir("repobridge-rgbinary-");
});

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe("validateRipgrepBinary", () => {
  it("rejects a binary that does not exist", async () => {
    const ok = await validateRipgrepBinary(join(dataDir, "missing", "rg"), logger());
    expect(ok).toBe(false);
  });

  it.skipIf(isWindows)("accepts a binary whose --version names ripgrep", async () => {
    const rg = writeFakeRg(dataDir);
    expect(await validateRipgrepBinary(rg, logger())).toBe(true);
  });

  it.skipIf(isWindows)("rejects a binary that runs but is not ripgrep", async () => {
    // A script that exits 0 but does not mention "ripgrep" must be rejected.
    const p = join(dataDir, "not-rg");
    writeFileSync(p, "#!/bin/sh\necho 'some other tool'\nexit 0\n");
    chmodSync(p, 0o755);
    expect(await validateRipgrepBinary(p, logger())).toBe(false);
  });
});

describe("findRipgrepBinary precedence", () => {
  it.skipIf(isWindows)("honours the config rgPath as the custom source", async () => {
    const rg = writeFakeRg(dataDir);
    const found = await findRipgrepBinary(logger(), { rgPath: rg });
    expect(found).toEqual({ path: rg, source: "custom" });
  });

  it("skips a bogus rgPath and keeps walking the chain", async () => {
    const found = await findRipgrepBinary(logger(), {
      rgPath: join(dataDir, "does-not-exist", "rg"),
    });
    expect(found.source).not.toBe("custom");
  });

  it.skipIf(isWindows)("finds the app-managed bundle at <dataDir>/bin", async () => {
    const bin = join(dataDir, "bin");
    mkdirSync(bin, { recursive: true });
    const rg = writeFakeRg(bin);
    const found = await findRipgrepBinary(logger(), { dataDir });
    expect(found).toEqual({ path: rg, source: "app-managed" });
  });

  it.skipIf(hasRgOnPath())("returns source null when nothing is available", async () => {
    const found = await findRipgrepBinary(logger(), { dataDir });
    expect(found).toEqual({ path: null, source: null });
  });

  it.skipIf(!hasRgOnPath())("resolves the system PATH rg as the path source", async () => {
    const found = await findRipgrepBinary(logger());
    expect(found.source).toBe("path");
    expect(found.path).toBe("rg");
  });
});
