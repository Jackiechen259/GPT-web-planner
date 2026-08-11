import { useEffect } from "react";
import { Loader2, Power, Square } from "lucide-react";
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from "./lib/constants";
import type { DaemonState } from "./lib/tauri";
import { useDaemonStore } from "./store/daemon";

const STATUS_META: Record<DaemonState, { label: string; dot: string }> = {
  stopped: { label: "Stopped", dot: "bg-slate-500" },
  starting: { label: "Starting", dot: "bg-amber-400" },
  running: { label: "Running", dot: "bg-emerald-400" },
  failed: { label: "Error", dot: "bg-rose-500" },
};

function formatHealth(ts: number | null): string {
  return ts === null ? "—" : new Date(ts).toLocaleTimeString();
}

export default function App() {
  const status = useDaemonStore((s) => s.status);
  const busy = useDaemonStore((s) => s.busy);
  const logLine = useDaemonStore((s) => s.logLine);
  const start = useDaemonStore((s) => s.start);
  const stop = useDaemonStore((s) => s.stop);

  // Auto-manage the daemon: start it on launch and keep the status in sync
  // with the Rust host (health polling flips state on the Rust side).
  useEffect(() => {
    const store = useDaemonStore.getState();
    void store.refresh();
    void store.start(DEFAULT_DAEMON_PORT);
    const id = window.setInterval(() => void useDaemonStore.getState().refresh(), 2000);
    return () => window.clearInterval(id);
  }, []);

  const meta = STATUS_META[status.state];
  const running = status.state === "running";

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-950 p-6 text-slate-100">
      <section className="w-full max-w-xl rounded-2xl border border-slate-800 bg-slate-900 p-8 shadow-2xl">
        <header className="flex items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">RepoBridge</h1>
            <p className="mt-1 text-sm text-slate-400">Local code intelligence for ChatGPT Web</p>
          </div>
          <span
            role="status"
            className="flex shrink-0 items-center gap-2 rounded-full border border-slate-700 bg-slate-950 px-3 py-1 text-sm text-slate-200"
          >
            <span className={`h-2 w-2 rounded-full ${meta.dot} ${busy ? "animate-pulse" : ""}`} />
            {meta.label}
          </span>
        </header>

        <dl className="mt-6 grid grid-cols-3 gap-4 rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-sm">
          <div>
            <dt className="text-slate-500">Host</dt>
            <dd className="mt-1 font-mono text-slate-200">{DEFAULT_DAEMON_HOST}</dd>
          </div>
          <div>
            <dt className="text-slate-500">Port</dt>
            <dd className="mt-1 font-mono text-slate-200">{status.port ?? DEFAULT_DAEMON_PORT}</dd>
          </div>
          <div>
            <dt className="text-slate-500">Health</dt>
            <dd className="mt-1 font-mono text-slate-200">{formatHealth(status.health_at)}</dd>
          </div>
        </dl>

        <div className="mt-6 flex gap-3">
          <button
            type="button"
            onClick={() => void start(status.port ?? DEFAULT_DAEMON_PORT)}
            disabled={busy || running}
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Power className="h-4 w-4" />}
            Start
          </button>
          <button
            type="button"
            onClick={() => void stop()}
            disabled={busy || !running}
            className="inline-flex items-center gap-2 rounded-lg bg-slate-800 px-4 py-2 text-sm font-medium text-slate-100 transition-colors hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Square className="h-4 w-4" />
            Stop
          </button>
        </div>

        <pre className="mt-6 min-h-10 overflow-x-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-slate-400">
          {logLine ?? "No daemon activity yet."}
        </pre>
      </section>
    </main>
  );
}
