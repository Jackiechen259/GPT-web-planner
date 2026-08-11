/**
 * Import extraction + local resolution (plan §16).
 *
 * `extractImports` reads ONLY statically-parseable single-statement imports
 * from the tree-sitter tree (no evaluation, no heuristics on dynamic code):
 *   - ESM: `import … from "x"`, `export … from "x"`, dynamic `import("x")`
 *   - CommonJS: `require("x")` calls
 *   - Python: `import a.b` / `from a.b import c` (incl. relative `.`/`..`)
 *   - Rust: `use …` declarations
 *   - Go: `import "…"` specs (incl. grouped)
 *   - Java: `import …;` declarations
 *
 * External/unresolved targets carry no `resolvedPath`. Best-effort LOCAL
 * resolution only — `./`/`../` relatives (JS/TS) and package mapping into the
 * repo (Python dotted names, Rust crate::/super::/self::, Go package tail,
 * Java dotted names against classpath roots). `resolvedPath` is set only when
 * the resolved file exists in the index (the `exists` predicate).
 */
import { posix } from "node:path";
import Parser from "web-tree-sitter";
import { getParser } from "./grammar.js";
import { isSupportedLanguage } from "./registry.js";
import type { ImportKind, IndexedImport, SourceLanguage } from "./types.js";

function namedChildren(node: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = [];
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child !== null) out.push(child);
  }
  return out;
}

function childOfType(node: Parser.SyntaxNode, types: readonly string[]): Parser.SyntaxNode | undefined {
  for (const child of namedChildren(node)) {
    if (types.includes(child.type)) return child;
  }
  return undefined;
}

function stripQuotes(text: string): string {
  const t = text.trim();
  if (t.length >= 2 && (t.startsWith('"') || t.startsWith("'")) && t.endsWith(t[0] ?? "")) {
    return t.slice(1, -1);
  }
  return t;
}

function walkTree(node: Parser.SyntaxNode, visit: (n: Parser.SyntaxNode) => void): void {
  visit(node);
  for (const child of namedChildren(node)) walkTree(child, visit);
}

// --- JS/TS (esm + commonjs) ----------------------------------------------------

function jsImportTarget(node: Parser.SyntaxNode): string | undefined {
  const str = childOfType(node, ["string"]);
  return str === undefined ? undefined : stripQuotes(str.text);
}

/** Target of `require("x")` / `import("x")`: the string inside `arguments`. */
function jsCallTarget(node: Parser.SyntaxNode): string | undefined {
  const args = childOfType(node, ["arguments"]);
  if (args === undefined) return undefined;
  const str = childOfType(args, ["string"]);
  return str === undefined ? undefined : stripQuotes(str.text);
}

/**
 * `import "x"` / `import … from "x"` / `export … from "x"` / dynamic `import("x")`
 * / CommonJS `require("x")`. Rejects `export` statements that merely wrap a
 * declaration (`export function…`).
 */
function jsEsmImports(root: Parser.SyntaxNode): IndexedImport[] {
  const out: IndexedImport[] = [];
  walkTree(root, (n) => {
    if (n.type === "import_statement" || n.type === "export_statement") {
      const target = jsImportTarget(n);
      if (target === undefined) return;
      // `export { a, b }` with no `from` has no string child → skipped above.
      out.push({ target, kind: "esm", line: n.startPosition.row + 1 });
      return;
    }
    if (n.type === "call_expression") {
      const callee = namedChildren(n)[0];
      if (callee === undefined) return;
      const isDynamicImport = callee.type === "import"; // TS `import("x")` keyword node
      const isRequire = callee.type === "identifier" && callee.text === "require";
      if (isDynamicImport || isRequire || (callee.type === "identifier" && callee.text === "import")) {
        const target = jsCallTarget(n);
        if (target !== undefined) {
          out.push({ target, kind: isRequire ? "commonjs" : "esm", line: n.startPosition.row + 1 });
        }
      }
    }
  });
  return out;
}

// --- Python --------------------------------------------------------------------

function pyStatementTarget(node: Parser.SyntaxNode): string {
  const first = namedChildren(node)[0];
  if (first === undefined) return "(import)";
  if (first.type === "relative_import") {
    // `relative_import` already covers the dots AND the module name for
    // `from .local import …` → ".local" (a bare `from . import …` → ".").
    return first.text;
  }
  if (first.type === "dotted_name" || first.type === "aliased_import" || first.type === "wildcard_import") {
    return childOfType(first, ["dotted_name"])?.text ?? first.text;
  }
  return first.text;
}

function pyImports(root: Parser.SyntaxNode): IndexedImport[] {
  const out: IndexedImport[] = [];
  walkTree(root, (n) => {
    if (n.type === "import_statement" || n.type === "import_from_statement") {
      out.push({ target: pyStatementTarget(n), kind: "python", line: n.startPosition.row + 1 });
    }
  });
  return out;
}

// --- Rust / Go / Java ----------------------------------------------------------

function rustImports(root: Parser.SyntaxNode): IndexedImport[] {
  const out: IndexedImport[] = [];
  walkTree(root, (n) => {
    if (n.type === "use_declaration") {
      const first = namedChildren(n)[0];
      out.push({
        target: (first?.text ?? "(use)").trim().replace(/;\s*$/, ""),
        kind: "rust",
        line: n.startPosition.row + 1,
      });
    }
  });
  return out;
}

function goImports(root: Parser.SyntaxNode): IndexedImport[] {
  const out: IndexedImport[] = [];
  walkTree(root, (n) => {
    if (n.type !== "import_spec") return;
    const target = childOfType(n, ["interpreted_string_literal", "raw_string_literal"]);
    if (target === undefined) return;
    out.push({ target: stripQuotes(target.text), kind: "go", line: n.startPosition.row + 1 });
  });
  return out;
}

function javaImports(root: Parser.SyntaxNode): IndexedImport[] {
  const out: IndexedImport[] = [];
  walkTree(root, (n) => {
    if (n.type !== "import_declaration") return;
    const target = childOfType(n, ["scoped_identifier"]);
    if (target === undefined) return;
    out.push({ target: target.text, kind: "java", line: n.startPosition.row + 1 });
  });
  return out;
}

/** Synchronous per-root import extraction (used by the combined extractor). */
export function extractImportsFromRoot(root: Parser.SyntaxNode, language: SourceLanguage): IndexedImport[] {
  switch (language) {
    case "typescript":
    case "tsx":
    case "javascript":
    case "jsx":
      return jsEsmImports(root);
    case "python":
      return pyImports(root);
    case "rust":
      return rustImports(root);
    case "go":
      return goImports(root);
    case "java":
      return javaImports(root);
    default:
      return []; // c, cpp, csharp, json, yaml, toml — no import statements (§16)
  }
}

/**
 * Extracts imports from `source` for a classifier language name. Never throws —
 * unsupported language, missing grammar, a broken parse, or a tree walk that
 * overflows the call stack (deeply nested input) all yield `[]`.
 */
export async function extractImports(source: string, language: string): Promise<IndexedImport[]> {
  if (source.length === 0 || !isSupportedLanguage(language)) return [];
  const parser = await getParser(language);
  if (parser === null) return [];
  let tree: Parser.Tree | null;
  try {
    tree = parser.parse(source);
  } catch {
    return [];
  }
  if (tree === null || tree.rootNode.hasError()) return [];
  try {
    return extractImportsFromRoot(tree.rootNode, language as SourceLanguage);
  } catch {
    // Includes RangeError from a call-stack overflow on deeply nested input.
    return [];
  }
}

// --- local resolution ----------------------------------------------------------

/** Args for the pure `resolveLocalImport` helper. */
export interface ResolveLocalImportArgs {
  /** Import target as written (e.g. `./mod`, `foo.bar`, `std::collections`). */
  target: string;
  kind: ImportKind;
  /** Repo-relative path of the importing file (e.g. `src/a.ts`); needed for relatives. */
  fromRelPath?: string;
  /** Predicate: does a repo-relative path exist in the index? */
  exists: (relPath: string) => boolean;
}

const JS_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"];

function jsResolveCandidates(base: string): string[] {
  const out = [base, ...JS_EXTENSIONS.map((ext) => `${base}${ext}`)];
  out.push(...JS_EXTENSIONS.map((ext) => `${base}/index${ext}`));
  return out;
}

function pyCandidatesFromPath(path: string): string[] {
  return [`${path}.py`, `${path}/__init__.py`];
}

function rustCandidatesFromPath(path: string): string[] {
  return [`${path}.rs`, `${path}/mod.rs`];
}

/** Tries `path`, then each prefix that drops trailing segments (item → module). */
function rustResolveFrom(base: string, rest: string, exists: (rel: string) => boolean): string | undefined {
  const segments = rest.split("::");
  for (let i = segments.length; i >= 1; i -= 1) {
    const path = segments.slice(0, i).join("/");
    for (const candidate of rustCandidatesFromPath(posix.join(base, path))) {
      if (exists(candidate)) return candidate;
    }
  }
  return undefined;
}

function goResolveCandidates(target: string, fromDir: string | undefined): string[] {
  // Try the full import path, then each suffix (the module prefix may not be
  // known without go.mod, so the in-repo path is usually a suffix).
  const segments = target.split("/");
  const last = segments[segments.length - 1] ?? target;
  const out: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const suffix = segments.slice(i).join("/");
    if (fromDir !== undefined) {
      out.push(posix.join(fromDir, `${suffix}.go`));
      out.push(posix.join(fromDir, suffix, `${last}.go`));
    }
    out.push(`${suffix}.go`);
    out.push(`${suffix}/${last}.go`);
  }
  return out;
}

function javaResolveCandidates(target: string, fromDir: string | undefined): string[] {
  const path = `${target.replace(/\./g, "/")}.java`;
  const out = ["", "src/", "src/main/java/", "src/test/java/"].map((root) => `${root}${path}`);
  if (fromDir !== undefined) out.push(posix.join(fromDir, path));
  return out;
}

/**
 * Pure best-effort LOCAL import resolution. Returns the repo-relative path of
 * the first candidate that exists in the index, or `undefined` when the target
 * is external/unresolved. Never touches the filesystem — `exists` decides.
 *
 * Kinds:
 *  - esm/commonjs — only `./`/`../` relatives, with extension + index fallbacks
 *  - python — relative `.`/`..` dotted names (against the importing dir) and
 *    absolute dotted names (against the importing dir, then repo root)
 *  - rust — `crate::` (against `src/`), `super::`/`self::` (against dirs)
 *  - go — tail segment as `<seg>.go` / `<seg>/<seg>.go` (dir, then root)
 *  - java — dotted name against classpath roots + the importing dir
 */
export function resolveLocalImport(args: ResolveLocalImportArgs): string | undefined {
  const { target, kind, fromRelPath, exists } = args;
  const fromDir = fromRelPath === undefined ? undefined : posix.dirname(fromRelPath);

  if (kind === "esm" || kind === "commonjs") {
    if (!target.startsWith("./") && !target.startsWith("../")) return undefined;
    if (fromDir === undefined) return undefined;
    const base = posix.normalize(posix.join(fromDir, target));
    for (const candidate of jsResolveCandidates(base)) {
      if (exists(candidate)) return candidate;
    }
    return undefined;
  }

  if (kind === "python") {
    if (target.startsWith(".")) {
      if (fromDir === undefined) return undefined;
      let dots = 0;
      while (target[dots] === ".") dots += 1;
      const rest = target.slice(dots).replace(/\./g, "/");
      let base = fromDir;
      for (let i = 1; i < dots; i += 1) base = posix.dirname(base);
      const path = rest.length > 0 ? posix.join(base, rest) : base;
      for (const candidate of pyCandidatesFromPath(path)) {
        if (exists(candidate)) return candidate;
      }
      return undefined;
    }
    const path = target.replace(/\./g, "/");
    if (fromDir !== undefined) {
      for (const candidate of pyCandidatesFromPath(posix.join(fromDir, path))) {
        if (exists(candidate)) return candidate;
      }
    }
    for (const candidate of pyCandidatesFromPath(path)) {
      if (exists(candidate)) return candidate;
    }
    return undefined;
  }

  if (kind === "rust") {
    if (target.startsWith("crate::")) {
      const rest = target.slice("crate::".length);
      return rest.length > 0 ? rustResolveFrom("src", rest, exists) : undefined;
    }
    if (target.startsWith("super::")) {
      if (fromDir === undefined) return undefined;
      const rest = target.slice("super::".length);
      return rustResolveFrom(posix.dirname(fromDir), rest, exists);
    }
    if (target.startsWith("self::")) {
      if (fromDir === undefined) return undefined;
      const rest = target.slice("self::".length);
      return rustResolveFrom(fromDir, rest, exists);
    }
    return undefined; // external crates (std::, rand, …) are not local
  }

  if (kind === "go") {
    for (const candidate of goResolveCandidates(target, fromDir)) {
      if (exists(candidate)) return candidate;
    }
    return undefined;
  }

  if (kind === "java") {
    for (const candidate of javaResolveCandidates(target, fromDir)) {
      if (exists(candidate)) return candidate;
    }
    return undefined;
  }

  return undefined;
}
