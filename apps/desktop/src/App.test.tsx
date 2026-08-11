import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { DEFAULT_DAEMON_PORT } from "./lib/constants";
import * as tauri from "./lib/tauri";
import type { DaemonStatus } from "./lib/tauri";
import { resetDaemonStore } from "./store/daemon";

// The UI talks to the Rust host only through src/lib/tauri.ts; mock it so
// these tests exercise the placeholder component without a Tauri runtime.
vi.mock("./lib/tauri", () => ({
  daemonStatus: vi.fn(),
  startDaemon: vi.fn(),
  stopDaemon: vi.fn(),
}));

const mocked = vi.mocked(tauri);

const stopped: DaemonStatus = {
  state: "stopped",
  pid: null,
  port: null,
  health_at: null,
  error: null,
};

const running: DaemonStatus = {
  state: "running",
  pid: 4242,
  port: DEFAULT_DAEMON_PORT,
  health_at: Date.now(),
  error: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  resetDaemonStore();
  mocked.daemonStatus.mockResolvedValue(stopped);
  mocked.startDaemon.mockResolvedValue(running);
  mocked.stopDaemon.mockResolvedValue(undefined);
});

describe("App placeholder", () => {
  it("renders the RepoBridge heading and daemon status", async () => {
    render(<App />);
    expect(screen.getByRole("heading", { name: "RepoBridge" })).toBeInTheDocument();
    expect(screen.getByText(/Local code intelligence for ChatGPT Web/)).toBeInTheDocument();

    // The app auto-starts the daemon on mount with the default port.
    await waitFor(() => expect(mocked.startDaemon).toHaveBeenCalledWith(DEFAULT_DAEMON_PORT));
  });

  it("calls the mocked start_daemon wrapper when Start is clicked", async () => {
    mocked.daemonStatus.mockResolvedValue(stopped);
    mocked.startDaemon.mockResolvedValue(stopped);
    render(<App />);

    const start = await screen.findByRole("button", { name: "Start" });
    expect(start).toBeEnabled();
    mocked.startDaemon.mockClear();
    fireEvent.click(start);

    await waitFor(() => expect(mocked.startDaemon).toHaveBeenCalledWith(DEFAULT_DAEMON_PORT));
  });

  it("calls the mocked stop_daemon wrapper when Stop is clicked", async () => {
    mocked.daemonStatus.mockResolvedValue(running);
    render(<App />);

    const stop = await screen.findByRole("button", { name: "Stop" });
    await waitFor(() => expect(stop).toBeEnabled());
    fireEvent.click(stop);

    await waitFor(() => expect(mocked.stopDaemon).toHaveBeenCalledTimes(1));
  });

  it("disables the Stop button while the daemon is stopped", async () => {
    mocked.daemonStatus.mockResolvedValue(stopped);
    mocked.startDaemon.mockResolvedValue(stopped);
    render(<App />);

    await waitFor(() => expect(screen.getByRole("button", { name: "Stop" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "Start" })).toBeEnabled();
  });
});
