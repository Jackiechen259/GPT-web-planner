/**
 * Path sandbox tests — the mandatory §60 set.
 *
 * Runs on the real filesystem (temp directories) on Windows: traversal,
 * absolute/UNC paths, mixed separators, case differences, symlink/junction
 * escapes, in-repo `..`, and non-existent-but-inside paths.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, sep } from "node:path";
import {
  PATH_OUTSIDE_REPOSITORY,
  PathOutsideRepositoryError,
  pathOutsideRepository,
  resolveRepositoryPath,
} from "./path-sandbox.js";

const isWindows = process.platform === "win32";

const tmpDirs: string[] = [];
let root = ""; // canonical repo root
let outside = ""; // directory outside the repo

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** Attempts to create a directory link (junction on Windows); true on success. */
function linkDir(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath, isWindows ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

beforeAll(() => {
  const base = makeTmpDir("repobridge-sandbox-");
  root = join(base, "repo");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "README.md"), "# repo\n");
  outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "s3cr3t");
});

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function expectEscape(requested: string): void {
  expect(() => resolveRepositoryPath(root, requested)).toThrow(PathOutsideRepositoryError);
}

describe("path traversal", () => {
  it("rejects .. traversal outside the repo", () => {
    expectEscape("../../secret");
  });

  it("rejects backslash traversal on Windows", () => {
    if (!isWindows) return;
    expectEscape("..\\..\\secret");
  });

  it("rejects mixed-separator traversal", () => {
    expectEscape("../..\\secret");
    expectEscape("..\\../secret");
  });

  it("rejects .. that lands exactly on the parent", () => {
    expectEscape("..");
    expectEscape("..\\");
  });

  it("allows .. that stays inside the repo", () => {
    const resolved = resolveRepositoryPath(root, "src/../src/a.ts");
    expect(existsSync(resolved)).toBe(true);
  });

  it("allows ./ prefixes and trailing slashes", () => {
    const resolved = resolveRepositoryPath(root, "./src/a.ts");
    expect(existsSync(resolved)).toBe(true);
    expect(resolveRepositoryPath(root, "src//a.ts")).toBe(resolved);
  });
});

describe("absolute and rooted paths", () => {
  it("rejects an absolute Windows path outside the repo", () => {
    if (!isWindows) return;
    expectEscape(`${outside}\\secret.txt`);
    expectEscape("C:\\Users\\Jackie\\.ssh\\id_rsa");
  });

  it("rejects a root-relative path like /etc/passwd", () => {
    expectEscape("/etc/passwd");
  });

  it("accepts an absolute in-repo path sent with forward slashes (and its backslash twin)", () => {
    if (!isWindows) return;
    const canonical = realpathSync(root);
    const fwd = `${canonical.replace(/\\/g, "/")}/src/a.ts`;
    const back = join(canonical, "src", "a.ts");
    expect(resolveRepositoryPath(root, fwd)).toBe(resolveRepositoryPath(root, back));
    expect(existsSync(resolveRepositoryPath(root, fwd))).toBe(true);
  });

  it("rejects an absolute path on a different drive in either separator style", () => {
    if (!isWindows) return;
    const rootVolume = parse(realpathSync(root)).root; // e.g. "C:\\"
    const otherDrive = rootVolume.toLowerCase().startsWith("c:") ? "Z:" : "C:";
    expectEscape(`${otherDrive}/other/secret.txt`);
    expectEscape(`${otherDrive}\\other\\secret.txt`);
  });

  it("rejects a tilde-home literal only via the sensitive denylist, not an escape", () => {
    // `~` is NOT shell-expanded by path.resolve: it resolves inside the repo as
    // a literal directory. It is caught by the `.aws/`/`.ssh/` denylist layer.
    const resolved = resolveRepositoryPath(root, "~/.aws/credentials");
    expect(resolved.startsWith(realpathSync(root) + sep)).toBe(true);
  });
});

describe("UNC paths", () => {
  it("rejects a UNC path outside the repo on Windows", () => {
    if (!isWindows) return;
    expectEscape("\\\\server\\share\\projects\\secret.txt");
    expectEscape("//server/share/other.txt");
  });
});

describe("symlink and junction escapes", () => {
  it("rejects a symlink inside the repo that points outside", () => {
    const link = join(root, "escape-link");
    if (!linkDir(outside, link)) {
      console.warn("skipping: directory link creation denied in this environment");
      return;
    }
    expectEscape("escape-link/secret.txt");
    expectEscape(join("escape-link", "..\\..\\secret"));
  });

  it("rejects a junction inside the repo that points outside (Windows)", () => {
    if (!isWindows) return;
    const link = join(root, "escape-junction");
    if (!linkDir(outside, link)) {
      console.warn("skipping: junction creation denied in this environment");
      return;
    }
    expectEscape("escape-junction/secret.txt");
  });

  it("rejects a file symlink that points outside", () => {
    const link = join(root, "escape-file.txt");
    try {
      symlinkSync(join(outside, "secret.txt"), link, "file");
    } catch {
      console.warn("skipping: file symlink creation denied in this environment");
      return;
    }
    expectEscape("escape-file.txt");
  });

  it("fails closed on a dangling symlink/junction", () => {
    const link = join(root, "dangling-link");
    if (!linkDir(join(outside, "not-yet-created"), link)) {
      console.warn("skipping: directory link creation denied in this environment");
      return;
    }
    expectEscape("dangling-link");
    expectEscape("dangling-link/file.txt");
  });

  it("wraps a symlink loop as a structured denial (no raw ELOOP leaks)", () => {
    const link = join(root, "loop-link");
    try {
      // Self-referential symlink: realpath throws ELOOP, never ENOENT.
      symlinkSync(link, link, "file");
    } catch {
      console.warn("skipping: self-referential symlink creation denied in this environment");
      return;
    }
    expectEscape("loop-link");
    expectEscape("loop-link/secret.txt");
    expectEscape("loop-link/missing/child.ts"); // missing tail through the loop
  });

  it("allows a symlink whose target is inside the repo", () => {
    const insideTarget = join(root, "src");
    const link = join(root, "internal-link");
    if (!linkDir(insideTarget, link)) {
      console.warn("skipping: directory link creation denied in this environment");
      return;
    }
    const resolved = resolveRepositoryPath(root, "internal-link/a.ts");
    expect(existsSync(resolved)).toBe(true);
  });
});

describe("case differences (Windows)", () => {
  it("accepts a differently-cased in-repo path that exists", () => {
    const resolved = resolveRepositoryPath(root, "SRC/A.TS");
    expect(existsSync(resolved)).toBe(true);
  });

  it("accepts an absolute in-repo path with different case", () => {
    const resolved = resolveRepositoryPath(root, join(realpathSync(root), "SRC", "A.TS").toUpperCase());
    expect(existsSync(resolved)).toBe(true);
  });
});

describe("legitimate paths", () => {
  it("resolves a normal nested path", () => {
    const resolved = resolveRepositoryPath(root, "src/a.ts");
    expect(resolved).toBe(realpathSync(join(root, "src", "a.ts")));
  });

  it("resolves the repo root for empty / dot requests", () => {
    const canonical = realpathSync(root);
    expect(resolveRepositoryPath(root, "")).toBe(canonical);
    expect(resolveRepositoryPath(root, ".")).toBe(canonical);
  });

  it("resolves an absolute path that is inside the repo", () => {
    const resolved = resolveRepositoryPath(root, join(realpathSync(root), "src", "a.ts"));
    expect(existsSync(resolved)).toBe(true);
  });
});

describe("non-existent files inside the repo", () => {
  it("resolves a not-yet-created file whose parent exists", () => {
    const resolved = resolveRepositoryPath(root, "src/new-file.ts");
    expect(resolved).toBe(join(realpathSync(root), "src", "new-file.ts"));
  });

  it("resolves a deeply nested not-yet-created path", () => {
    const resolved = resolveRepositoryPath(root, "packages/new/deep/file.ts");
    expect(resolved).toBe(join(realpathSync(root), "packages", "new", "deep", "file.ts"));
  });
});

describe("pathOutsideRepository denial shape", () => {
  it("returns the §58 PATH_OUTSIDE_REPOSITORY shape", () => {
    const denial = pathOutsideRepository(root, "..\\..\\secret");
    expect(denial).toEqual({
      error: PATH_OUTSIDE_REPOSITORY,
      path: "..\\..\\secret",
      message: expect.any(String),
    });
  });

  it("exposes the code on the thrown error", () => {
    try {
      resolveRepositoryPath(root, "../../secret");
      throw new Error("expected escape");
    } catch (err) {
      expect(err).toBeInstanceOf(PathOutsideRepositoryError);
      expect((err as PathOutsideRepositoryError).code).toBe(PATH_OUTSIDE_REPOSITORY);
    }
  });
});
