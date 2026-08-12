import { describe, expect, it } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MCP_PORT, MCP_HOST } from "@repobridge/shared";
import { ConfigError, LOG_LEVELS, loadConfig } from "./index.js";

const EMPTY_ENV = {};

describe("config defaults", () => {
  it("matches the shared endpoint constants", () => {
    const config = loadConfig([], { env: EMPTY_ENV });
    expect(config.host).toBe(MCP_HOST);
    expect(config.port).toBe(DEFAULT_MCP_PORT);
  });

  it("defaults log level to info and data dir to <homedir>/.repobridge", () => {
    const config = loadConfig([], { env: EMPTY_ENV });
    expect(config.logLevel).toBe("info");
    expect(config.appDataDir).toBe(join(homedir(), ".repobridge"));
  });

  it("returns a frozen config object", () => {
    const config = loadConfig([], { env: EMPTY_ENV });
    expect(Object.isFrozen(config)).toBe(true);
  });
});

describe("config precedence", () => {
  it("lets environment variables override defaults", () => {
    const config = loadConfig([], {
      env: {
        REPOBRIDGE_PORT: "55555",
        REPOBRIDGE_HOST: "10.0.0.5",
        REPOBRIDGE_LOG_LEVEL: "debug",
        REPOBRIDGE_DATA_DIR: "/tmp/rb-data",
      },
    });
    expect(config.port).toBe(55555);
    expect(config.host).toBe("10.0.0.5");
    expect(config.logLevel).toBe("debug");
    expect(config.appDataDir).toBe("/tmp/rb-data");
  });

  it("lets CLI flags override environment variables", () => {
    const config = loadConfig(["--port", "4444"], { env: { REPOBRIDGE_PORT: "55555" } });
    expect(config.port).toBe(4444);
  });

  it("accepts the --flag=value form", () => {
    const config = loadConfig(["--port=3333", "--log-level=trace"], { env: EMPTY_ENV });
    expect(config.port).toBe(3333);
    expect(config.logLevel).toBe("trace");
  });

  it("reads an explicit ripgrep path from a CLI flag", () => {
    const config = loadConfig(["--rg-path", "C:\\tools\\rg.exe"], { env: EMPTY_ENV });
    expect(config.rgPath).toBe("C:\\tools\\rg.exe");
  });

  it("reads an explicit ripgrep path from the environment", () => {
    const config = loadConfig([], { env: { REPOBRIDGE_RG_PATH: "/opt/rg/bin/rg" } });
    expect(config.rgPath).toBe("/opt/rg/bin/rg");
  });

  it("lets a CLI ripgrep path override the environment", () => {
    const config = loadConfig(["--rg-path=cli-rg"], { env: { REPOBRIDGE_RG_PATH: "env-rg" } });
    expect(config.rgPath).toBe("cli-rg");
  });

  it("defaults the ripgrep path to undefined", () => {
    const config = loadConfig([], { env: EMPTY_ENV });
    expect(config.rgPath).toBeUndefined();
  });

  it("reads an explicit git path from a CLI flag and the environment", () => {
    const fromFlag = loadConfig(["--git-path", "C:\\tools\\git.exe"], { env: EMPTY_ENV });
    expect(fromFlag.gitPath).toBe("C:\\tools\\git.exe");
    const fromEnv = loadConfig([], { env: { REPOBRIDGE_GIT_PATH: "/opt/git/bin/git" } });
    expect(fromEnv.gitPath).toBe("/opt/git/bin/git");
  });

  it("lets a CLI git path override the environment and defaults to undefined", () => {
    const cli = loadConfig(["--git-path=cli-git"], { env: { REPOBRIDGE_GIT_PATH: "env-git" } });
    expect(cli.gitPath).toBe("cli-git");
    expect(loadConfig([], { env: EMPTY_ENV }).gitPath).toBeUndefined();
  });

  it("reads the management secret from the environment", () => {
    const config = loadConfig([], { env: { REPOBRIDGE_MANAGEMENT_SECRET: "env-secret" } });
    expect(config.managementSecret).toBe("env-secret");
  });

  it("reads the management secret from a CLI flag, overriding the environment", () => {
    const config = loadConfig(["--management-secret", "cli-secret"], {
      env: { REPOBRIDGE_MANAGEMENT_SECRET: "env-secret" },
    });
    expect(config.managementSecret).toBe("cli-secret");
  });

  it("accepts the --management-secret=value form", () => {
    const config = loadConfig(["--management-secret=inline-secret"], { env: EMPTY_ENV });
    expect(config.managementSecret).toBe("inline-secret");
  });

  it("defaults the management secret to undefined", () => {
    expect(loadConfig([], { env: EMPTY_ENV }).managementSecret).toBeUndefined();
  });

  it("ignores unknown flags for forward compatibility", () => {
    const config = loadConfig(["--unknown-flag", "value"], { env: EMPTY_ENV });
    expect(config.port).toBe(DEFAULT_MCP_PORT);
  });
});

describe("config validation", () => {
  it("rejects ports outside 1..65535", () => {
    expect(() => loadConfig(["--port", "0"], { env: EMPTY_ENV })).toThrow(ConfigError);
    expect(() => loadConfig(["--port", "65536"], { env: EMPTY_ENV })).toThrow(ConfigError);
    expect(() => loadConfig(["--port", "-1"], { env: EMPTY_ENV })).toThrow(ConfigError);
  });

  it("rejects non-numeric ports", () => {
    expect(() => loadConfig(["--port", "abc"], { env: EMPTY_ENV })).toThrow(ConfigError);
  });

  it("rejects unknown log levels", () => {
    expect(() => loadConfig(["--log-level", "verbose"], { env: EMPTY_ENV })).toThrow(ConfigError);
  });

  it("accepts every documented log level", () => {
    for (const level of LOG_LEVELS) {
      const config = loadConfig([`--log-level=${level}`], { env: EMPTY_ENV });
      expect(config.logLevel).toBe(level);
    }
  });

  it("rejects a flag with a missing value", () => {
    expect(() => loadConfig(["--port"], { env: EMPTY_ENV })).toThrow(ConfigError);
  });
});
