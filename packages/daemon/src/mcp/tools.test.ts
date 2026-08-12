/**
 * Task 17 — MCP tool implementation tests (plan §19–§28, §50, §58, §33).
 *
 * Spins up a real MCP server (ephemeral port) against a fixture repository
 * (git-initialised, indexed) and drives every tool with fetch-based JSON-RPC:
 * valid shapes, structured errors, hard limits + truncation metadata, repo
 * gating, the §8 denylist, path escapes, binary files, the exactly-13
 * read-only tool set, and per-call audit entries.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_ENDPOINT_PATH, MAX_READ_BYTES } from "@repobridge/shared";
import type { AuditRecorder } from "../audit/recorder.js";
import { createAuditRecorder } from "../audit/recorder.js";
import type { DaemonConfig } from "../config/index.js";
import { COMMIT_ARGS, hermeticGitEnv } from "../git/fixtures.js";
import { createIndexService } from "../indexer/service.js";
import { createLogger } from "../logging/index.js";
import { createRepositoryRegistry } from "../repository/registry.js";
import { createDaemonServices, type DaemonServices } from "../services.js";
import { startMcpServer, type McpServerHandle } from "./server.js";
import { registerAllTools, TOOL_NAMES } from "./tools.js";

// Hermetic git for every subprocess the daemon and this suite spawn (no global
// config, no user identity, no prompts).
Object.assign(process.env, hermeticGitEnv());

// The first `git` spawn in a bun-test process is very slow on Windows (Defender
// cold start) and exceeds the per-test timeout. Warm it up at module load where
// no test timeout applies; subsequent git spawns are fast.
{
  const warm = spawnSync("git", ["--version"], { windowsHide: true, encoding: "utf8", env: hermeticGitEnv() });
  if (warm.status !== 0) {
    throw new Error(`git is required for tools.test.ts: ${warm.stderr}`);
  }
}

const tmpDirs: string[] = [];

interface TestRig {
  handle: McpServerHandle;
  audit: AuditRecorder;
  services: DaemonServices;
  config: DaemonConfig;
  repoId: string;
  repoRoot: string;
  unindexedRepoId: string;
  disabledRepoId: string;
  gitSecretRepoId: string;
}

const silentLogger = createLogger({ level: "error", console: false });

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function cleanup(): void {
  for (const dir of tmpDirs) {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        Bun.sleepSync(50);
      }
    }
  }
}

// Build the fixture repository + git history at module load, not inside a hook:
// git spawns are intermittently slow on Windows and can exceed the per-test hook
// timeout, whereas module-level code has no timeout.
const REPO_ROOT = makeTmpDir("repobridge-tools-repo-");
buildFixtureRepo(REPO_ROOT);
gitInitFixture(REPO_ROOT);

const SECRET_REPO_ROOT = makeTmpDir("repobridge-tools-secret-");
buildSecretRepo(SECRET_REPO_ROOT);

/** Builds the fixture repository: source, tests, python, secret, binary, big file. */
function buildFixtureRepo(dir: string): void {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }, null, 2) + "\n");
  writeFileSync(join(dir, "README.md"), "# Demo repo\n", "utf8");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "src", "index.ts"),
    `import { OrderService } from "./order";\nimport { toSlug } from "./utils";\n\nexport function bootstrap(): string {\n  const svc = new OrderService();\n  return toSlug(svc.summary());\n}\n`,
    "utf8",
  );
  writeFileSync(
    join(dir, "src", "order.ts"),
    `export class OrderService {\n  private items: string[] = [];\n  constructor() {}\n  add(item: string): void {\n    this.items.push(item);\n  }\n  summary(): string {\n    return this.items.join(", ");\n  }\n}\n`,
    "utf8",
  );
  writeFileSync(
    join(dir, "src", "utils.ts"),
    `export function toSlug(value: string): string {\n  return value.toLowerCase().replace(/\\s+/g, "-");\n}\n`,
    "utf8",
  );
  mkdirSync(join(dir, "src", "__tests__"), { recursive: true });
  writeFileSync(
    join(dir, "src", "__tests__", "order.test.ts"),
    `import { OrderService } from "../order";\n\ndescribe("OrderService", () => {\n  it("adds items", () => {\n    const svc = new OrderService();\n    svc.add("a");\n    expect(svc.summary()).toBe("a");\n  });\n});\n`,
    "utf8",
  );
  writeFileSync(join(dir, "main.py"), `def add(a, b):\n    return a + b\n\nresult = add(1, 2)\n`, "utf8");
  writeFileSync(join(dir, ".env"), "API_KEY=super-secret-value\n", "utf8");
  mkdirSync(join(dir, "assets"), { recursive: true });
  // A real PNG header includes NUL bytes, so the binary sniff flags it.
  writeFileSync(
    join(dir, "assets", "logo.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]),
  );
  // A file of exactly 1200 lines (> 1000) for the read truncation tests.
  const large: string[] = [];
  for (let i = 1; i <= 1200; i += 1) large.push(`line ${i} of a very long generated file`);
  writeFileSync(join(dir, "large.txt"), large.join("\n") + "\n", "utf8");
  // A file whose lines exceed the 128 KiB read budget (300 x 2 KiB).
  const wide: string[] = [];
  for (let i = 0; i < 300; i += 1) wide.push(`W${i} ${"y".repeat(2000)}`);
  writeFileSync(join(dir, "wide.txt"), wide.join("\n") + "\n", "utf8");
  // A file whose FINAL line is dropped exactly by the byte budget: the first
  // 999 numbered lines fit within MAX_READ_BYTES, the 1000th (final) line
  // overshoots. With an explicit 1000-line window the byte cap — not the line
  // cap — truncates on that final line, and read_file must report truncated
  // instead of silently dropping the last line (regression for the truncated
  // flag being cleared when the byte budget ends on the file's last line).
  const edgeContent = "e".repeat(124);
  const edgeLines: string[] = [];
  let edgeBytes = 0;
  for (let no = 1; no <= 999; no += 1) {
    edgeLines.push(edgeContent);
    edgeBytes += Buffer.byteLength(`L${no} ${edgeContent}`) + 1;
  }
  const edgeLast = "z".repeat(2000);
  edgeLines.push(edgeLast);
  const edgeLastBytes = Buffer.byteLength(`L1000 ${edgeLast}`) + 1;
  if (edgeBytes > MAX_READ_BYTES || edgeBytes + edgeLastBytes <= MAX_READ_BYTES) {
    throw new Error(
      `edge fixture must fit 999 lines (${edgeBytes}) and drop its final line (${edgeLastBytes}) over the byte budget`,
    );
  }
  writeFileSync(join(dir, "edge.txt"), edgeLines.join("\n") + "\n", "utf8");
  // Ignored dependency directory (never listed/searched).
  mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "dep", "index.js"), "module.exports = 1;\n", "utf8");
}

/** git-init + one commit, leaving one unstaged edit and one untracked file. */
function gitInitFixture(dir: string): void {
  const run = (args: readonly string[]): void => {
    const r = spawnSync("git", [...args], { cwd: dir, windowsHide: true, encoding: "utf8", env: hermeticGitEnv() });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  };
  run(["init", "-q", "-b", "main"]);
  appendFileSync(join(dir, ".git", "config"), "\n[core]\n\tautocrlf = false\n");
  run(["add", "-A"]);
  run([...COMMIT_ARGS, "commit", "-q", "-m", "initial commit"]);
  appendFileSync(join(dir, "README.md"), "\nupdated after commit\n", "utf8");
  writeFileSync(join(dir, "untracked.txt"), "brand new\n", "utf8");
}

/**
 * A git repo where the §8-sensitive `.env` is TRACKED and MODIFIED in the
 * working tree (alongside a safe `src/a.ts`) — the scenario the get_git_diff
 * denylist fix targets: a diff scoped to `.env` must be denied with the §8
 * shape, and an unscoped diff must never surface the `.env` hunks or secret
 * content.
 */
function buildSecretRepo(dir: string): void {
  writeFileSync(join(dir, ".env"), "DATABASE_PASSWORD=topsecret-pw\n", "utf8");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n", "utf8");
  const run = (args: readonly string[]): void => {
    const r = spawnSync("git", [...args], { cwd: dir, windowsHide: true, encoding: "utf8", env: hermeticGitEnv() });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  };
  run(["init", "-q", "-b", "main"]);
  appendFileSync(join(dir, ".git", "config"), "\n[core]\n\tautocrlf = false\n");
  run(["add", "-A"]);
  run([...COMMIT_ARGS, "commit", "-q", "-m", "initial"]);
  // Working-tree changes: a sensitive file and a safe file are both modified.
  appendFileSync(join(dir, ".env"), "ROTATED_SECRET=must-never-leak\n");
  appendFileSync(join(dir, "src", "a.ts"), "export const b = 2;\n");
}

let rig: TestRig;
let sessionId: string;
let nextId = 100;

// git and ripgrep subprocess spawns are intermittently slow on Windows; give the
// tests that spawn them a generous ceiling.
const SLOW_TIMEOUT = 60_000;

// Parsed JSON from tool responses. Tests reach into arbitrary shapes, so a
// permissive alias is pragmatic here (the daemon itself never uses `any`).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

function postHeaders(): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-session-id": sessionId,
    "mcp-protocol-version": "2025-03-26",
  };
}

function sseData(raw: string): Record<string, unknown> {
  const line = raw.split("\n").find((l) => l.startsWith("data: "));
  expect(line, `expected an SSE data line in: ${raw}`).toBeDefined();
  return JSON.parse(line!.slice(6)) as Record<string, unknown>;
}

interface CallOutcome {
  kind: "result" | "protocol-error";
  /** True for isError tool results AND for JSON-RPC error responses. */
  isError: boolean;
  /** Tool result text; empty for JSON-RPC error responses. */
  text: string;
}

async function call(tool: string, args: Record<string, unknown>): Promise<CallOutcome> {
  const res = await fetch(`${rig.handle.url}${MCP_ENDPOINT_PATH}`, {
    method: "POST",
    headers: postHeaders(),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const msg = sseData(await res.text());
  if (msg.error !== undefined) {
    return { kind: "protocol-error", isError: true, text: "" };
  }
  const result = msg.result as { content?: { text?: string }[]; isError?: boolean } | null;
  return { kind: "result", isError: result?.isError === true, text: result?.content?.[0]?.text ?? "" };
}

function resultJson(out: CallOutcome): Json {
  expect(out.kind).toBe("result");
  expect(out.isError).toBe(false);
  return JSON.parse(out.text) as Json;
}

function expectError(out: CallOutcome, code: string): void {
  expect(out.kind).toBe("result");
  expect(out.isError).toBe(true);
  const body = JSON.parse(out.text) as { error?: string };
  expect(body.error).toBe(code);
}

/**
 * The SDK pre-validates tool input and converts validation failures into an
 * isError tool result whose text is its own error message (not a JSON-RPC
 * error). Use this for out-of-range hard-cap rejections.
 */
function expectRejected(out: CallOutcome): void {
  expect(out.kind).toBe("result");
  expect(out.isError).toBe(true);
  expect(out.text).toContain("Invalid arguments for tool");
}

beforeAll(async () => {
  const dataDir = makeTmpDir("repobridge-tools-data-");

  const unindexedRoot = makeTmpDir("repobridge-tools-unindexed-");
  writeFileSync(join(unindexedRoot, "a.ts"), "export const a = 1;\n", "utf8");

  const config: DaemonConfig = { host: "127.0.0.1", port: 0, appDataDir: dataDir, logLevel: "error" };
  const registry = createRepositoryRegistry(dataDir, silentLogger);
  const audit = createAuditRecorder(silentLogger);
  const repo = registry.add({ name: "demo", rootPath: REPO_ROOT });
  registry.setMcpEnabled(repo.id, true);
  const unindexed = registry.add({ name: "unindexed", rootPath: unindexedRoot });
  registry.setMcpEnabled(unindexed.id, true);
  const disabled = registry.add({ name: "disabled", rootPath: REPO_ROOT });
  const secret = registry.add({ name: "secret-git", rootPath: SECRET_REPO_ROOT });
  registry.setMcpEnabled(secret.id, true);

  const indexService = createIndexService({ dataDir, registry, logger: silentLogger });
  await indexService.startIndexing(repo.id);
  expect(registry.get(repo.id).indexStatus).toBe("ready");

  const services = createDaemonServices({ config, logger: silentLogger, registry, audit });
  services.indexService = indexService;

  const handle = await startMcpServer({
    config,
    logger: silentLogger,
    services,
    auditRecorder: audit,
    registerTools: (controller) => {
      expect(registerAllTools(controller, services)).toBe(13);
    },
  });

  rig = { handle, audit, services, config, repoId: repo.id, repoRoot: REPO_ROOT, unindexedRepoId: unindexed.id, disabledRepoId: disabled.id, gitSecretRepoId: secret.id };

  // Establish the MCP session.
  const initRes = await fetch(`${handle.url}${MCP_ENDPOINT_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "tools-test", version: "0.0.0" } },
    }),
  });
  expect(initRes.status).toBe(200);
  await initRes.text();
  sessionId = initRes.headers.get("mcp-session-id")!;
  expect(sessionId).toBeTruthy();
  await fetch(`${handle.url}${MCP_ENDPOINT_PATH}`, {
    method: "POST",
    headers: postHeaders(),
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
}, 60_000);

afterAll(async () => {
  if (rig !== undefined) {
    await rig.services.indexService?.stopWatchers();
    await rig.handle.stop();
    rig.audit.stop();
  }
  cleanup();
}, 30_000);

beforeEach(() => {
  rig.audit.clear();
});

describe("tools/list", () => {
  it("exposes exactly 13 read-only tools with non-trivial descriptions", async () => {
    const res = await fetch(`${rig.handle.url}${MCP_ENDPOINT_PATH}`, {
      method: "POST",
      headers: postHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/list" }),
    });
    expect(res.status).toBe(200);
    const msg = sseData(await res.text());
    const tools = (msg.result as { tools: { name: string; annotations?: { readOnlyHint?: boolean }; description: string }[] }).tools;
    expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
    expect(tools).toHaveLength(13);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.description.length).toBeGreaterThan(60);
    }
    // No write/run/modifying tool slipped in.
    for (const tool of tools) {
      expect(tool.name).not.toMatch(/^(write|run|create|delete|update|edit|modify|commit|push|exec|shell)/);
    }
  });
});

describe("list_repositories", () => {
  it("lists authorised repos with id/name/languages/files/index/git — no paths", async () => {
    const payload = resultJson(await call("list_repositories", {}));
    expect(payload.count).toBe(3); // demo + unindexed + secret-git (disabled is not MCP-authorized)
    const ids = (payload.repositories as { id: string }[]).map((r) => r.id);
    expect(ids).toContain(rig.repoId);
    expect(ids).not.toContain(rig.disabledRepoId);
    const demo = (payload.repositories as Json[]).find((r) => r.id === rig.repoId)!;
    expect(demo.language_summary).toContain("typescript");
    expect(demo.file_count).toBeGreaterThan(3);
    expect(demo.index_status).toBe("ready");
    expect(typeof demo.git_available).toBe("boolean");
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(rig.repoRoot);
    expect(serialized).not.toContain(rig.config.appDataDir);
  }, SLOW_TIMEOUT);
});

describe("get_repository_overview", () => {
  it("reports type, languages, manifests, top-level, tests, branch and index status", async () => {
    const payload = resultJson(await call("get_repository_overview", { repo_id: rig.repoId }));
    expect(payload.repository_type).toBe("node");
    expect(payload.languages).toContain("typescript");
    expect(payload.manifests).toContain("package.json");
    const names = (payload.top_level_entries as { name: string }[]).map((e) => e.name);
    expect(names).toContain("src");
    expect(names).toContain("main.py");
    expect(names).not.toContain("node_modules");
    expect(names).not.toContain(".env");
    expect(payload.file_count).toBeGreaterThan(3);
    expect(payload.test_directories).toContain("src/__tests__");
    expect(payload.git_branch).toBe("main");
    expect(payload.index_status).toBe("ready");
  }, SLOW_TIMEOUT);

  it("gates on a missing repository", async () => {
    expectError(await call("get_repository_overview", { repo_id: "no-such-repo" }), "REPOSITORY_NOT_FOUND");
  });
});

describe("list_directory_tree", () => {
  it("returns a bounded nested listing, skipping ignored and sensitive entries", async () => {
    const payload = resultJson(await call("list_directory_tree", { repo_id: rig.repoId }));
    expect(payload.root).toBe(".");
    const entries = payload.entries as { path: string; name: string; type: string }[];
    expect(entries.length).toBeGreaterThan(3);
    expect(entries.some((e) => e.path === "src" && e.type === "dir")).toBe(true);
    expect(entries.some((e) => e.path === "src/index.ts" && e.type === "file")).toBe(true);
    expect(entries.some((e) => e.name === "node_modules")).toBe(false);
    expect(entries.some((e) => e.name === ".env")).toBe(false);
    expect(payload.truncated).toBe(false);
  });

  it("truncates when max_entries is reached", async () => {
    const payload = resultJson(await call("list_directory_tree", { repo_id: rig.repoId, max_entries: 3 }));
    expect(payload.entries).toHaveLength(3);
    expect(payload.entries_returned).toBe(3);
    expect(payload.truncated).toBe(true);
  });

  it("rejects max_entries beyond the hard 2000 cap", async () => {
    expectRejected(await call("list_directory_tree", { repo_id: rig.repoId, max_entries: 2001 }));
  });

  it("scopes to a subdirectory", async () => {
    const payload = resultJson(await call("list_directory_tree", { repo_id: rig.repoId, path: "src", depth: 1 }));
    expect(payload.root).toBe("src");
    const paths = (payload.entries as { path: string }[]).map((e) => e.path);
    expect(paths.every((p) => p.startsWith("src/"))).toBe(true);
    const scopedEntries = payload.entries as { name: string }[];
    expect(scopedEntries.some((e) => e.name === "__tests__")).toBe(true);
  });

  it("returns FILE_NOT_FOUND for a missing directory", async () => {
    expectError(await call("list_directory_tree", { repo_id: rig.repoId, path: "no-such-dir" }), "FILE_NOT_FOUND");
  });

  it("denies a path escape", async () => {
    expectError(await call("list_directory_tree", { repo_id: rig.repoId, path: "../outside" }), "PATH_OUTSIDE_REPOSITORY");
  });
});

describe("search_code", () => {
  it("finds symbols across the repository", async () => {
    const payload = resultJson(await call("search_code", { repo_id: rig.repoId, query: "OrderService" }));
    expect(["rg", "fts"]).toContain(payload.engine);
    expect(payload.results.length).toBeGreaterThan(0);
    const paths = (payload.results as { path: string }[]).map((r) => r.path);
    expect(paths.some((p) => p === "src/order.ts" || p === "src/index.ts" || p === "src/__tests__/order.test.ts")).toBe(true);
    expect(typeof payload.truncated).toBe("boolean");
    expect(payload.limits.max_results).toBe(50);
    expect(payload.limits.hard_max_results).toBe(200);
  }, SLOW_TIMEOUT);

  it("scopes to a path and never returns sensitive files", async () => {
    const payload = resultJson(await call("search_code", { repo_id: rig.repoId, query: "API_KEY" }));
    const paths = (payload.results as { path: string }[]).map((r) => r.path);
    expect(paths).not.toContain(".env");

    const scoped = resultJson(await call("search_code", { repo_id: rig.repoId, query: "function", path: "src" }));
    const scopedPaths = (scoped.results as { path: string }[]).map((r) => r.path);
    expect(scopedPaths.every((p) => p.startsWith("src/"))).toBe(true);
  }, SLOW_TIMEOUT);

  it("rejects max_results beyond the hard 200 cap and returns at most 200", async () => {
    expectRejected(await call("search_code", { repo_id: rig.repoId, query: "a", max_results: 201 }));

    const payload = resultJson(await call("search_code", { repo_id: rig.repoId, query: "a", max_results: 200 }));
    expect(payload.results.length).toBeLessThanOrEqual(200);
  }, SLOW_TIMEOUT);
});

describe("read_file", () => {
  it("returns numbered lines for a source file", async () => {
    const out = await call("read_file", { repo_id: rig.repoId, path: "src/order.ts" });
    expect(out.kind).toBe("result");
    expect(out.isError).toBe(false);
    const lines = out.text.split("\n");
    expect(lines[0]).toMatch(/^L1 /);
    expect(lines.some((l) => l.includes("class OrderService"))).toBe(true);

    const audit = rig.audit.list()[0]!;
    expect(audit).toBeDefined();
    expect(audit.tool).toBe("read_file");
    expect(audit.repository).toBe(rig.repoId);
    expect(audit.result).toBe("success");
    expect(audit.filesAccessed).toBe(1);
    expect(audit.linesAccessed).toBe(10);
    expect(audit.bytesReturned).toBeGreaterThan(0);
  });

  it("truncates a >1000-line range to 1000 lines with next_start_line", async () => {
    const out = await call("read_file", { repo_id: rig.repoId, path: "large.txt", start_line: 1, end_line: 1100 });
    const lines = out.text.split("\n");
    expect(lines.length).toBe(1001); // 1000 numbered lines + JSON trailer
    expect(lines[0]).toMatch(/^L1 /);
    expect(lines[1000]).toMatch(/^\{"truncated":true,"returned_lines":1000,"next_start_line":1001\}$/);
  });

  it("defaults to 400 lines and truncates", async () => {
    const out = await call("read_file", { repo_id: rig.repoId, path: "large.txt" });
    const lines = out.text.split("\n");
    expect(lines[399]).toMatch(/^L400 /);
    expect(lines[400]).toMatch(/^\{"truncated":true,"returned_lines":400,"next_start_line":401\}$/);
  });

  it("truncates by the 128 KiB byte budget", async () => {
    const out = await call("read_file", { repo_id: rig.repoId, path: "wide.txt" });
    const lines = out.text.split("\n");
    const trailerLine = lines[lines.length - 1]!;
    expect(trailerLine).toMatch(/^\{"truncated":true,"returned_lines":\d+,"next_start_line":\d+\}$/);
    const returned = Number((trailerLine.match(/"returned_lines":(\d+)/) ?? [])[1]);
    expect(returned).toBeGreaterThan(0);
    expect(returned).toBeLessThan(200); // well under the 400-line budget → byte cap hit
    expect(Buffer.byteLength(lines.slice(0, -1).join("\n"))).toBeLessThanOrEqual(128 * 1024 + 4000);
  });

  it("reports truncated when the byte budget drops the file's final line", async () => {
    const out = await call("read_file", { repo_id: rig.repoId, path: "edge.txt", start_line: 1, end_line: 1000 });
    const lines = out.text.split("\n");
    // Lines 1..999 fit in the 128 KiB budget; line 1000 (the file's last) is
    // dropped by the byte cap. The client must be told to page forward instead
    // of believing it saw the whole file.
    expect(lines[lines.length - 1]).toMatch(
      /^\{"truncated":true,"returned_lines":999,"next_start_line":1000\}$/,
    );
  });

  it("denies sensitive files with the §8 shape", async () => {
    const out = await call("read_file", { repo_id: rig.repoId, path: ".env" });
    expect(out.kind).toBe("result");
    expect(out.isError).toBe(true);
    const body = JSON.parse(out.text) as { error: string; path: string; message: string };
    expect(body.error).toBe("sensitive_file_denied");
    expect(body.path).toBe(".env");
    expect(body.message).toBe("This file is protected by RepoBridge security policy.");

    const audit = rig.audit.list()[0]!;
    expect(audit.result).toBe("denied");
    expect(audit.deniedReason).toBe("sensitive_file_denied");
  });

  it("denies binary files with BINARY_FILE", async () => {
    expectError(await call("read_file", { repo_id: rig.repoId, path: "assets/logo.png" }), "BINARY_FILE");
  });

  it("returns FILE_NOT_FOUND for a missing file", async () => {
    expectError(await call("read_file", { repo_id: rig.repoId, path: "src/nope.ts" }), "FILE_NOT_FOUND");
  });

  it("denies a path escape", async () => {
    expectError(await call("read_file", { repo_id: rig.repoId, path: "../../outside.txt" }), "PATH_OUTSIDE_REPOSITORY");
  });
});

describe("get_file_symbols", () => {
  it("lists a file's symbols grouped by parent", async () => {
    const payload = resultJson(await call("get_file_symbols", { repo_id: rig.repoId, path: "src/order.ts" }));
    expect(payload.path).toBe("src/order.ts");
    expect(payload.symbol_count).toBeGreaterThanOrEqual(3);
    const symbols = payload.symbols as string[];
    expect(symbols[0]).toMatch(/^OrderService class  L\d+-L\d+$/);
    expect(symbols.some((s) => /^  add\(\) method  L\d+-L\d+$/.test(s))).toBe(true);
    expect(symbols.some((s) => /^  summary\(\) method  L\d+-L\d+$/.test(s))).toBe(true);
  });

  it("returns an empty symbol list for a file without symbols", async () => {
    const payload = resultJson(await call("get_file_symbols", { repo_id: rig.repoId, path: "large.txt" }));
    expect(payload.symbols).toEqual([]);
    expect(payload.symbol_count).toBe(0);
  });

  it("returns INDEX_NOT_READY for an unindexed repository", async () => {
    expectError(await call("get_file_symbols", { repo_id: rig.unindexedRepoId, path: "a.ts" }), "INDEX_NOT_READY");
  });
});

describe("find_symbol", () => {
  it("finds a class by name", async () => {
    const payload = resultJson(await call("find_symbol", { repo_id: rig.repoId, query: "OrderService" }));
    expect(payload.total).toBeGreaterThan(0);
    const hit = (payload.results as { name: string; kind: string; path: string; start_line?: number }[]).find(
      (r) => r.name === "OrderService",
    );
    expect(hit).toBeDefined();
    expect(hit!.kind).toBe("class");
    expect(hit!.path).toBe("src/order.ts");
    expect(hit!.start_line).toBe(1);
    expect(payload.truncated).toBe(false);
  });

  it("filters by kind", async () => {
    const payload = resultJson(await call("find_symbol", { repo_id: rig.repoId, query: "Order", kind: "class" }));
    const kinds = (payload.results as { kind: string }[]).map((r) => r.kind);
    expect(kinds.length).toBeGreaterThan(0);
    expect(kinds.every((k) => k === "class")).toBe(true);
  });
});

describe("find_references", () => {
  it("finds references to a symbol", async () => {
    const payload = resultJson(await call("find_references", { repo_id: rig.repoId, symbol: "OrderService" }));
    expect(payload.total).toBeGreaterThan(0);
    const paths = (payload.results as { path: string; approximate: boolean }[]).map((r) => r.path);
    expect(paths.some((p) => p.startsWith("src/"))).toBe(true);
    for (const r of payload.results as { approximate: boolean }[]) {
      expect(typeof r.approximate).toBe("boolean");
    }
  });

  it("denies a sensitive path scope with the §8 shape", async () => {
    const out = await call("find_references", { repo_id: rig.repoId, symbol: "OrderService", path: ".env" });
    expect(out.kind).toBe("result");
    expect(out.isError).toBe(true);
    const body = JSON.parse(out.text) as { error: string; path: string };
    expect(body.error).toBe("sensitive_file_denied");
    expect(body.path).toBe(".env");
  });
});

describe("trace_dependencies", () => {
  it("traces what a file depends on", async () => {
    const payload = resultJson(await call("trace_dependencies", { repo_id: rig.repoId, path: "src/index.ts" }));
    expect(payload.path).toBe("src/index.ts");
    expect(payload.direction).toBe("dependencies");
    expect(payload.nodes.length).toBeGreaterThan(0);
    expect(payload.nodes[0]).toEqual({ path: "src/index.ts", depth: 0 });
    expect(Array.isArray(payload.edges)).toBe(true);
    expect(payload.truncated).toEqual({ depth: false, nodes: false });
  });

  it("rejects depth beyond the hard cap of 5", async () => {
    expectRejected(await call("trace_dependencies", { repo_id: rig.repoId, path: "src/index.ts", depth: 6 }));
  });

  it("returns FILE_NOT_FOUND for an unknown file", async () => {
    expectError(await call("trace_dependencies", { repo_id: rig.repoId, path: "src/ghost.ts" }), "FILE_NOT_FOUND");
  });

  it("denies a sensitive path with the §8 shape", async () => {
    const out = await call("trace_dependencies", { repo_id: rig.repoId, path: ".env" });
    expect(out.kind).toBe("result");
    expect(out.isError).toBe(true);
    const body = JSON.parse(out.text) as { error: string; path: string };
    expect(body.error).toBe("sensitive_file_denied");
    expect(body.path).toBe(".env");
  });
});

describe("git tools", () => {
  it("get_git_status reports branch and working-tree changes", async () => {
    const payload = resultJson(await call("get_git_status", { repo_id: rig.repoId }));
    expect(payload.branch).toBe("main");
    expect(payload.has_remote).toBe(false);
    const unstaged = payload.unstaged as { path: string; status: string }[];
    expect(unstaged.some((f) => f.path === "README.md" && f.status === "modified")).toBe(true);
    expect(payload.untracked).toContain("untracked.txt");
    expect(payload.ahead_behind).toBeNull();
  }, SLOW_TIMEOUT);

  it("get_git_diff returns changed files, stats and diff text", async () => {
    const payload = resultJson(await call("get_git_diff", { repo_id: rig.repoId }));
    expect(payload.truncated).toBe(false);
    expect(payload.stats.files_changed).toBeGreaterThan(0);
    const changed = (payload.changed_files as { path: string }[]).map((f) => f.path);
    expect(changed).toContain("README.md");
    expect(payload.diff as string).toContain("updated after commit");
  }, SLOW_TIMEOUT);

  it("get_git_diff scopes to a path", async () => {
    const payload = resultJson(await call("get_git_diff", { repo_id: rig.repoId, path: "README.md" }));
    expect(payload.diff as string).toContain("updated after commit");
    expect(payload.stats.files_changed).toBe(1);
  }, SLOW_TIMEOUT);

  it("get_git_diff denies a sensitive path scope with the §8 shape", async () => {
    const out = await call("get_git_diff", { repo_id: rig.gitSecretRepoId, path: ".env" });
    expect(out.kind).toBe("result");
    expect(out.isError).toBe(true);
    const body = JSON.parse(out.text) as { error: string; path: string; message: string };
    expect(body.error).toBe("sensitive_file_denied");
    expect(body.path).toBe(".env");
    expect(body.message).toBe("This file is protected by RepoBridge security policy.");
  }, SLOW_TIMEOUT);

  it("get_git_diff never returns sensitive-file hunks in an unscoped diff", async () => {
    const payload = resultJson(await call("get_git_diff", { repo_id: rig.gitSecretRepoId }));
    const paths = (payload.changed_files as { path: string }[]).map((f) => f.path);
    expect(paths).not.toContain(".env");
    expect(paths).toContain("src/a.ts");
    expect(payload.stats.files_changed).toBe(1);
    const diff = payload.diff as string;
    expect(diff).toContain("src/a.ts");
    expect(diff).not.toContain("DATABASE_PASSWORD");
    expect(diff).not.toContain("must-never-leak");
  }, SLOW_TIMEOUT);

  it("get_git_log denies a sensitive path scope with the §8 shape", async () => {
    const out = await call("get_git_log", { repo_id: rig.repoId, path: ".env" });
    expect(out.kind).toBe("result");
    expect(out.isError).toBe(true);
    const body = JSON.parse(out.text) as { error: string; path: string };
    expect(body.error).toBe("sensitive_file_denied");
    expect(body.path).toBe(".env");
  }, SLOW_TIMEOUT);

  it("get_git_status never names sensitive paths in its changed lists", async () => {
    const payload = resultJson(await call("get_git_status", { repo_id: rig.gitSecretRepoId }));
    const unstagedPaths = (payload.unstaged as { path: string }[]).map((f) => f.path);
    expect(unstagedPaths).not.toContain(".env");
    expect(unstagedPaths).toContain("src/a.ts");
  }, SLOW_TIMEOUT);

  it("get_git_log returns commits with the documented shape", async () => {
    const payload = resultJson(await call("get_git_log", { repo_id: rig.repoId }));
    expect(payload.commits.length).toBeGreaterThan(0);
    const first = (payload.commits as { hash: string; short_hash: string; author: string; date: string; subject: string }[])[0]!;
    expect(first.hash).toMatch(/^[0-9a-f]{40}$/);
    expect(first.short_hash).toMatch(/^[0-9a-f]{7,}$/);
    expect(typeof first.author).toBe("string");
    expect(new Date(first.date).getTime()).toBeGreaterThan(0);
    expect(first.subject).toBe("initial commit");
    expect(payload.truncated).toBe(false);
  }, SLOW_TIMEOUT);

  it("get_git_log accepts max_count up to 100", async () => {
    expectRejected(await call("get_git_log", { repo_id: rig.repoId, max_count: 101 }));
    const payload = resultJson(await call("get_git_log", { repo_id: rig.repoId, max_count: 100 }));
    expect(payload.commits.length).toBeGreaterThan(0);
    expect(payload.commits.length).toBeLessThanOrEqual(100);
  }, SLOW_TIMEOUT);

  it("reports GIT_UNAVAILABLE for a non-git repository", async () => {
    expectError(await call("get_git_status", { repo_id: rig.unindexedRepoId }), "GIT_UNAVAILABLE");
  }, SLOW_TIMEOUT);
});

describe("get_index_status", () => {
  it("reports the indexed state of a ready repository", async () => {
    const payload = resultJson(await call("get_index_status", { repo_id: rig.repoId }));
    expect(payload.index_status).toBe("ready");
    expect(payload.indexed_files).toBeGreaterThan(3);
    expect(payload.symbols).toBeGreaterThan(0);
    expect(Array.isArray(payload.supported_languages)).toBe(true);
    expect(payload.supported_languages).toContain("typescript");
  });

  it("reports the state of an unindexed repository without failing", async () => {
    const payload = resultJson(await call("get_index_status", { repo_id: rig.unindexedRepoId }));
    expect(payload.index_status).toBe("not_indexed");
    expect(payload.indexed_files).toBe(0);
  });
});

describe("access gating", () => {
  it("REPOSITORY_NOT_FOUND for an unknown repo on every gated tool", async () => {
    for (const tool of [
      "get_repository_overview",
      "list_directory_tree",
      "search_code",
      "read_file",
      "get_file_symbols",
      "find_symbol",
      "find_references",
      "trace_dependencies",
      "get_git_status",
      "get_git_diff",
      "get_git_log",
      "get_index_status",
    ]) {
      const args: Record<string, unknown> = { repo_id: "no-such-repo" };
      if (tool === "search_code") args.query = "x";
      if (tool === "read_file" || tool === "get_file_symbols") args.path = "src/order.ts";
      if (tool === "find_symbol") args.query = "OrderService";
      if (tool === "find_references") args.symbol = "OrderService";
      if (tool === "trace_dependencies") args.path = "src/index.ts";
      if (tool === "get_git_diff" || tool === "get_git_log") args.path = "README.md";
      expectError(await call(tool, args), "REPOSITORY_NOT_FOUND");
    }
  });

  it("REPOSITORY_DISABLED for a repo that is not MCP-enabled", async () => {
    expectError(await call("list_directory_tree", { repo_id: rig.disabledRepoId }), "REPOSITORY_DISABLED");
    expectError(await call("read_file", { repo_id: rig.disabledRepoId, path: "src/order.ts" }), "REPOSITORY_DISABLED");
  });

  it("rejects unknown tools as structured errors, not crashes", async () => {
    const out = await call("no_such_tool", {});
    expect(out.kind).toBe("result");
    expect((out as { isError: boolean }).isError).toBe(true);
  });
});

describe("audit", () => {
  it("records an entry per call with tool, repo, result and input summary", async () => {
    await call("find_symbol", { repo_id: rig.repoId, query: "OrderService" });
    const audit = rig.audit.list()[0]!;
    expect(audit).toBeDefined();
    expect(audit.tool).toBe("find_symbol");
    expect(audit.repository).toBe(rig.repoId);
    expect(audit.result).toBe("success");
    expect(audit.inputSummary).toContain("repo=");
    expect(audit.inputSummary).toContain("query=OrderService");
    expect(audit.durationMs).toBeGreaterThanOrEqual(0);
    expect(audit.timestamp).toBeTruthy();
    // Never file contents.
    expect(audit.inputSummary).not.toContain("secret-value");
  });

  it("records denied_reason on denials", async () => {
    await call("read_file", { repo_id: rig.repoId, path: ".env" });
    await call("read_file", { repo_id: rig.repoId, path: "../../escape.ts" });
    await call("read_file", { repo_id: rig.repoId, path: "assets/logo.png" });
    const events = rig.audit.list();
    expect(events.map((e) => e.deniedReason)).toContain("sensitive_file_denied");
    expect(events.map((e) => e.deniedReason)).toContain("path_outside_repository");
    expect(events.map((e) => e.deniedReason)).toContain("binary_file");
  });
});
