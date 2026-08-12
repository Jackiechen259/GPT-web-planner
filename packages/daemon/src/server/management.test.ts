/**
 * Management API tests (plan §53, §54, Task 19): Bearer auth (fail-closed,
 * constant-time), repository CRUD, index-status, activity, settings, templates.
 *
 * Hermetic: every server runs on an ephemeral port with a temp data dir and a
 * test management secret; the audit/settings/registry stores are real (SQLite /
 * JSON in the temp dir) so persistence is exercised end-to-end. No repository
 * is actually indexed — the index-status test reads the registry status of a
 * never-indexed repository.
 */
import { afterAll, describe, expect, it } from "bun:test";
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
  MAX_READ_LINES,
  MAX_SEARCH_RESULTS,
} from "@repobridge/shared";
import { BUILTIN_PROMPT_TEMPLATES } from "@repobridge/prompts";
import { createAuditStore, type AuditStore } from "../audit/store.js";
import type { DaemonConfig } from "../config/index.js";
import { createSettingsStore, type SettingsStore } from "../config/settings.js";
import type { GitService } from "../git/index.js";
import { createIndexService, type IndexService } from "../indexer/service.js";
import { createLogger } from "../logging/index.js";
import { createRepositoryRegistry, type RepositoryRegistry } from "../repository/registry.js";
import type { PromptTemplate, PromptTemplateProvider } from "../services.js";
import { startServer, type ServerHandle } from "./index.js";
import { registerManagementRoutes } from "./management.js";

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs) {
    // Windows may still hold the audit sqlite / index db files briefly after
    // the last server stops; retry before giving up.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        Bun.sleepSync(50);
      }
    }
  }
});

const silentLogger = createLogger({ level: "error", console: false });

const TEST_SECRET = "test-management-secret";

/** The six real built-in templates from @repobridge/prompts (5 + setup-test). */
const REAL_PROMPTS: PromptTemplateProvider = { templates: () => BUILTIN_PROMPT_TEMPLATES };

/**
 * Hermetic git facade for the status route. The real service spawns `git
 * --version` (up to a 5s probe); a stub keeps the route test fast and
 * environment-independent — the management API only ever calls `isAvailable`.
 */
const STUB_GIT: GitService = {
  isAvailable: async () => true,
  getStatus: async () => {
    throw new Error("getStatus is not used in management tests");
  },
  getDiff: async () => {
    throw new Error("getDiff is not used in management tests");
  },
  getLog: async () => {
    throw new Error("getLog is not used in management tests");
  },
};

/** A running management test server plus the stores it was built from. */
interface Harness {
  url: string;
  handle: ServerHandle;
  dataDir: string;
  registry: RepositoryRegistry;
  audit: AuditStore;
  settings: SettingsStore;
  /** Stops the server and closes the audit database + index watchers. */
  stop(): Promise<void>;
}

interface HarnessOptions {
  /** Reuse an existing data dir (for persistence-across-restart tests). */
  dataDir?: string;
  /** Wire a real index service (index-status / index routes). */
  index?: boolean;
  /** Wire a real read-only git service (status.gitAvailable). */
  git?: boolean;
  /** Template provider; defaults to the real @repobridge/prompts, null disables it. */
  prompts?: PromptTemplateProvider | null;
  /** Management secret; defaults to TEST_SECRET. */
  managementSecret?: string;
}

function startMgmtServer(options: HarnessOptions = {}): Harness {
  const logger = silentLogger;
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "repobridge-mgmt-test-"));
  if (options.dataDir === undefined) tmpDirs.push(dataDir);

  const config: DaemonConfig = {
    host: "127.0.0.1",
    port: 0,
    appDataDir: dataDir,
    logLevel: "error",
    managementSecret: options.managementSecret ?? TEST_SECRET,
  };

  const registry = createRepositoryRegistry(dataDir, logger);
  const settings = createSettingsStore({ dataDir, logger });
  const audit = createAuditStore({ dataDir, logger, maxRetentionDays: 30 });
  const index: IndexService | undefined = options.index
    ? createIndexService({ dataDir, registry, logger })
    : undefined;
  const git = options.git ? STUB_GIT : undefined;

  // undefined → the real @repobridge/prompts templates; null → no provider
  // (empty list); a provider → used verbatim. Written as an if-chain so TS
  // narrows the discriminated case.
  let prompts: (() => PromptTemplateProvider | undefined) | undefined;
  if (options.prompts === undefined) {
    prompts = () => REAL_PROMPTS;
  } else if (options.prompts === null) {
    prompts = undefined;
  } else {
    // Capture the narrowed value in a const — TS resets property narrowing on
    // `options` inside a closure, so a direct `() => options.prompts` would
    // re-widen the type to include null.
    const provider = options.prompts;
    prompts = () => provider;
  }

  const handler = registerManagementRoutes({
    services: {
      config,
      logger,
      registry,
      audit,
      settings,
      index: index === undefined ? undefined : () => index,
      gitService: git === undefined ? undefined : () => git,
      prompts,
    },
  });

  const handle = startServer(config, logger, { managementHandler: handler });
  return {
    url: handle.url,
    handle,
    dataDir,
    registry,
    audit,
    settings,
    // Close the SQLite audit handle and any index watchers so Windows can
    // release the temp dir during afterAll cleanup.
    stop: async () => {
      await handle.stop();
      await index?.stopWatchers();
      audit.stop();
    },
  };
}

/**
 * Fetches a management route. `secret` is the Bearer secret to present; pass
 * `null` to omit the header entirely. JSON bodies get a JSON content type.
 */
async function api(
  base: string,
  path: string,
  init: RequestInit = {},
  secret: string | null = TEST_SECRET,
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (secret !== null) headers.set("authorization", `Bearer ${secret}`);
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return fetch(`${base}${path}`, { ...init, headers });
}

/** Polls `fn` until it returns true (e.g. a background index scan finishing). */
async function waitFor(fn: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!(await fn())) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Every management route, as method + representative path, for the 401 matrix. */
const ALL_ROUTES: readonly { method: string; path: string; body?: unknown }[] = [
  { method: "GET", path: "/api/status" },
  { method: "GET", path: "/api/repositories" },
  { method: "POST", path: "/api/repositories", body: { rootPath: "." } },
  { method: "PATCH", path: "/api/repositories/repo-1", body: { enabled: true } },
  { method: "DELETE", path: "/api/repositories/repo-1" },
  { method: "POST", path: "/api/repositories/repo-1/index" },
  { method: "GET", path: "/api/repositories/repo-1/index-status" },
  { method: "GET", path: "/api/activity" },
  { method: "DELETE", path: "/api/activity", body: {} },
  { method: "GET", path: "/api/settings" },
  { method: "PUT", path: "/api/settings", body: {} },
  { method: "GET", path: "/api/templates" },
];

describe("management API — authentication (fail-closed, constant-time)", () => {
  it("leaves /health unauthenticated", async () => {
    const h = startMgmtServer();
    const res = await fetch(`${h.url}/health`);
    expect(res.status).toBe(200);
    await h.stop();
  });

  it("denies every /api route without a Bearer token (401)", async () => {
    const h = startMgmtServer();
    for (const route of ALL_ROUTES) {
      const res = await api(h.url, route.path, { method: route.method, body: route.body ? JSON.stringify(route.body) : undefined }, null);
      expect(res.status, `${route.method} ${route.path}`).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized", message: "Unauthorized." });
    }
    await h.stop();
  });

  it("denies every /api route with a wrong Bearer token (401)", async () => {
    const h = startMgmtServer();
    for (const route of ALL_ROUTES) {
      const res = await api(h.url, route.path, { method: route.method, body: route.body ? JSON.stringify(route.body) : undefined }, "wrong-secret");
      expect(res.status, `${route.method} ${route.path}`).toBe(401);
    }
    await h.stop();
  });

  it("denies /api routes when no management secret is configured (fail-closed)", async () => {
    const h = startMgmtServer({ managementSecret: undefined });
    for (const route of ALL_ROUTES) {
      const res = await api(h.url, route.path, { method: route.method, body: route.body ? JSON.stringify(route.body) : undefined }, "anything");
      expect(res.status, `${route.method} ${route.path}`).toBe(401);
    }
    await h.stop();
  });

  it("never echoes the secret in a response body", async () => {
    const h = startMgmtServer();
    const res = await api(h.url, "/api/status");
    const text = await res.text();
    expect(text).not.toContain(TEST_SECRET);
    await h.stop();
  });

  it("rejects a Bearer token with equal char count but different byte count (401, not 500)", async () => {
    const h = startMgmtServer();
    // Same UTF-16 code-unit count as the secret, but accented Latin-1 chars
    // ("é" = 1 code unit, 2 UTF-8 bytes) make the buffers differ in byte length
    // — timingSafeEqual would throw a RangeError (→ 500) unless the compare
    // guards on byte length. Latin-1 chars are also legal in HTTP header values.
    const sameCharCount = "é".repeat(TEST_SECRET.length - 1) + "x";
    expect(sameCharCount.length).toBe(TEST_SECRET.length);
    expect(Buffer.byteLength(sameCharCount)).not.toBe(Buffer.byteLength(TEST_SECRET));
    const res = await api(h.url, "/api/status", {}, sameCharCount);
    expect(res.status).toBe(401);
    await h.stop();
  });
});

describe("management API — status", () => {
  it("reports version, pid, uptime, port and indexer idle state", async () => {
    const h = startMgmtServer();
    const res = await api(h.url, "/api/status");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(typeof body.version).toBe("string");
    expect(body.pid).toBe(process.pid);
    expect(typeof body.uptimeMs).toBe("number");
    expect(body.port).toBe(h.handle.port);
    expect(body.indexerIdle).toBe(true); // no repository is indexing
    await h.stop();
  });

  it("reports git availability as a boolean when the git service is wired", async () => {
    const h = startMgmtServer({ git: true });
    const res = await api(h.url, "/api/status");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.gitAvailable).toBe(true);
    await h.stop();
  });
});

describe("management API — repository CRUD", () => {
  it("adds a repository (201), lists it, patches it and deletes it", async () => {
    const h = startMgmtServer();
    const rootDir = mkdtempSync(join(h.dataDir, "repo-root-"));
    tmpDirs.push(rootDir);

    const addRes = await api(h.url, "/api/repositories", {
      method: "POST",
      body: JSON.stringify({ name: "sample", rootPath: rootDir }),
    });
    expect(addRes.status).toBe(201);
    const repo = (await addRes.json()) as Record<string, unknown>;
    expect(typeof repo.id).toBe("string");
    expect(repo.name).toBe("sample");
    expect(repo.canonicalRootPath).toBe(rootDir);
    expect(repo.enabled).toBe(true);
    expect(repo.mcpEnabled).toBe(false);
    const id = repo.id as string;

    const listRes = await api(h.url, "/api/repositories");
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { repositories: unknown[] };
    expect(listed.repositories).toHaveLength(1);
    expect((listed.repositories[0] as { id: string }).id).toBe(id);

    const patchRes = await api(h.url, `/api/repositories/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false, mcpEnabled: true }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as Record<string, unknown>;
    expect(patched.enabled).toBe(false);
    expect(patched.mcpEnabled).toBe(true);

    const delRes = await api(h.url, `/api/repositories/${id}`, { method: "DELETE" });
    expect(delRes.status).toBe(204);

    const after = (await (await api(h.url, "/api/repositories")).json()) as { repositories: unknown[] };
    expect(after.repositories).toHaveLength(0);
    await h.stop();
  });

  it("rejects a POST with a missing or non-existent root path (400)", async () => {
    const h = startMgmtServer();
    const missing = join(h.dataDir, "does-not-exist-xyz");
    const res = await api(h.url, "/api/repositories", {
      method: "POST",
      body: JSON.stringify({ rootPath: missing }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("invalid_root");
    await h.stop();
  });

  it("returns 404 for PATCH/DELETE of an unknown repository", async () => {
    const h = startMgmtServer();
    const patch = await api(h.url, "/api/repositories/nope", {
      method: "PATCH",
      body: JSON.stringify({ enabled: true }),
    });
    expect(patch.status).toBe(404);
    const del = await api(h.url, "/api/repositories/nope", { method: "DELETE" });
    expect(del.status).toBe(404);
    await h.stop();
  });

  it("rejects a non-boolean patch field with 400", async () => {
    const h = startMgmtServer();
    const rootDir = mkdtempSync(join(h.dataDir, "repo-root-"));
    tmpDirs.push(rootDir);
    const addRes = await api(h.url, "/api/repositories", {
      method: "POST",
      body: JSON.stringify({ rootPath: rootDir }),
    });
    const id = ((await addRes.json()) as { id: string }).id;
    const res = await api(h.url, `/api/repositories/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: "yes" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("invalid_input");
    await h.stop();
  });
});

describe("management API — indexing", () => {
  it("reports a never-indexed repository as not_indexed", async () => {
    const h = startMgmtServer({ index: true });
    const rootDir = mkdtempSync(join(h.dataDir, "repo-root-"));
    tmpDirs.push(rootDir);
    const addRes = await api(h.url, "/api/repositories", {
      method: "POST",
      body: JSON.stringify({ rootPath: rootDir }),
    });
    const id = ((await addRes.json()) as { id: string }).id;

    const res = await api(h.url, `/api/repositories/${id}/index-status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.repositoryId).toBe(id);
    expect(body.indexStatus).toBe("not_indexed");
    expect(body.indexedFiles).toBe(0);
    await h.stop();
  });

  it("returns 404 for index-status of an unknown repository", async () => {
    const h = startMgmtServer({ index: true });
    const res = await api(h.url, "/api/repositories/nope/index-status");
    expect(res.status).toBe(404);
    await h.stop();
  });

  it("POST /api/repositories/:id/index returns 202 and indexes the repository", async () => {
    const h = startMgmtServer({ index: true });
    const rootDir = mkdtempSync(join(h.dataDir, "repo-root-"));
    tmpDirs.push(rootDir);
    writeFileSync(join(rootDir, "a.ts"), "export function a() { return 1; }\n", "utf8");
    const addRes = await api(h.url, "/api/repositories", {
      method: "POST",
      body: JSON.stringify({ rootPath: rootDir }),
    });
    const id = ((await addRes.json()) as { id: string }).id;

    const res = await api(h.url, `/api/repositories/${id}/index`, { method: "POST" });
    expect(res.status).toBe(202);
    expect(((await res.json()) as { status: string }).status).toBe("indexing");

    // Let the background scan finish so the watcher/db are torn down cleanly
    // during h.stop() (no orphaned file handles on Windows).
    await waitFor(async () => {
      const status = await api(h.url, `/api/repositories/${id}/index-status`);
      return ((await status.json()) as { indexStatus: string }).indexStatus === "ready";
    });
    await h.stop();
  });

  it("returns 404 for POST index of an unknown repository", async () => {
    const h = startMgmtServer({ index: true });
    const res = await api(h.url, "/api/repositories/nope/index", { method: "POST" });
    expect(res.status).toBe(404);
    await h.stop();
  });

  it("returns 409 when the repository is already indexing", async () => {
    const h = startMgmtServer({ index: true });
    const rootDir = mkdtempSync(join(h.dataDir, "repo-root-"));
    tmpDirs.push(rootDir);
    const addRes = await api(h.url, "/api/repositories", {
      method: "POST",
      body: JSON.stringify({ rootPath: rootDir }),
    });
    const id = ((await addRes.json()) as { id: string }).id;
    // Simulate an in-flight index deterministically: a real scan can finish
    // before the second request lands, which would skip the 409 branch.
    h.registry.setIndexStatus(id, "indexing");

    const res = await api(h.url, `/api/repositories/${id}/index`, { method: "POST" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("already_indexing");
    await h.stop();
  });
});

describe("management API — activity", () => {
  function seedActivity(audit: AuditStore): void {
    const now = Date.now();
    audit.record({
      timestamp: new Date(now - 5000).toISOString(),
      tool: "read_file",
      repository: "repo-1",
      inputSummary: "read src/a.ts",
      filesAccessed: 1,
      linesAccessed: 4,
      bytesReturned: 200,
      durationMs: 3,
      result: "success",
    });
    audit.record({
      timestamp: new Date(now - 1000).toISOString(),
      tool: "search_code",
      repository: "repo-1",
      inputSummary: "search for auth",
      filesAccessed: 2,
      linesAccessed: 0,
      bytesReturned: 300,
      durationMs: 7,
      result: "denied",
    });
  }

  it("lists seeded events newest-first and filters by tool/result", async () => {
    const h = startMgmtServer();
    seedActivity(h.audit);

    const all = await api(h.url, "/api/activity");
    expect(all.status).toBe(200);
    const allBody = (await all.json()) as { events: { tool: string }[]; total: number };
    expect(allBody.total).toBe(2);
    expect(allBody.events.map((e) => e.tool)).toEqual(["search_code", "read_file"]);

    const byTool = await api(h.url, "/api/activity?tool=search_code");
    expect(((await byTool.json()) as { total: number }).total).toBe(1);

    const byResult = await api(h.url, "/api/activity?result=denied");
    expect(((await byResult.json()) as { total: number }).total).toBe(1);
    await h.stop();
  });

  it("rejects an invalid result filter with 400", async () => {
    const h = startMgmtServer();
    const res = await api(h.url, "/api/activity?result=bogus");
    expect(res.status).toBe(400);
    await h.stop();
  });

  it("clears activity and returns an empty list afterwards", async () => {
    const h = startMgmtServer();
    seedActivity(h.audit);
    const del = await api(h.url, "/api/activity", { method: "DELETE", body: JSON.stringify({}) });
    expect(del.status).toBe(204);
    const after = await api(h.url, "/api/activity");
    expect(((await after.json()) as { total: number }).total).toBe(0);
    await h.stop();
  });

  it("clears only events older than the olderThan cutoff", async () => {
    const h = startMgmtServer();
    seedActivity(h.audit); // read_file at now-5000ms, search_code at now-1000ms
    const del = await api(h.url, "/api/activity", {
      method: "DELETE",
      body: JSON.stringify({ olderThan: Date.now() - 3000 }),
    });
    expect(del.status).toBe(204);
    const after = await api(h.url, "/api/activity");
    const body = (await after.json()) as { events: { tool: string }[]; total: number };
    expect(body.total).toBe(1);
    expect(body.events.map((e) => e.tool)).toEqual(["search_code"]);
    await h.stop();
  });

  it("rejects a non-numeric offset or limit with 400 instead of 500", async () => {
    const h = startMgmtServer();
    const badOffset = await api(h.url, "/api/activity?offset=abc");
    expect(badOffset.status).toBe(400);
    expect(((await badOffset.json()) as { error: string }).error).toBe("invalid_input");
    const badLimit = await api(h.url, "/api/activity?limit=nope");
    expect(badLimit.status).toBe(400);
    const ok = await api(h.url, "/api/activity?offset=0&limit=5");
    expect(ok.status).toBe(200);
    await h.stop();
  });
});

describe("management API — settings", () => {
  it("GET returns the plan §49/§50 defaults", async () => {
    const h = startMgmtServer();
    const res = await api(h.url, "/api/settings");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.maxReadLines).toBe(MAX_READ_LINES);
    expect(body.hardMaxReadLines).toBe(HARD_MAX_READ_LINES);
    expect(body.maxReadBytes).toBe(MAX_READ_BYTES);
    expect(body.maxSearchResults).toBe(MAX_SEARCH_RESULTS);
    expect(body.hardMaxSearchResults).toBe(HARD_MAX_SEARCH_RESULTS);
    expect(body.maxDirectoryEntries).toBe(MAX_DIRECTORY_ENTRIES);
    expect(body.hardMaxDirectoryEntries).toBe(HARD_MAX_DIRECTORY_ENTRIES);
    expect(body.maxDependencyNodes).toBe(MAX_DEPENDENCY_NODES);
    expect(body.maxDependencyDepth).toBe(MAX_DEPENDENCY_DEPTH);
    expect(body.maxGitDiffBytes).toBe(MAX_GIT_DIFF_BYTES);
    expect(body.auditRetentionDays).toBe(30);
    expect(body.symlinkPolicy).toBe("block");
    expect(body.hiddenFilePolicy).toBe("index");
    await h.stop();
  });

  it("PUT applies a valid partial update and GET reflects it", async () => {
    const h = startMgmtServer();
    const put = await api(h.url, "/api/settings", {
      method: "PUT",
      body: JSON.stringify({ maxReadLines: 100, auditRetentionDays: 7 }),
    });
    expect(put.status).toBe(200);
    const updated = (await put.json()) as Record<string, unknown>;
    expect(updated.maxReadLines).toBe(100);
    expect(updated.auditRetentionDays).toBe(7);
    expect(updated.hardMaxReadLines).toBe(HARD_MAX_READ_LINES); // untouched field kept

    const get = await api(h.url, "/api/settings");
    expect(((await get.json()) as Record<string, unknown>).maxReadLines).toBe(100);
    await h.stop();
  });

  it("rejects out-of-bounds values with 400 invalid_settings", async () => {
    const h = startMgmtServer();
    const zero = await api(h.url, "/api/settings", {
      method: "PUT",
      body: JSON.stringify({ maxReadLines: 0 }),
    });
    expect(zero.status).toBe(400);
    expect(((await zero.json()) as { error: string }).error).toBe("invalid_settings");

    const over = await api(h.url, "/api/settings", {
      method: "PUT",
      body: JSON.stringify({ maxReadLines: 1_000_001 }),
    });
    expect(over.status).toBe(400);

    const softOverHard = await api(h.url, "/api/settings", {
      method: "PUT",
      body: JSON.stringify({ maxReadLines: 2000, hardMaxReadLines: 1000 }),
    });
    expect(softOverHard.status).toBe(400);

    const unknownKey = await api(h.url, "/api/settings", {
      method: "PUT",
      body: JSON.stringify({ bogus: 1 }),
    });
    expect(unknownKey.status).toBe(400);
    await h.stop();
  });

  it("persists a PUT across a daemon restart", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "repobridge-mgmt-reopen-"));
    tmpDirs.push(dataDir);

    const first = startMgmtServer({ dataDir });
    const put = await api(first.url, "/api/settings", {
      method: "PUT",
      body: JSON.stringify({ maxReadLines: 100 }),
    });
    expect(put.status).toBe(200);
    await first.stop();

    const second = startMgmtServer({ dataDir });
    const get = await api(second.url, "/api/settings");
    expect(get.status).toBe(200);
    expect(((await get.json()) as Record<string, unknown>).maxReadLines).toBe(100);
    await second.stop();
  });
});

describe("management API — prompt templates", () => {
  it("GET /api/templates returns the six built-in templates (5 + setup-test)", async () => {
    const h = startMgmtServer();
    const res = await api(h.url, "/api/templates");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { templates: PromptTemplate[] };
    expect(body.templates).toHaveLength(BUILTIN_PROMPT_TEMPLATES.length);
    for (const t of body.templates) {
      expect(typeof t.id).toBe("string");
      expect(typeof t.name).toBe("string");
      expect(typeof t.description).toBe("string");
      expect(typeof t.template).toBe("string");
    }
    expect(body.templates.map((t) => t.id)).toEqual(BUILTIN_PROMPT_TEMPLATES.map((t) => t.id));
    // The verbatim texts with their plan placeholders make it through the wire.
    const feature = body.templates.find((t) => t.id === "feature-plan");
    expect(feature?.template).toContain("{{USER_REQUIREMENT}}");
    const debug = body.templates.find((t) => t.id === "debug-plan");
    expect(debug?.template).toContain("{{PROBLEM}}");
    const setup = body.templates.find((t) => t.id === "setup-test");
    expect(setup?.template).toContain("Do not use web browsing.");
    await h.stop();
  });

  it("returns an empty list when no template provider is wired", async () => {
    const h = startMgmtServer({ prompts: null });
    const res = await api(h.url, "/api/templates");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { templates: unknown[] }).templates).toEqual([]);
    await h.stop();
  });
});
