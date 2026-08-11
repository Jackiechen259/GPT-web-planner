import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "./logging/index.js";
import { startServer } from "./server/index.js";
import { createShutdownCoordinator, type ShutdownTarget } from "./index.js";
import type { DaemonConfig } from "./config/index.js";

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const silentLogger = createLogger({ level: "error", console: false });

function testConfig(): DaemonConfig {
  const dir = mkdtempSync(join(tmpdir(), "repobridge-shutdown-test-"));
  tmpDirs.push(dir);
  return { host: "127.0.0.1", port: 0, appDataDir: dir, logLevel: "error" };
}

describe("createShutdownCoordinator", () => {
  it("stops the real server and reports exit code 0", async () => {
    const handle = startServer(testConfig(), silentLogger);
    const exitCodes: number[] = [];
    const coordinator = createShutdownCoordinator(handle, silentLogger, (code) => {
      exitCodes.push(code);
    });

    const code = await coordinator.trigger("SIGTERM");

    expect(code).toBe(0);
    expect(exitCodes).toEqual([0]);
    // The listener really is closed after a graceful shutdown.
    await expect(fetch(handle.url)).rejects.toThrow();
  });

  it("reports exit code 1 when stopping the server fails", async () => {
    const failing: ShutdownTarget = {
      stop: () => Promise.reject(new Error("stop failed")),
    };
    const exitCodes: number[] = [];
    const coordinator = createShutdownCoordinator(failing, silentLogger, (code) => {
      exitCodes.push(code);
    });

    const code = await coordinator.trigger("SIGINT");

    expect(code).toBe(1);
    expect(exitCodes).toEqual([1]);
  });

  it("is idempotent — a second signal does not stop again", async () => {
    let stopCalls = 0;
    const target: ShutdownTarget = {
      stop: () => {
        stopCalls += 1;
        return Promise.resolve();
      },
    };
    const coordinator = createShutdownCoordinator(target, silentLogger, () => {
      // Keep the default process.exit() out of the test runner.
    });

    const first = coordinator.trigger("SIGINT");
    const second = coordinator.trigger("SIGTERM");

    expect(await first).toBe(0);
    expect(await second).toBe(0);
    expect(stopCalls).toBe(1);
  });
});
