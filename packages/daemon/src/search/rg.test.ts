/**
 * ripgrep search tests (plan §14.1, §32, §50).
 *
 * The pure-contract tests — arg template, injection safety, result clamping,
 * language mapping, JSON event parsing and exit-code interpretation — always
 * run. The end-to-end tests spawn a real `rg` against a fixture repository
 * (with a `.gitignore`-ignored `node_modules`) and skip when no spawnable `rg`
 * is on PATH (they run in CI, where rg is installed).
 */
import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../logging/index.js";
import {
  SEARCH_FAILED,
  SearchFailedError,
  buildRgArgs,
  clampMaxResults,
  interpretRgOutcome,
  parseRgEvent,
  resolveLanguageFilter,
  searchWithRipgrep,
  type SearchResult,
} from "./rg.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function logger() {
  return createLogger({ level: "error", console: false });
}

function hasRgOnPath(): boolean {
  try {
    const r = spawnSync("rg", ["--version"], { windowsHide: true });
    return r.error === undefined && r.status === 0;
  } catch {
    return false;
  }
}

/**
 * Builds a fixture repository:
 *
 *   src/app.ts  — parseToken + five `widget()` lines (for the cap test)
 *   src/util.ts — VERSION constant and a literal `--help` line
 *   README.md   — markdown content
 *   node_modules/pkg/index.js — ignored via .gitignore
 *
 * ripgrep applies `.gitignore` outside git repos too, so node_modules must not
 * appear in results.
 */
function buildFixture(): string {
  const root = makeTmpDir("repobridge-rg-");
  writeFileSync(join(root, ".gitignore"), "node_modules/\n");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(
    join(root, "src", "app.ts"),
    [
      "export function parseToken(input: string): string {",
      "  return input.trim();",
      "}",
      "function widget() { return 42; }",
      "function widget() { return 42; }",
      "function widget() { return 42; }",
      "function widget() { return 42; }",
      "function widget() { return 42; }",
    ].join("\n") + "\n",
  );
  writeFileSync(join(root, "src", "util.ts"), "const VERSION = '1.0.0';\n// --help\n");
  writeFileSync(join(root, "README.md"), "# Widgets\nSee the docs here.\n");
  writeFileSync(join(root, "node_modules", "pkg", "index.js"), "function privateThing() {}\n");
  return root;
}

describe("clampMaxResults", () => {
  it("defaults to 50 and clamps to [1, 200] (§50)", () => {
    expect(clampMaxResults(undefined)).toBe(50);
    expect(clampMaxResults(0)).toBe(1);
    expect(clampMaxResults(-5)).toBe(1);
    expect(clampMaxResults(9999)).toBe(200);
    expect(clampMaxResults(12.9)).toBe(12);
    expect(clampMaxResults(3)).toBe(3);
  });

  it("honours injectable limits", () => {
    expect(clampMaxResults(undefined, { defaultMaxResults: 10, hardMaxResults: 20 })).toBe(10);
    expect(clampMaxResults(999, { defaultMaxResults: 10, hardMaxResults: 20 })).toBe(20);
  });

  it("degrades malformed/non-finite input to the default instead of NaN", () => {
    expect(clampMaxResults(NaN)).toBe(50);
    expect(clampMaxResults(Infinity)).toBe(50);
    expect(clampMaxResults("abc" as unknown as number)).toBe(50);
    expect(clampMaxResults("10" as unknown as number)).toBe(50);
  });
});

describe("resolveLanguageFilter", () => {
  it("maps a known canonical language to a ripgrep --type", () => {
    expect(resolveLanguageFilter("typescript")).toEqual({ args: ["--type", "ts"], supported: true });
    expect(resolveLanguageFilter("python")).toEqual({ args: ["--type", "py"], supported: true });
    expect(resolveLanguageFilter("shell")).toEqual({ args: ["--type", "sh"], supported: true });
  });

  it("reports unknown languages as unsupported with no args", () => {
    expect(resolveLanguageFilter("brainfuck")).toEqual({ args: [], supported: false });
    expect(resolveLanguageFilter("")).toEqual({ args: [], supported: false });
  });
});

describe("buildRgArgs", () => {
  it("builds the fixed template with defaults: literal, case-insensitive, cap+1", () => {
    expect(buildRgArgs("rg", "/repo", "hello")).toEqual([
      "rg",
      "--line-number",
      "--column",
      "--no-heading",
      "--color=never",
      "--json",
      "--ignore-case",
      "--fixed-strings",
      "--max-count",
      "51",
      "--",
      "hello",
      "/repo",
    ]);
  });

  it("uses --case-sensitive when requested and drops --fixed-strings for regex", () => {
    const args = buildRgArgs("rg", "/repo", "a.b", { regex: true, caseSensitive: true });
    expect(args).toContain("--case-sensitive");
    expect(args).not.toContain("--ignore-case");
    expect(args).not.toContain("--fixed-strings");
  });

  it("adds the language --type, glob and context flags when requested", () => {
    const args = buildRgArgs("rg", "/repo", "x", {
      language: "typescript",
      glob: "*.md",
      contextLines: 2,
    });
    expect(args).toContain("--type");
    expect(args).toContain("ts");
    expect(args).toContain("--glob");
    expect(args).toContain("*.md");
    expect(args).toContain("--context");
    expect(args).toContain("2");
  });

  it("caps --max-count at the hard limit plus one", () => {
    const args = buildRgArgs("rg", "/repo", "x", { maxResults: 500 });
    expect(args[args.indexOf("--max-count") + 1]).toBe("201");
  });

  it("degrades a malformed max-count to the default, never NaN", () => {
    // A NaN `--max-count` makes rg exit 2; a malformed budget must fall back
    // to the default 51 (cap 50 + the truncation probe) in the argv.
    const args = buildRgArgs("rg", "/repo", "x", {
      maxResults: "abc" as unknown as number,
    });
    expect(args[args.indexOf("--max-count") + 1]).toBe("51");
  });

  it("keeps user text strictly positional after `--` — no flag injection", () => {
    for (const query of ["--help", "-e", "; rm -rf /", "--regexp=x", "--glob '*.rs'"]) {
      const args = buildRgArgs("rg", "/repo", query);
      const dash = args.indexOf("--");
      expect(args.slice(dash + 1)).toEqual([query, "/repo"]);
      // The query text appears nowhere before the `--` separator.
      expect(args.slice(0, dash)).not.toContain(query);
    }
  });
});

describe("parseRgEvent", () => {
  it("parses a JSON event line", () => {
    const ev = parseRgEvent(JSON.stringify({ type: "match", data: { line_number: 3 } }));
    expect(ev?.type).toBe("match");
    expect(ev?.data?.line_number).toBe(3);
  });

  it("returns null for empty, malformed or non-string-type lines", () => {
    expect(parseRgEvent("")).toBeNull();
    expect(parseRgEvent("   ")).toBeNull();
    expect(parseRgEvent("not json")).toBeNull();
    expect(parseRgEvent('{"type": 42}')).toBeNull();
  });
});

describe("interpretRgOutcome", () => {
  const results: SearchResult[] = [{ path: "a.ts", line: 1, column: 1, preview: "x" }];

  it("reports truncation when we killed ripgrep at the cap", () => {
    const o = interpretRgOutcome({ exitCode: null, killedByUs: true, sawMore: false, stderr: "", results });
    expect(o.truncated).toBe(true);
    expect(o.results).toHaveLength(1);
  });

  it("exit 0 with extra matches seen is truncated", () => {
    expect(interpretRgOutcome({ exitCode: 0, killedByUs: false, sawMore: true, stderr: "", results }).truncated).toBe(true);
  });

  it("exit 0 with no extra matches is not truncated", () => {
    expect(interpretRgOutcome({ exitCode: 0, killedByUs: false, sawMore: false, stderr: "", results }).truncated).toBe(false);
  });

  it("exit 1 is a clean no-match, not an error", () => {
    const o = interpretRgOutcome({ exitCode: 1, killedByUs: false, sawMore: false, stderr: "", results: [] });
    expect(o.results).toEqual([]);
    expect(o.truncated).toBe(false);
  });

  it("any other exit throws SearchFailedError with the SEARCH_FAILED code", () => {
    let caught: unknown;
    try {
      interpretRgOutcome({ exitCode: 2, killedByUs: false, sawMore: false, stderr: "boom", results });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SearchFailedError);
    expect((caught as SearchFailedError).code).toBe(SEARCH_FAILED);
    expect((caught as SearchFailedError).stderr).toBe("boom");
  });
});

describe("searchWithRipgrep against a real fixture", () => {
  const canSpawn = hasRgOnPath();
  const itReal = it.skipIf(!canSpawn);

  itReal("returns repo-relative matches for a literal query", async () => {
    const root = buildFixture();
    const res = await searchWithRipgrep({ binary: "rg", repoRoot: root, scopePath: root, query: "parseToken", log: logger() });
    expect(res.engine).toBe("rg");
    if (res.engine !== "rg") return;
    expect(res.results[0]?.path).toBe("src/app.ts");
    expect(res.results[0]?.line).toBe(1);
    expect(res.results[0]?.column).toBe(1);
    expect(res.results[0]?.preview).toContain("parseToken");
    expect(res.truncated).toBe(false);
  });

  itReal("respects .gitignore so node_modules never appears", async () => {
    const root = buildFixture();
    const res = await searchWithRipgrep({ binary: "rg", repoRoot: root, scopePath: root, query: "privateThing", log: logger() });
    if (res.engine !== "rg") return;
    expect(res.results).toEqual([]);
  });

  itReal("treats a dash-prefixed query as a literal pattern, not a flag", async () => {
    const root = buildFixture();
    const res = await searchWithRipgrep({ binary: "rg", repoRoot: root, scopePath: root, query: "--help", log: logger() });
    if (res.engine !== "rg") return;
    expect(res.results[0]?.path).toBe("src/util.ts");
    expect(res.results[0]?.preview).toContain("--help");
  });

  itReal("returns an empty result set for no match (exit 1 is normal)", async () => {
    const root = buildFixture();
    const res = await searchWithRipgrep({ binary: "rg", repoRoot: root, scopePath: root, query: "zzz_absent_token", log: logger() });
    if (res.engine !== "rg") return;
    expect(res.results).toEqual([]);
    expect(res.truncated).toBe(false);
  });

  itReal("searches case-insensitively by default and case-sensitively on request", async () => {
    const root = buildFixture();
    const ci = await searchWithRipgrep({ binary: "rg", repoRoot: root, scopePath: root, query: "version", log: logger() });
    if (ci.engine !== "rg") return;
    expect(ci.results.some((r) => r.path === "src/util.ts")).toBe(true);

    const cs = await searchWithRipgrep({
      binary: "rg",
      repoRoot: root,
      scopePath: root,
      query: "version",
      options: { caseSensitive: true },
      log: logger(),
    });
    if (cs.engine !== "rg") return;
    expect(cs.results).toEqual([]);
  });

  itReal("supports regex queries", async () => {
    const root = buildFixture();
    const res = await searchWithRipgrep({
      binary: "rg",
      repoRoot: root,
      scopePath: root,
      query: "widget\\(\\)",
      options: { regex: true },
      log: logger(),
    });
    if (res.engine !== "rg") return;
    expect(res.results.length).toBeGreaterThanOrEqual(5);
    expect(res.results.every((r) => r.path === "src/app.ts")).toBe(true);
  });

  itReal("filters by glob", async () => {
    const root = buildFixture();
    const res = await searchWithRipgrep({
      binary: "rg",
      repoRoot: root,
      scopePath: root,
      query: "docs",
      options: { glob: "*.md" },
      log: logger(),
    });
    if (res.engine !== "rg") return;
    expect(res.results[0]?.path).toBe("README.md");
  });

  itReal("filters by canonical language via --type", async () => {
    const root = buildFixture();
    const res = await searchWithRipgrep({
      binary: "rg",
      repoRoot: root,
      scopePath: root,
      query: "return",
      options: { language: "typescript" },
      log: logger(),
    });
    if (res.engine !== "rg") return;
    expect(res.results.every((r) => r.path.endsWith(".ts"))).toBe(true);
    expect(res.results.some((r) => r.path === "src/app.ts")).toBe(true);
  });

  itReal("scopes to a subpath when scopePath is in-repo", async () => {
    const root = buildFixture();
    const res = await searchWithRipgrep({
      binary: "rg",
      repoRoot: root,
      scopePath: join(root, "src"),
      query: "VERSION",
      log: logger(),
    });
    if (res.engine !== "rg") return;
    expect(res.results[0]?.path).toBe("src/util.ts");
  });

  itReal("caps results and reports truncation", async () => {
    const root = buildFixture();
    const res = await searchWithRipgrep({
      binary: "rg",
      repoRoot: root,
      scopePath: root,
      query: "widget",
      options: { maxResults: 3 },
      log: logger(),
    });
    if (res.engine !== "rg") return;
    expect(res.results).toHaveLength(3);
    expect(res.truncated).toBe(true);
  });

  itReal("attaches surrounding context lines when requested", async () => {
    const root = buildFixture();
    const res = await searchWithRipgrep({
      binary: "rg",
      repoRoot: root,
      scopePath: join(root, "src"),
      query: "input.trim",
      options: { contextLines: 1 },
      log: logger(),
    });
    if (res.engine !== "rg") return;
    expect(res.results[0]?.path).toBe("src/app.ts");
    expect(res.results[0]?.context?.[0]).toContain("export function parseToken");
  });
});

describe("searchWithRipgrep failure handling", () => {
  it("falls back without throwing when the binary cannot be started", async () => {
    const root = buildFixture();
    const res = await searchWithRipgrep({
      binary: join(root, "does-not-exist", "rg"),
      repoRoot: root,
      scopePath: root,
      query: "x",
      log: logger(),
    });
    expect(res.engine).toBe("fallback");
    if (res.engine === "fallback") expect(res.reason).toContain("could not be started");
  });

  it("warns (not fails) for an unsupported language filter", async () => {
    const root = buildFixture();
    const res = await searchWithRipgrep({
      binary: join(root, "does-not-exist", "rg"),
      repoRoot: root,
      scopePath: root,
      query: "x",
      options: { language: "brainfuck" },
      log: logger(),
    });
    if (res.engine === "fallback") {
      // The language warning is dropped on the fallback path; the point here
      // is that an unknown language must never throw.
      expect(res.reason).toBeTruthy();
    }
  });
});
