/**
 * Authenticated management API (control plane) — plan §53, §54, §6, §33, §34,
 * §49, §50.
 *
 * Served on the SAME loopback listener as `/health` and `/mcp` at
 * `/api/*`. Every `/api/*` request requires `Authorization: Bearer <secret>`
 * where the secret is the ONE management secret the Tauri host passes at launch
 * (`REPOBRIDGE_MANAGEMENT_SECRET` or `--management-secret`); the comparison is
 * constant-time and the route set is fail-closed — with no secret configured
 * every management route is DENIED.
 *
 * Security posture:
 *  - The secret is never logged, never returned by the API, and never echoed in
 *    an error body. Route logs are a single line: `method path status
 *    durationMs`. Request bodies are never logged.
 *  - Errors are structured `{ error, message }`; raw exception text never
 *    reaches a response body (plan §58).
 *
 * The desktop UI drives the daemon through this API via Rust proxy commands
 * (next task): repository CRUD + indexing, activity query/clear, settings, and
 * the read-only built-in prompt templates.
 */
import { timingSafeEqual } from "node:crypto";
import type { Logger } from "../logging/index.js";
import type { AuditStore } from "../audit/store.js";
import type { DaemonConfig } from "../config/index.js";
import type { SettingsError, SettingsStore } from "../config/settings.js";
import type { GitService } from "../git/index.js";
import type { IndexService } from "../indexer/service.js";
import type { RepositoryRegistry } from "../repository/registry.js";
import type { PromptTemplateProvider } from "../services.js";
import { VERSION } from "../version.js";

/** The service surface the management routes read. */
export interface ManagementRouteServices {
  config: DaemonConfig;
  logger: Logger;
  registry: RepositoryRegistry;
  /** The durable queryable audit store (list/count/clear). */
  audit: AuditStore;
  settings: SettingsStore;
  /**
   * Deferred provider of the index service. The index/git services are created
   * during MCP tool registration, which runs AFTER the management handler is
   * built, so routes resolve them per request via the getter.
   */
  index?: () => IndexService | undefined;
  /** Deferred provider of the read-only git facade. */
  gitService?: () => GitService | undefined;
  /** Built-in prompt templates (Task 12). */
  prompts?: () => PromptTemplateProvider | undefined;
}

export interface RegisterManagementRoutesOptions {
  /** The running server handle; only `port` is used (as a status fallback). */
  server?: { port: number };
  services: ManagementRouteServices;
}

/** A parsed route parameter, e.g. `:id` → `{ id: "..." }`. */
type RouteParams = Record<string, string>;

/** One registered route: method + `/api/...` segments + handler. */
interface Route {
  method: string;
  /** Path segments below `/api`, e.g. `["repositories", ":id", "index"]`. */
  segments: readonly string[];
  handler: (params: RouteParams, request: Request) => Promise<Response> | Response;
}

const unauthorized = (): Response =>
  Response.json({ error: "unauthorized", message: "Unauthorized." }, { status: 401 });

const notFound = (): Response =>
  Response.json({ error: "not_found", message: "Not found." }, { status: 404 });

const badRequest = (error: string, message: string): Response =>
  Response.json({ error, message }, { status: 400 });

const conflict = (error: string, message: string): Response =>
  Response.json({ error, message }, { status: 409 });

const internalError = (): Response =>
  Response.json({ error: "daemon_internal_error", message: "Internal server error" }, { status: 500 });

/**
 * Constant-time string comparison via `timingSafeEqual`. Length is compared
 * first (an unequal length can never match); the payload bytes are compared in
 * constant time so an attacker cannot learn the secret byte-by-byte.
 *
 * The UTF-16 code-unit count (`a.length`) is only a first-pass filter: two
 * strings with the same char count can differ in UTF-8 byte count when
 * multi-byte code points are involved, and `timingSafeEqual` throws
 * (RangeError → 500) on unequal buffer lengths. The byte-length check keeps
 * that case a plain 401 instead of an unhandled error.
 */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

/**
 * Authenticates a management request: requires `Authorization: Bearer <secret>`
 * where `<secret>` matches the configured management secret. Fail-closed: a
 * missing/incorrect header OR a missing configured secret yields false.
 */
function isAuthorized(request: Request, secret: string | undefined): boolean {
  if (secret === undefined || secret === "") return false;
  const header = request.headers.get("authorization");
  if (header === null) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (match === null) return false;
  return constantTimeEqual(match[1] as string, secret);
}

/** Splits a pathname into segments below `/api`, e.g. `["repositories", "x"]`. */
function apiSegments(pathname: string): string[] {
  const parts = pathname.split("/").filter((s) => s.length > 0);
  return parts.slice(1); // drop the leading "api"
}

/** Matches `segments` against a route pattern with `:param` placeholders. */
function matchSegments(pattern: readonly string[], segments: readonly string[]): RouteParams | null {
  if (pattern.length !== segments.length) return null;
  const params: RouteParams = {};
  for (let i = 0; i < pattern.length; i++) {
    const expected = pattern[i] as string;
    const actual = segments[i] as string;
    if (expected.startsWith(":")) {
      params[expected.slice(1)] = decodeURIComponent(actual);
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}

/** Attempts to parse a JSON request body; returns null when absent/invalid. */
async function parseJsonBody<T>(request: Request): Promise<T | null> {
  try {
    const text = await request.text();
    if (text.trim() === "") return null;
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** Maps a registry/audit/settings error to an HTTP response without leaking text. */
function mapKnownError(err: unknown): Response | null {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code: string }).code;
    if (code === "REPOSITORY_NOT_FOUND") {
      return Response.json(
        { error: "not_found", message: "Repository not found." },
        { status: 404 },
      );
    }
  }
  return null;
}

/** Picks a route for a method+pathname, or null when no route matches. */
function pickRoute(
  routes: readonly Route[],
  method: string,
  pathname: string,
): { route: Route; params: RouteParams } | null {
  const segments = apiSegments(pathname);
  for (const route of routes) {
    if (route.method !== method) continue;
    const params = matchSegments(route.segments, segments);
    if (params !== null) return { route, params };
  }
  return null;
}

/** Reads a boolean-or-undefined field from a partial body, validating type. */
function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`invalid_${field}`);
  }
  return value;
}

/**
 * Builds the management request handler. Returns an {@link HttpRequestHandler}
 * the HTTP bootstrap routes `/api/*` to; the same handler is used on the single
 * loopback listener alongside `/health` and `/mcp`.
 */
export function registerManagementRoutes(options: RegisterManagementRoutesOptions) {
  const { services } = options;
  const { config, logger, registry, audit, settings } = services;
  const routeLog = logger.child({ module: "api" });

  // Fail-closed: with no secret configured every management route is denied. The
  // warning fires once at registration so operators notice the misconfiguration.
  if (config.managementSecret === undefined || config.managementSecret === "") {
    routeLog.warn("management API enabled without a management secret; all /api routes will be denied");
  }

  /** Wraps a handler with auth + error mapping + the one-line route log. */
  const route =
    (handler: (params: RouteParams, request: Request) => Promise<Response> | Response) =>
    (params: RouteParams, request: Request): Promise<Response> =>
      Promise.resolve(handler(params, request)).catch((err: unknown) => {
        // Log the FULL error server-side; never leak raw text to the client.
        if (err instanceof Error) {
          routeLog.error("management route error", { error: err.message, stack: err.stack });
        } else {
          routeLog.error("management route error", { error: String(err) });
        }
        return internalError();
      });

  const routes: readonly Route[] = [
    {
      method: "GET",
      segments: ["status"],
      handler: route(async (_params, request) => {
        const port = Number(new URL(request.url).port) || services.config.port;
        const status: Record<string, unknown> = {
          version: VERSION,
          pid: process.pid,
          uptimeMs: Math.round(process.uptime() * 1000),
          port,
          indexerIdle: !registry.list().some((r) => r.indexStatus === "indexing"),
        };
        if (services.gitService !== undefined) {
          const git = services.gitService();
          if (git !== undefined) {
            status.gitAvailable = await git.isAvailable();
          }
        }
        return Response.json(status);
      }),
    },
    {
      method: "GET",
      segments: ["repositories"],
      handler: route(async () => Response.json({ repositories: registry.list() })),
    },
    {
      method: "POST",
      segments: ["repositories"],
      handler: route(async (_params, request) => {
        const body = await parseJsonBody<{ name?: unknown; rootPath?: unknown }>(request);
        if (body === null || typeof body.rootPath !== "string") {
          return badRequest("invalid_input", "a rootPath string is required");
        }
        try {
          const repo = registry.add({
            name: typeof body.name === "string" ? body.name : "",
            rootPath: body.rootPath,
          });
          return Response.json(repo, { status: 201 });
        } catch (err) {
          if (
            typeof err === "object" &&
            err !== null &&
            (err as { code?: unknown }).code === "REPOSITORY_ROOT_NOT_FOUND"
          ) {
            // The root path does not exist or is not accessible — a client
            // input problem, surfaced as a 400 with a safe message.
            return badRequest("invalid_root", "the repository root does not exist or is not accessible");
          }
          const mapped = mapKnownError(err);
          if (mapped !== null) return mapped;
          // Any other failure (e.g. a persistence error writing the registry)
          // is a genuine internal error — rethrow so the route wrapper logs it
          // and returns 500 instead of mislabelling it as a root-path problem.
          throw err;
        }
      }),
    },
    {
      method: "PATCH",
      segments: ["repositories", ":id"],
      handler: route(async (params, request) => {
        const body = await parseJsonBody<Record<string, unknown>>(request);
        if (body === null) return badRequest("invalid_input", "a JSON body is required");
        try {
          const enabled = optionalBoolean(body.enabled, "enabled");
          const mcpEnabled = optionalBoolean(body.mcpEnabled, "mcpEnabled");
          let repo = registry.get(params.id as string);
          if (enabled !== undefined) repo = registry.setEnabled(params.id as string, enabled);
          if (mcpEnabled !== undefined) repo = registry.setMcpEnabled(params.id as string, mcpEnabled);
          return Response.json(repo);
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("invalid_")) {
            return badRequest("invalid_input", err.message.slice("invalid_".length) + " must be a boolean");
          }
          const mapped = mapKnownError(err);
          if (mapped !== null) return mapped;
          throw err;
        }
      }),
    },
    {
      method: "DELETE",
      segments: ["repositories", ":id"],
      handler: route(async (params) => {
        try {
          // Stop any watcher/index database for the repository before removing it.
          const index = services.index?.();
          if (index !== undefined) {
            await index.stopForRepository(params.id as string).catch((err: unknown) => {
              routeLog.warn("failed to stop index watcher while removing repository", {
                repositoryId: params.id,
                error: err instanceof Error ? err.message : String(err),
              });
            });
          }
          registry.remove(params.id as string);
          return new Response(null, { status: 204 });
        } catch (err) {
          const mapped = mapKnownError(err);
          if (mapped !== null) return mapped;
          throw err;
        }
      }),
    },
    {
      method: "POST",
      segments: ["repositories", ":id", "index"],
      handler: route(async (params) => {
        const index = services.index?.();
        if (index === undefined) {
          return Response.json(
            { error: "not_implemented", message: "Indexing is not configured." },
            { status: 501 },
          );
        }
        const repo = registry.find(params.id as string);
        if (repo === undefined) return notFound();
        if (repo.indexStatus === "indexing") {
          return conflict("already_indexing", "the repository is already being indexed");
        }
        // startIndexing sets the registry status to "indexing" synchronously, so a
        // second request in the same tick still sees it and returns 409. The scan
        // itself runs in the background; failures are logged, not lost.
        void index.startIndexing(params.id as string).catch((err: unknown) => {
          routeLog.warn("background index failed", {
            repositoryId: params.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
        return Response.json({ status: "indexing" }, { status: 202 });
      }),
    },
    {
      method: "GET",
      segments: ["repositories", ":id", "index-status"],
      handler: route(async (params) => {
        const index = services.index?.();
        if (index === undefined) {
          return Response.json(
            { error: "not_implemented", message: "Indexing is not configured." },
            { status: 501 },
          );
        }
        if (registry.find(params.id as string) === undefined) return notFound();
        return Response.json(index.getIndexStatus(params.id as string));
      }),
    },
    {
      method: "GET",
      segments: ["activity"],
      handler: route(async (_params, request) => {
        const url = new URL(request.url);
        const result = url.searchParams.get("result");
        if (result !== null && result !== "ok" && result !== "denied" && result !== "error") {
          return badRequest("invalid_input", "result must be ok, denied or error");
        }
        const offset = url.searchParams.get("offset");
        const limit = url.searchParams.get("limit");
        // Reject non-numeric pagination up front: Number("abc") is NaN, and an
        // NaN offset/limit would poison the audit query (NaN is not a valid
        // SQLite binding) into a 500.
        if (offset !== null && !Number.isFinite(Number(offset))) {
          return badRequest("invalid_input", "offset must be a number");
        }
        if (limit !== null && !Number.isFinite(Number(limit))) {
          return badRequest("invalid_input", "limit must be a number");
        }
        const page = audit.list({
          tool: url.searchParams.get("tool") ?? undefined,
          repository: url.searchParams.get("repository") ?? undefined,
          result: result ?? undefined,
          from: url.searchParams.get("from") ?? undefined,
          to: url.searchParams.get("to") ?? undefined,
          offset: offset !== null ? Number(offset) : undefined,
          limit: limit !== null ? Number(limit) : undefined,
        });
        return Response.json({ events: page.events, total: page.total, limit: page.limit });
      }),
    },
    {
      method: "DELETE",
      segments: ["activity"],
      handler: route(async (_params, request) => {
        const body = await parseJsonBody<{ olderThan?: number | string }>(request);
        const olderThan = body?.olderThan;
        if (olderThan !== undefined && typeof olderThan !== "string" && typeof olderThan !== "number") {
          return badRequest("invalid_input", "olderThan must be an epoch ms number or ISO string");
        }
        audit.clear(olderThan !== undefined ? { olderThan } : undefined);
        return new Response(null, { status: 204 });
      }),
    },
    {
      method: "GET",
      segments: ["settings"],
      handler: route(async () => Response.json(settings.get())),
    },
    {
      method: "PUT",
      segments: ["settings"],
      handler: route(async (_params, request) => {
        const body = await parseJsonBody<Record<string, unknown>>(request);
        if (body === null) return badRequest("invalid_input", "a JSON body is required");
        try {
          return Response.json(settings.update(body));
        } catch (err) {
          if (isSettingsError(err)) {
            return badRequest("invalid_settings", err.message);
          }
          throw err;
        }
      }),
    },
    {
      method: "GET",
      segments: ["templates"],
      handler: route(async () => {
        const templates = services.prompts?.()?.templates() ?? [];
        return Response.json({ templates: templates.map((t) => ({ ...t })) });
      }),
    },
  ];

  return (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const matched = pickRoute(routes, request.method, pathname);
    const startMs = performance.now();

    const respond = (response: Response): Response => {
      routeLog.debug("management request", {
        method: request.method,
        path: pathname,
        status: response.status,
        durationMs: Math.round(performance.now() - startMs),
      });
      return response;
    };

    if (!isAuthorized(request, config.managementSecret)) {
      return Promise.resolve(respond(unauthorized()));
    }
    if (matched === null) {
      return Promise.resolve(respond(notFound()));
    }
    return Promise.resolve(matched.route.handler(matched.params, request)).then(respond);
  };
}

/** Type guard for a settings validation failure (name-based structural check). */
function isSettingsError(err: unknown): err is SettingsError {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "SettingsError"
  );
}
