/**
 * Ignore system tests (plan §9): default patterns, .gitignore negation,
 * per-directory .gitignore scoping ("closest wins"), and user custom rules.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGitignoreRuleMatcher,
  createIgnoreMatcher,
  isAnchoredPattern,
  scopePatternsForDir,
} from "./ignore.js";

const tmpDirs: string[] = [];
let repo = "";

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function write(relPath: string, contents: string): void {
  const abs = join(repo, relPath);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, contents, "utf8");
}

beforeAll(() => {
  repo = makeTmpDir("repobridge-ignore-");
});

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe("default ignore patterns", () => {
  it("ignores node_modules, dist, build, .git, coverage, target and others", () => {
    const matcher = createIgnoreMatcher({ repoRoot: repo });
    expect(matcher.isIgnored("node_modules/pkg/a.js", false)).toBe(true);
    expect(matcher.isIgnored("node_modules", true)).toBe(true);
    expect(matcher.isIgnored("src/node_modules/x.js", false)).toBe(true);
    expect(matcher.isIgnored("dist/bundle.js", false)).toBe(true);
    expect(matcher.isIgnored("build/out.js", false)).toBe(true);
    expect(matcher.isIgnored(".git/config", false)).toBe(true);
    expect(matcher.isIgnored("coverage/lcov.info", false)).toBe(true);
    expect(matcher.isIgnored("target/debug/app", false)).toBe(true);
    expect(matcher.isIgnored("tmp/scratch", false)).toBe(true);
    expect(matcher.isIgnored("temp/scratch", false)).toBe(true);
    expect(matcher.isIgnored("vendor/pkg/x.js", false)).toBe(true);
    expect(matcher.isIgnored(".venv/bin/python", false)).toBe(true);
    expect(matcher.isIgnored("venv/lib/python", false)).toBe(true);
    expect(matcher.isIgnored(".next/server/app.js", false)).toBe(true);
    expect(matcher.isIgnored(".nuxt/dist/server.js", false)).toBe(true);
    expect(matcher.isIgnored(".cache/parcel/x.js", false)).toBe(true);
  });

  it("does not ignore normal source files", () => {
    const matcher = createIgnoreMatcher({ repoRoot: repo });
    expect(matcher.isIgnored("src/app.ts", false)).toBe(false);
    expect(matcher.isIgnored("README.md", false)).toBe(false);
  });
});

describe(".gitignore semantics", () => {
  it("skips a gitignorePaths entry whose file does not exist", () => {
    const matcher = createIgnoreMatcher({
      repoRoot: repo,
      gitignorePaths: [join(repo, ".gitignore"), join(repo, "missing", ".gitignore")],
    });
    // The missing file is skipped, not an error; defaults still apply.
    expect(matcher.isIgnored("node_modules/x.js", false)).toBe(true);
    expect(matcher.isIgnored("src/app.ts", false)).toBe(false);
  });

  it("applies existing .gitignore files even when another entry is missing", () => {
    write(".gitignore", "*.log\n");
    const matcher = createIgnoreMatcher({
      repoRoot: repo,
      gitignorePaths: [join(repo, ".gitignore"), join(repo, "missing", ".gitignore")],
    });
    expect(matcher.isIgnored("a.log", false)).toBe(true);
    expect(matcher.isIgnored("src/a.ts", false)).toBe(false);
  });

  it("applies root .gitignore with negation", () => {
    write(".gitignore", "*.log\n!important.log\n");
    const matcher = createIgnoreMatcher({ repoRoot: repo, gitignorePaths: [join(repo, ".gitignore")] });
    expect(matcher.isIgnored("a.log", false)).toBe(true);
    expect(matcher.isIgnored("src/x.log", false)).toBe(true);
    expect(matcher.isIgnored("important.log", false)).toBe(false);
    expect(matcher.isIgnored("src/important.log", false)).toBe(false);
  });

  it("cannot re-include a file whose parent directory is ignored", () => {
    write(".gitignore", "dist/\n!dist/keep.js\n");
    const matcher = createIgnoreMatcher({ repoRoot: repo, gitignorePaths: [join(repo, ".gitignore")] });
    expect(matcher.isIgnored("dist/keep.js", false)).toBe(true);
  });

  it("matches anchored and dir-only patterns", () => {
    write(".gitignore", "/artifacts/\n/top-only.js\n");
    const matcher = createIgnoreMatcher({ repoRoot: repo, gitignorePaths: [join(repo, ".gitignore")] });
    expect(matcher.isIgnored("artifacts/x.js", false)).toBe(true);
    expect(matcher.isIgnored("src/artifacts/x.js", false)).toBe(false); // anchored to root
    expect(matcher.isIgnored("top-only.js", false)).toBe(true);
    expect(matcher.isIgnored("src/top-only.js", false)).toBe(false); // anchored to root
  });
});

describe("per-directory .gitignore (closest wins)", () => {
  it("lets a deeper .gitignore override the root", () => {
    write(".gitignore", "*.log\n");
    write("src/.gitignore", "!important.log\n");
    const matcher = createIgnoreMatcher({
      repoRoot: repo,
      gitignorePaths: [join(repo, ".gitignore"), join(repo, "src", ".gitignore")],
    });

    expect(matcher.isIgnored("a.log", false)).toBe(true); // root rule applies
    expect(matcher.isIgnored("src/other.log", false)).toBe(true); // still a .log
    expect(matcher.isIgnored("src/important.log", false)).toBe(false); // deeper negation wins
  });

  it("scopes a per-directory rule to its own directory", () => {
    write("docs/.gitignore", "*.tmp\n");
    const matcher = createIgnoreMatcher({
      repoRoot: repo,
      gitignorePaths: [join(repo, "docs", ".gitignore")],
    });

    expect(matcher.isIgnored("docs/x.tmp", false)).toBe(true);
    expect(matcher.isIgnored("src/x.tmp", false)).toBe(false); // not under docs/
  });

  it("scopes an unanchored per-directory rule to any depth below its dir", () => {
    write("src/.gitignore", "cache.json\n");
    const matcher = createIgnoreMatcher({
      repoRoot: repo,
      gitignorePaths: [join(repo, "src", ".gitignore")],
    });

    expect(matcher.isIgnored("src/cache.json", false)).toBe(true);
    expect(matcher.isIgnored("src/sub/cache.json", false)).toBe(true);
    expect(matcher.isIgnored("cache.json", false)).toBe(false); // outside src/
  });

  it("applies regardless of gitignorePaths input order", () => {
    write(".gitignore", "*.log\n");
    write("src/.gitignore", "!important.log\n");
    const matcher = createIgnoreMatcher({
      repoRoot: repo,
      gitignorePaths: [join(repo, "src", ".gitignore"), join(repo, ".gitignore")],
    });
    expect(matcher.isIgnored("src/important.log", false)).toBe(false);
    expect(matcher.isIgnored("src/other.log", false)).toBe(true);
  });
});

describe("user custom rules", () => {
  it("adds a user rule to the defaults", () => {
    const matcher = createIgnoreMatcher({ repoRoot: repo, extraPatterns: ["*.cache"] });
    expect(matcher.isIgnored("x.cache", false)).toBe(true);
    expect(matcher.isIgnored("src/x.cache", false)).toBe(true);
  });

  it("lets a user rule override a repository .gitignore (added last)", () => {
    write(".gitignore", "secret.txt\n");
    const matcher = createIgnoreMatcher({
      repoRoot: repo,
      gitignorePaths: [join(repo, ".gitignore")],
      extraPatterns: ["!secret.txt"],
    });
    expect(matcher.isIgnored("secret.txt", false)).toBe(false);
  });
});

describe("pure helpers", () => {
  it("classifies anchored vs unanchored patterns", () => {
    expect(isAnchoredPattern("foo.js")).toBe(false);
    expect(isAnchoredPattern("/foo.js")).toBe(true);
    expect(isAnchoredPattern("foo/bar.js")).toBe(true);
    expect(isAnchoredPattern("build/")).toBe(false); // trailing slash is not a separator
  });

  it("scopes patterns to a directory with correct anchoring", () => {
    expect(scopePatternsForDir("src", ["foo.js", "/bar.js", "baz/", "!keep.log"])).toEqual([
      "src/**/foo.js",
      "src/bar.js",
      "src/**/baz/",
      "!src/**/keep.log",
    ]);
  });

  it("leaves root-dir patterns untouched", () => {
    expect(scopePatternsForDir("", ["*.log"])).toEqual(["*.log"]);
  });

  it("builds a matcher from pre-parsed rules", () => {
    const matcher = createGitignoreRuleMatcher([{ dir: "", patterns: ["*.log"] }], ["!keep.log"]);
    expect(matcher.isIgnored("a.log", false)).toBe(true);
    expect(matcher.isIgnored("keep.log", false)).toBe(false);
  });
});
