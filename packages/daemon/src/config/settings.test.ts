/**
 * Settings store tests (plan §49, §50; Task 19 review fixes): load merges
 * missing keys with defaults, newer-version files with unknown keys degrade
 * with a warn instead of resetting, corrupt files fall back to defaults, and
 * get()/update() never leak the internal pattern arrays to callers.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HARD_MAX_DIRECTORY_ENTRIES,
  HARD_MAX_READ_LINES,
  HARD_MAX_SEARCH_RESULTS,
  MAX_DEPENDENCY_DEPTH,
  MAX_DEPENDENCY_NODES,
  MAX_DIRECTORY_ENTRIES,
  MAX_GIT_DIFF_BYTES,
  MAX_READ_BYTES,
  MAX_SEARCH_RESULTS,
} from "@repobridge/shared";
import type { Logger } from "../logging/index.js";
import { createSettingsStore, DEFAULT_SETTINGS, SETTINGS_FILE } from "./settings.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  tmpDirs.length = 0;
});

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "repobridge-settings-"));
  tmpDirs.push(dir);
  return dir;
}

function settingsPath(dataDir: string): string {
  return join(dataDir, SETTINGS_FILE);
}

/** A logger that records warns so tests can assert degrade behavior. */
function recordingLogger(): { logger: Logger; warns: { message: string }[] } {
  const warns: { message: string }[] = [];
  const stub: Logger = {
    error: () => {},
    warn: (message: string) => warns.push({ message }),
    info: () => {},
    debug: () => {},
    trace: () => {},
    child: () => stub,
  };
  return { logger: stub, warns };
}

describe("createSettingsStore — load", () => {
  it("starts from defaults when no settings file exists", () => {
    const store = createSettingsStore({ dataDir: makeDataDir(), logger: recordingLogger().logger });
    expect(store.get()).toEqual(DEFAULT_SETTINGS);
  });

  it("merges missing keys with defaults when the file is partial (review fix)", () => {
    const dataDir = makeDataDir();
    // A hand-edited / older-format file with only a couple of keys.
    writeFileSync(
      settingsPath(dataDir),
      JSON.stringify({ maxReadLines: 200, customIgnorePatterns: ["node_modules"] }),
      "utf8",
    );
    const store = createSettingsStore({ dataDir, logger: recordingLogger().logger });
    const loaded = store.get();

    // Keys present in the file are honored…
    expect(loaded.maxReadLines).toBe(200);
    expect(loaded.customIgnorePatterns).toEqual(["node_modules"]);
    // …and every missing key falls back to its default (a COMPLETE DaemonSettings).
    expect(loaded.hardMaxReadLines).toBe(HARD_MAX_READ_LINES);
    expect(loaded.maxReadBytes).toBe(MAX_READ_BYTES);
    expect(loaded.maxSearchResults).toBe(MAX_SEARCH_RESULTS);
    expect(loaded.hardMaxSearchResults).toBe(HARD_MAX_SEARCH_RESULTS);
    expect(loaded.maxDirectoryEntries).toBe(MAX_DIRECTORY_ENTRIES);
    expect(loaded.hardMaxDirectoryEntries).toBe(HARD_MAX_DIRECTORY_ENTRIES);
    expect(loaded.maxDependencyNodes).toBe(MAX_DEPENDENCY_NODES);
    expect(loaded.maxDependencyDepth).toBe(MAX_DEPENDENCY_DEPTH);
    expect(loaded.maxGitDiffBytes).toBe(MAX_GIT_DIFF_BYTES);
    expect(loaded.auditRetentionDays).toBe(30);
    expect(loaded.extraSensitivePatterns).toEqual([]);
    expect(loaded.gitPath).toBeUndefined();
    expect(loaded.rgPath).toBeUndefined();
    expect(loaded.symlinkPolicy).toBe("block");
    expect(loaded.hiddenFilePolicy).toBe("index");
  });

  it("honors every key when the file is a full settings object", () => {
    const dataDir = makeDataDir();
    writeFileSync(
      settingsPath(dataDir),
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        maxReadLines: 123,
        auditRetentionDays: 7,
        symlinkPolicy: "follow-in-repo",
        hiddenFilePolicy: "skip",
        gitPath: "/opt/git/bin/git",
        customIgnorePatterns: ["dist"],
        extraSensitivePatterns: ["*.pem"],
      }),
      "utf8",
    );
    const store = createSettingsStore({ dataDir, logger: recordingLogger().logger });
    const loaded = store.get();
    expect(loaded.maxReadLines).toBe(123);
    expect(loaded.hardMaxReadLines).toBe(HARD_MAX_READ_LINES);
    expect(loaded.auditRetentionDays).toBe(7);
    expect(loaded.symlinkPolicy).toBe("follow-in-repo");
    expect(loaded.hiddenFilePolicy).toBe("skip");
    expect(loaded.gitPath).toBe("/opt/git/bin/git");
    expect(loaded.customIgnorePatterns).toEqual(["dist"]);
    expect(loaded.extraSensitivePatterns).toEqual(["*.pem"]);
  });

  it("ignores unknown keys with a warn instead of resetting the file (review fix)", () => {
    const dataDir = makeDataDir();
    // A file written by a NEWER daemon carries keys this version does not know.
    writeFileSync(
      settingsPath(dataDir),
      JSON.stringify({ maxReadLines: 150, futureSetting: 42, anotherFuture: true }),
      "utf8",
    );
    const { logger, warns } = recordingLogger();
    const store = createSettingsStore({ dataDir, logger });
    const loaded = store.get();

    // The known key is still honored — the file was NOT reset to defaults.
    expect(loaded.maxReadLines).toBe(150);
    expect(loaded.auditRetentionDays).toBe(30);
    // …and the ignored keys were reported so operators can notice.
    expect(warns.length).toBeGreaterThan(0);
    expect(warns[0]!.message).toContain("does not know");
  });

  it("resets to defaults with a warn when the file is corrupt or not an object", () => {
    for (const content of ["{not json", "42", '"a string"', "[1, 2]"]) {
      const dataDir = makeDataDir();
      writeFileSync(settingsPath(dataDir), content, "utf8");
      const { logger, warns } = recordingLogger();
      const store = createSettingsStore({ dataDir, logger });
      expect(store.get()).toEqual(DEFAULT_SETTINGS);
      expect(warns.length).toBeGreaterThan(0);
      expect(warns[0]!.message).toContain("defaults");
    }
  });

  it("resets to defaults when the file violates cross-field soft ≤ hard bounds", () => {
    const dataDir = makeDataDir();
    writeFileSync(
      settingsPath(dataDir),
      JSON.stringify({ maxReadLines: 2000, hardMaxReadLines: 1000 }),
      "utf8",
    );
    const { logger, warns } = recordingLogger();
    const store = createSettingsStore({ dataDir, logger });
    expect(store.get()).toEqual(DEFAULT_SETTINGS);
    expect(warns.length).toBeGreaterThan(0);
  });
});

describe("createSettingsStore — update", () => {
  it("still rejects unknown keys on update (PUT keeps strict validation)", () => {
    const store = createSettingsStore({ dataDir: makeDataDir(), logger: recordingLogger().logger });
    expect(() => store.update({ bogus: 1 } as never)).toThrow(/unknown setting: bogus/);
  });

  it("get() and update() clone the pattern arrays so callers cannot mutate the store", () => {
    const store = createSettingsStore({ dataDir: makeDataDir(), logger: recordingLogger().logger });
    store.update({ customIgnorePatterns: ["node_modules"], extraSensitivePatterns: ["*.env"] });

    const first = store.get();
    first.customIgnorePatterns.push("MUTATED");
    first.extraSensitivePatterns.push("MUTATED");
    // The store's internal arrays are untouched.
    expect(store.get().customIgnorePatterns).toEqual(["node_modules"]);
    expect(store.get().extraSensitivePatterns).toEqual(["*.env"]);

    // The update() return value is also a clone.
    const returned = store.update({ maxReadLines: 300 });
    returned.customIgnorePatterns.push("MUTATED");
    expect(store.get().customIgnorePatterns).toEqual(["node_modules"]);
    expect(returned.customIgnorePatterns).toEqual(["node_modules", "MUTATED"]);
  });
});
