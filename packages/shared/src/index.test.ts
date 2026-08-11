import { describe, expect, it } from "vitest";
import {
  DEFAULT_MCP_PORT,
  DEFAULT_IGNORE_PATTERNS,
  DEFAULT_SENSITIVE_PATTERNS,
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
  MCP_ENDPOINT_PATH,
  MCP_HOST,
  readFileInputSchema,
  searchCodeInputSchema,
  sensitiveFileDeniedSchema,
  traceDependenciesInputSchema,
} from "./index.js";

describe("daemon endpoint constants", () => {
  it("exposes the endpoint constants verbatim from the plan", () => {
    expect(DEFAULT_MCP_PORT).toBe(39871);
    expect(MCP_HOST).toBe("127.0.0.1");
    expect(MCP_ENDPOINT_PATH).toBe("/mcp");
  });
});

describe("response limits", () => {
  it("exposes the §50 limits verbatim from the plan", () => {
    expect(MAX_DIRECTORY_ENTRIES).toBe(500);
    expect(HARD_MAX_DIRECTORY_ENTRIES).toBe(2000);
    expect(MAX_SEARCH_RESULTS).toBe(50);
    expect(HARD_MAX_SEARCH_RESULTS).toBe(200);
    expect(MAX_READ_LINES).toBe(400);
    expect(HARD_MAX_READ_LINES).toBe(1000);
    expect(MAX_READ_BYTES).toBe(128 * 1024);
    expect(MAX_DEPENDENCY_NODES).toBe(200);
    expect(MAX_DEPENDENCY_DEPTH).toBe(5);
    expect(MAX_GIT_DIFF_BYTES).toBe(256 * 1024);
  });
});

describe("sensitive-file and ignore patterns", () => {
  it("denylists sensitive files (§8)", () => {
    expect(DEFAULT_SENSITIVE_PATTERNS).toContain(".env");
    expect(DEFAULT_SENSITIVE_PATTERNS).toContain("*.pem");
    expect(DEFAULT_SENSITIVE_PATTERNS).toContain(".ssh/");
    expect(DEFAULT_SENSITIVE_PATTERNS).toContain("secrets.*");
  });

  it("skips noisy directories when scanning (§9)", () => {
    expect(DEFAULT_IGNORE_PATTERNS).toContain(".git/");
    expect(DEFAULT_IGNORE_PATTERNS).toContain("node_modules/");
    expect(DEFAULT_IGNORE_PATTERNS).toContain("target/");
  });
});

describe("read_file input schema", () => {
  it("applies defaults for optional fields", () => {
    const result = readFileInputSchema.parse({ repositoryId: "repo-1", path: "src/main.ts" });
    expect(result.maxLines).toBe(400);
    expect(result.startLine).toBeUndefined();
  });

  it("rejects negative line counts", () => {
    expect(() =>
      readFileInputSchema.parse({ repositoryId: "repo-1", path: "a", maxLines: -1 }),
    ).toThrow();
  });

  it("rejects maxLines above the hard maximum", () => {
    expect(() =>
      readFileInputSchema.parse({ repositoryId: "repo-1", path: "a", maxLines: 2000 }),
    ).toThrow();
  });
});

describe("search_code input schema", () => {
  it("defaults maxResults to the soft limit", () => {
    expect(searchCodeInputSchema.parse({ repositoryId: "r", query: "fn" }).maxResults).toBe(50);
  });

  it("rejects maxResults above the hard maximum", () => {
    expect(() =>
      searchCodeInputSchema.parse({ repositoryId: "r", query: "fn", maxResults: 9999 }),
    ).toThrow();
  });
});

describe("trace_dependencies input schema", () => {
  it("accepts a direction enum value and a depth up to the hard maximum", () => {
    const result = traceDependenciesInputSchema.parse({
      repositoryId: "r",
      path: "src/a.ts",
      direction: "inbound",
      maxDepth: 5,
    });
    expect(result.direction).toBe("inbound");
    expect(result.maxDepth).toBe(5);
  });

  it("rejects an invalid direction", () => {
    expect(() =>
      traceDependenciesInputSchema.parse({ repositoryId: "r", path: "a", direction: "sideways" }),
    ).toThrow();
  });
});

describe("sensitive-file denial response", () => {
  it("matches the §8 denial shape", () => {
    const result = sensitiveFileDeniedSchema.parse({
      error: "sensitive_file_denied",
      path: ".env",
      message: "Access to sensitive files is denied",
    });
    expect(result.error).toBe("sensitive_file_denied");
  });
});
