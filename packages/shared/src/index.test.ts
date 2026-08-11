import { describe, expect, it } from "vitest";
import {
  DEFAULT_MCP_PORT,
  DEFAULT_IGNORE_PATTERNS,
  DEFAULT_SENSITIVE_PATTERNS,
  HARD_MAX_DIRECTORY_ENTRIES,
  HARD_MAX_READ_BYTES,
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
  findReferencesInputSchema,
  findSymbolInputSchema,
  getGitLogInputSchema,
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
    expect(HARD_MAX_READ_BYTES).toBe(8 * 1024 * 1024);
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
  it("parses repo_id and path, leaving the line range optional", () => {
    const result = readFileInputSchema.parse({ repo_id: "repo-1", path: "src/main.ts" });
    expect(result.start_line).toBeUndefined();
    expect(result.end_line).toBeUndefined();
  });

  it("accepts start_line/end_line", () => {
    const result = readFileInputSchema.parse({
      repo_id: "repo-1",
      path: "a",
      start_line: 10,
      end_line: 20,
    });
    expect(result.start_line).toBe(10);
    expect(result.end_line).toBe(20);
  });

  it("rejects non-positive line numbers", () => {
    expect(() =>
      readFileInputSchema.parse({ repo_id: "repo-1", path: "a", start_line: 0 }),
    ).toThrow();
    expect(() =>
      readFileInputSchema.parse({ repo_id: "repo-1", path: "a", end_line: -1 }),
    ).toThrow();
  });
});

describe("search_code input schema", () => {
  it("defaults max_results to the soft limit", () => {
    expect(searchCodeInputSchema.parse({ repo_id: "r", query: "fn" }).max_results).toBe(50);
  });

  it("rejects max_results above the hard maximum", () => {
    expect(() =>
      searchCodeInputSchema.parse({ repo_id: "r", query: "fn", max_results: 9999 }),
    ).toThrow();
  });

  it("accepts the optional filter fields", () => {
    const result = searchCodeInputSchema.parse({
      repo_id: "r",
      query: "fn",
      path: "src",
      regex: true,
      case_sensitive: false,
      glob: "*.ts",
      language: "typescript",
    });
    expect(result.path).toBe("src");
    expect(result.regex).toBe(true);
    expect(result.case_sensitive).toBe(false);
    expect(result.glob).toBe("*.ts");
    expect(result.language).toBe("typescript");
  });
});

describe("find_symbol / find_references input schemas", () => {
  it("find_symbol accepts kind and max_results", () => {
    const result = findSymbolInputSchema.parse({
      repo_id: "r",
      query: "parse",
      kind: "function",
      max_results: 10,
    });
    expect(result.kind).toBe("function");
    expect(result.max_results).toBe(10);
  });

  it("find_references uses the symbol field", () => {
    const result = findReferencesInputSchema.parse({
      repo_id: "r",
      symbol: "parse",
      path: "src",
      max_results: 10,
    });
    expect(result.symbol).toBe("parse");
    expect(result.path).toBe("src");
    expect(result.max_results).toBe(10);
  });
});

describe("trace_dependencies input schema", () => {
  it("defaults direction to dependencies and depth to the hard maximum", () => {
    const result = traceDependenciesInputSchema.parse({ repo_id: "r", path: "src/a.ts" });
    expect(result.direction).toBe("dependencies");
    expect(result.depth).toBe(MAX_DEPENDENCY_DEPTH);
  });

  it("accepts both direction enum values", () => {
    const deps = traceDependenciesInputSchema.parse({
      repo_id: "r",
      path: "a",
      direction: "dependencies",
      depth: 3,
    });
    expect(deps.direction).toBe("dependencies");
    expect(deps.depth).toBe(3);

    const dependents = traceDependenciesInputSchema.parse({
      repo_id: "r",
      path: "a",
      direction: "dependents",
      depth: 1,
    });
    expect(dependents.direction).toBe("dependents");
    expect(dependents.depth).toBe(1);
  });

  it("rejects an invalid direction", () => {
    expect(() =>
      traceDependenciesInputSchema.parse({ repo_id: "r", path: "a", direction: "inbound" }),
    ).toThrow();
  });
});

describe("get_git_log input schema", () => {
  it("applies no schema default to max_count", () => {
    const result = getGitLogInputSchema.parse({ repo_id: "r" });
    expect(result.max_count).toBeUndefined();
  });

  it("rejects max_count above the hard maximum", () => {
    expect(() => getGitLogInputSchema.parse({ repo_id: "r", max_count: 101 })).toThrow();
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
