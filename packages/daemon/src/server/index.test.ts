import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_ENDPOINT_PATH } from "@repobridge/shared";
import { createLogger } from "../logging/index.js";
import { VERSION } from "../version.js";
import { PortInUseError, startServer } from "./index.js";
import type { DaemonConfig } from "../config/index.js";

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const silentLogger = createLogger({ level: "error", console: false });

function testConfig(overrides: Partial<DaemonConfig> = {}): DaemonConfig {
  const dir = mkdtempSync(join(tmpdir(), "repobridge-server-test-"));
  tmpDirs.push(dir);
  return {
    host: "127.0.0.1",
    port: 0,
    appDataDir: dir,
    logLevel: "error",
    ...overrides,
  };
}

describe("startServer", () => {
  it("serves GET /health with status, version, pid and uptime", async () => {
    const handle = startServer(testConfig(), silentLogger);
    const res = await fetch(`${handle.url}/health`);
    expect(res.status).toBe(200);

    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.version).toBe(VERSION);
    expect(body.pid).toBe(process.pid);
    expect(typeof body.uptimeMs).toBe("number");
    expect(body.uptimeMs).toBeGreaterThanOrEqual(0);

    expect(handle.port).toBeGreaterThan(0);
    await handle.stop();
  });

  it("returns 501 for POST /mcp with a placeholder body", async () => {
    const handle = startServer(testConfig(), silentLogger);
    const res = await fetch(`${handle.url}${MCP_ENDPOINT_PATH}`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({
      error: "not_implemented",
      message: "MCP endpoint arrives in a later task.",
    });
    await handle.stop();
  });

  it("returns 404 JSON for unknown routes and non-POST /mcp", async () => {
    const handle = startServer(testConfig(), silentLogger);
    for (const [method, path] of [
      ["GET", "/nope"],
      ["GET", MCP_ENDPOINT_PATH],
      ["POST", "/health"],
      ["PUT", "/mcp"],
    ] as const) {
      const res = await fetch(`${handle.url}${path}`, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found", message: "Not found." });
    }
    await handle.stop();
  });

  it("stop() closes the listener so the port is released", async () => {
    const handle = startServer(testConfig(), silentLogger);
    const url = handle.url;
    await handle.stop();
    await expect(fetch(url)).rejects.toThrow();

    // The same port can be rebound immediately after stop.
    const rebound = startServer(testConfig({ port: handle.port }), silentLogger);
    expect(rebound.port).toBe(handle.port);
    await rebound.stop();
  });

  it("throws PortInUseError when the port is already bound", async () => {
    const first = startServer(testConfig(), silentLogger);
    try {
      expect(() => startServer(testConfig({ port: first.port }), silentLogger)).toThrow(
        PortInUseError,
      );
    } finally {
      await first.stop();
    }
  });
});
