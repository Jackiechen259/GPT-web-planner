/**
 * Tree-sitter symbol extraction (plan §15).
 *
 * Walks each language's parse tree with a per-language node-kind map: grammar
 * node type → symbol kind + how to read name/signature/range. Methods resolve
 * their `parent` from the nearest enclosing container (class/interface/struct)
 * tracked on a scope stack. Signatures are the first line of the declaration
 * text, trimmed and length-capped.
 *
 * Graceful-fallback contract: `extractSymbols` NEVER throws. Unsupported
 * language, missing grammar, failed parse, or a root with ERROR nodes →
 * `{ symbols: [], ok: false, error }`. The indexer treats that as "no symbols
 * for this file", never as an indexing failure.
 *
 * JSON/YAML/TOML mapping (documented in the brief): document structure is
 * extracted as symbols — a key whose value is an object/array → kind `type`, a
 * scalar key → kind `constant` (JSON/TOML), YAML nested mappings → `type` with
 * the parent key as `parent`. TOML `[table]` headers → kind `module`.
 *
 * Note: `Parser.Language.load` is async, so `extractSymbols` returns a Promise
 * (the pure/deterministic contract — same source → same symbols — is unchanged).
 */
import Parser from "web-tree-sitter";
import { getParser } from "./grammar.js";
import { extractImportsFromRoot } from "./imports.js";
import type { IndexedImport, IndexedSymbol, SourceLanguage, SymbolExtraction, SymbolKind } from "./types.js";

/** One symbol rule: inspect a grammar node, produce symbols + scope marker. */
interface RuleResult {
  symbols: IndexedSymbol[];
  /**
   * Scope marker for descendants: a container name (class/struct/…) makes them
   * its children (`parent`), `null` marks a function-like scope so nested
   * declarations are not treated as module-level symbols.
   */
  push?: string | null;
}
type SymbolRule = (node: Parser.SyntaxNode, ctx: WalkContext) => RuleResult | null;

interface WalkContext {
  /** Stack of scope markers; `null` = function-like, string = container name. */
  scopes: Array<string | null>;
}

/** Nearest enclosing container name, or undefined at module level. */
function topScope(scopes: Array<string | null>): string | undefined {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const s = scopes[i];
    if (s !== null) return s;
  }
  return undefined;
}

function makeSym(
  node: Parser.SyntaxNode,
  kind: SymbolKind,
  name: string,
  parent: string | undefined,
  signature: string,
): IndexedSymbol {
  return {
    name,
    kind,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    parent,
    signature,
  };
}

/** First line of a node's text, trimmed + length-capped (best-effort signature). */
function signatureOf(node: Parser.SyntaxNode, max = 240): string {
  // split with a limit of 1 stops at the first separator — no per-line array.
  const firstLine = node.text.split("\n", 1)[0]?.trim() ?? "";
  return firstLine.length > max ? `${firstLine.slice(0, max)}…` : firstLine;
}

function namedChildren(node: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = [];
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child !== null) out.push(child);
  }
  return out;
}

/** Direct named child of one of `types`, or undefined. */
function childOfType(node: Parser.SyntaxNode, types: readonly string[]): Parser.SyntaxNode | undefined {
  for (const child of namedChildren(node)) {
    if (types.includes(child.type)) return child;
  }
  return undefined;
}

/** First descendant (including `node`) of one of `types`, DFS pre-order. */
function descendantOfType(node: Parser.SyntaxNode, types: ReadonlySet<string>): Parser.SyntaxNode | undefined {
  if (types.has(node.type)) return node;
  for (const child of namedChildren(node)) {
    const found = descendantOfType(child, types);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Strips surrounding single/double quotes. */
function stripQuotes(text: string): string {
  const t = text.trim();
  if (t.length >= 2 && (t.startsWith('"') || t.startsWith("'")) && t.endsWith(t[0] ?? "")) {
    return t.slice(1, -1);
  }
  return t;
}

// --- JS/TS family (typescript, tsx, javascript, jsx) --------------------------

const JS_DECLARATION_TYPES = new Set([
  "class_declaration",
  "function_declaration",
  "generator_function_declaration",
  "interface_declaration",
  "type_alias_declaration",
  "enum_declaration",
  "lexical_declaration",
  "function_signature",
]);

function jsModuleLevel(scopes: Array<string | null>): boolean {
  return scopes.length === 0;
}

function jsLexicalDeclaration(node: Parser.SyntaxNode, ctx: WalkContext): RuleResult | null {
  if (!jsModuleLevel(ctx.scopes)) return null; // only module-level consts/lets are symbols
  const symbols: IndexedSymbol[] = [];
  for (const declarator of namedChildren(node)) {
    if (declarator.type !== "variable_declarator") continue;
    const name = childOfType(declarator, ["identifier", "array_pattern", "object_pattern"]);
    if (name === undefined || name.type !== "identifier") continue;
    const value = namedChildren(declarator).find(
      (c) => c.type === "arrow_function" || c.type === "function_expression",
    );
    const kind: SymbolKind = value === undefined ? "constant" : "function";
    symbols.push(makeSym(declarator, kind, name.text, undefined, signatureOf(declarator)));
  }
  return symbols.length === 0 ? null : { symbols, push: null };
}

function jsImportName(node: Parser.SyntaxNode): string {
  const target = childOfType(node, ["string"]);
  if (target !== undefined) return stripQuotes(target.text) || "(import)";
  // No source string (e.g. `import * as x` without from?) — use the clause.
  return "(import)";
}

function jsExportStatement(node: Parser.SyntaxNode): RuleResult | null {
  // A wrapped declaration (export class/function/…) emits its own symbol.
  if (namedChildren(node).some((c) => JS_DECLARATION_TYPES.has(c.type))) return null;
  const clause = childOfType(node, ["export_clause", "export_assignment"]);
  if (clause === undefined) return null;
  const specNames = namedChildren(clause)
    .filter((c) => c.type === "export_specifier")
    .map((c) => childOfType(c, ["identifier", "string"])?.text ?? "(anonymous)");
  const name = specNames.length > 0 ? specNames.join(", ") : stripQuotes(clause.text) || "(export)";
  return { symbols: [makeSym(node, "export", name, undefined, signatureOf(node))] };
}

const jsFamilyRules: Record<string, SymbolRule> = {
  class_declaration: (n, ctx) => {
    const name = childOfType(n, ["type_identifier", "identifier"]);
    if (name === undefined) return null;
    return {
      symbols: [makeSym(n, "class", name.text, topScope(ctx.scopes), signatureOf(n))],
      push: name.text,
    };
  },
  interface_declaration: (n, ctx) => {
    const name = childOfType(n, ["type_identifier"]);
    if (name === undefined) return null;
    return {
      symbols: [makeSym(n, "interface", name.text, topScope(ctx.scopes), signatureOf(n))],
      push: name.text,
    };
  },
  enum_declaration: (n, ctx) => {
    const name = childOfType(n, ["identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "enum", name.text, topScope(ctx.scopes), signatureOf(n))] };
  },
  function_declaration: (n, ctx) => {
    const name = childOfType(n, ["identifier"]);
    return {
      symbols: [makeSym(n, "function", name?.text ?? "(anonymous)", topScope(ctx.scopes), signatureOf(n))],
      push: null,
    };
  },
  generator_function_declaration: (n, ctx) => {
    const name = childOfType(n, ["identifier"]);
    return {
      symbols: [makeSym(n, "function", name?.text ?? "(anonymous)", topScope(ctx.scopes), signatureOf(n))],
      push: null,
    };
  },
  method_definition: (n, ctx) => {
    const name = childOfType(n, ["property_identifier"]);
    return {
      symbols: [makeSym(n, "method", name?.text ?? "(anonymous)", topScope(ctx.scopes), signatureOf(n))],
      push: null,
    };
  },
  method_signature: (n, ctx) => {
    const name = childOfType(n, ["property_identifier"]);
    return {
      symbols: [makeSym(n, "method", name?.text ?? "(anonymous)", topScope(ctx.scopes), signatureOf(n))],
      push: null,
    };
  },
  type_alias_declaration: (n) => {
    const name = childOfType(n, ["type_identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "type", name.text, undefined, signatureOf(n))] };
  },
  public_field_definition: (n, ctx) => {
    const name = childOfType(n, ["property_identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "constant", name.text, topScope(ctx.scopes), signatureOf(n))] };
  },
  lexical_declaration: (n, ctx) => jsLexicalDeclaration(n, ctx),
  // TS `namespace Foo {}` / `declare module "x" {}` → module symbols.
  internal_module: (n, ctx) => jsModuleLike(n, ctx),
  module: (n, ctx) => jsModuleLike(n, ctx),
  import_statement: (n) => ({ symbols: [makeSym(n, "import", jsImportName(n), undefined, signatureOf(n))] }),
  export_statement: (n) => jsExportStatement(n),
};

function jsModuleLike(n: Parser.SyntaxNode, ctx: WalkContext): RuleResult | null {
  const name = childOfType(n, ["identifier", "string"]);
  if (name === undefined) return null;
  return {
    symbols: [makeSym(n, "module", name.text, topScope(ctx.scopes), signatureOf(n))],
    push: name.text,
  };
}

// --- Python -------------------------------------------------------------------

function pyName(node: Parser.SyntaxNode): string | undefined {
  return childOfType(node, ["identifier"])?.text;
}

function pyImportSymbols(node: Parser.SyntaxNode): RuleResult {
  const names = namedChildren(node)
    .filter((c) => c.type === "dotted_name" || c.type === "aliased_import" || c.type === "wildcard_import")
    .map((c) => {
      if (c.type === "aliased_import") return childOfType(c, ["dotted_name"])?.text ?? c.text;
      return c.text;
    });
  const name = names.join(", ") || "(import)";
  return { symbols: [makeSym(node, "import", name, undefined, signatureOf(node))] };
}

function pyImportFromSymbols(node: Parser.SyntaxNode): RuleResult {
  const first = namedChildren(node)[0];
  const name = first === undefined ? "(import)" : first.text;
  return { symbols: [makeSym(node, "import", name, undefined, signatureOf(node))] };
}

function pyAssignmentSymbols(node: Parser.SyntaxNode, ctx: WalkContext): RuleResult | null {
  // Module-level and class-level assignments only — anything inside a function
  // (a `null` scope marker) is a local variable, not a symbol.
  if (ctx.scopes.some((s) => s === null)) return null;
  const assignment = namedChildren(node).find((c) => c.type === "assignment" || c.type === "augmented_assignment");
  if (assignment === undefined) return null;
  const lhs = childOfType(assignment, ["identifier", "tuple_pattern", "list_pattern", "subscript", "attribute"]);
  if (lhs === undefined || lhs.type !== "identifier") return null;
  const parent = topScope(ctx.scopes); // class name when inside a class body
  return { symbols: [makeSym(node, "constant", lhs.text, parent, signatureOf(node))] };
}

const pythonRules: Record<string, SymbolRule> = {
  class_definition: (n) => {
    const name = pyName(n);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "class", name, undefined, signatureOf(n))], push: name };
  },
  function_definition: (n, ctx) => {
    const parent = topScope(ctx.scopes);
    const kind: SymbolKind = parent === undefined ? "function" : "method";
    return {
      symbols: [makeSym(n, kind, pyName(n) ?? "(anonymous)", parent, signatureOf(n))],
      push: null,
    };
  },
  import_statement: (n) => pyImportSymbols(n),
  import_from_statement: (n) => pyImportFromSymbols(n),
  expression_statement: (n, ctx) => pyAssignmentSymbols(n, ctx),
};

// --- Rust ---------------------------------------------------------------------

function rustUseTarget(node: Parser.SyntaxNode): string {
  const target = namedChildren(node)[0];
  if (target === undefined) return "(use)";
  return target.text.replace(/\s+/g, ""); // `use std::collections::{a, b}` → std::collections::{a,b}
}

const rustRules: Record<string, SymbolRule> = {
  struct_item: (n) => {
    const name = childOfType(n, ["type_identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "struct", name.text, undefined, signatureOf(n))], push: name.text };
  },
  enum_item: (n) => {
    const name = childOfType(n, ["type_identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "enum", name.text, undefined, signatureOf(n))] };
  },
  trait_item: (n) => {
    const name = childOfType(n, ["type_identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "interface", name.text, undefined, signatureOf(n))], push: name.text };
  },
  impl_item: (n) => {
    // Parent for methods = the impl target (last direct type identifier, so
    // `impl Shape for Point` resolves to Point).
    const ids = namedChildren(n).filter((c) => c.type === "type_identifier");
    const target = ids[ids.length - 1];
    return target === undefined ? null : { symbols: [], push: target.text };
  },
  function_item: (n, ctx) => {
    const parent = topScope(ctx.scopes);
    const kind: SymbolKind = parent === undefined ? "function" : "method";
    const name = childOfType(n, ["identifier"]);
    return {
      symbols: [makeSym(n, kind, name?.text ?? "(anonymous)", parent, signatureOf(n))],
      push: null,
    };
  },
  function_signature_item: (n, ctx) => {
    const name = childOfType(n, ["identifier"]);
    return {
      symbols: [makeSym(n, "method", name?.text ?? "(anonymous)", topScope(ctx.scopes), signatureOf(n))],
      push: null,
    };
  },
  type_item: (n) => {
    const name = childOfType(n, ["type_identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "type", name.text, undefined, signatureOf(n))] };
  },
  const_item: (n) => {
    const name = childOfType(n, ["identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "constant", name.text, undefined, signatureOf(n))] };
  },
  static_item: (n) => {
    const name = childOfType(n, ["identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "constant", name.text, undefined, signatureOf(n))] };
  },
  mod_item: (n) => {
    const name = childOfType(n, ["identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "module", name.text, undefined, signatureOf(n))] };
  },
  use_declaration: (n) => ({ symbols: [makeSym(n, "import", rustUseTarget(n), undefined, signatureOf(n))] }),
};

// --- Go -----------------------------------------------------------------------

function goTypeDeclaration(node: Parser.SyntaxNode): RuleResult | null {
  const symbols: IndexedSymbol[] = [];
  for (const spec of namedChildren(node)) {
    if (spec.type !== "type_spec") continue;
    const name = childOfType(spec, ["type_identifier"]);
    if (name === undefined) continue;
    const inner = childOfType(spec, ["struct_type", "interface_type"]);
    const kind: SymbolKind =
      inner?.type === "struct_type" ? "struct" : inner?.type === "interface_type" ? "interface" : "type";
    symbols.push(makeSym(spec, kind, name.text, undefined, signatureOf(spec)));
  }
  return symbols.length === 0 ? null : { symbols };
}

function goReceiverType(node: Parser.SyntaxNode): string | undefined {
  const receiver = childOfType(node, ["parameter_list"]);
  if (receiver === undefined) return undefined;
  const decl = descendantOfType(receiver, new Set(["parameter_declaration", "variadic_parameter_declaration"]));
  if (decl === undefined) return undefined;
  const t = descendantOfType(decl, new Set(["type_identifier", "qualified_type", "pointer_type", "generic_type"]));
  if (t === undefined) return undefined;
  return descendantOfType(t, new Set(["type_identifier"]))?.text;
}

function goImportName(node: Parser.SyntaxNode): string {
  const str = childOfType(node, ["interpreted_string_literal", "raw_string_literal"]);
  return str === undefined ? "(import)" : stripQuotes(str.text);
}

/** All descendants (excluding `node`) of a given grammar type, DFS order. */
function collectNodes(node: Parser.SyntaxNode, type: string): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = [];
  const visit = (n: Parser.SyntaxNode): void => {
    for (const c of namedChildren(n)) {
      if (c.type === type) out.push(c);
      else visit(c);
    }
  };
  visit(node);
  return out;
}

const goRules: Record<string, SymbolRule> = {
  type_declaration: (n) => goTypeDeclaration(n),
  function_declaration: (n) => {
    const name = childOfType(n, ["identifier"]);
    return {
      symbols: [makeSym(n, "function", name?.text ?? "(anonymous)", undefined, signatureOf(n))],
      push: null,
    };
  },
  method_declaration: (n) => {
    const name = childOfType(n, ["field_identifier"]);
    return {
      symbols: [makeSym(n, "method", name?.text ?? "(anonymous)", goReceiverType(n), signatureOf(n))],
      push: null,
    };
  },
  const_declaration: (n) => {
    const symbols = namedChildren(n)
      .filter((c) => c.type === "const_spec")
      .map((c) => childOfType(c, ["identifier"])?.text ?? "(anonymous)")
      .map((name, i) => {
        const spec = namedChildren(n).filter((c) => c.type === "const_spec")[i];
        return spec === undefined
          ? null
          : makeSym(spec, "constant" as SymbolKind, name, undefined, signatureOf(spec));
      })
      .filter((s): s is IndexedSymbol => s !== null);
    return symbols.length === 0 ? null : { symbols };
  },
  import_declaration: (n) => {
    // `import_spec`s sit under an `import_spec_list` in the grouped form.
    const specs = collectNodes(n, "import_spec");
    const symbols = specs.map((c) => makeSym(c, "import", goImportName(c), undefined, signatureOf(c)));
    return { symbols };
  },
  package_clause: (n) => {
    const name = childOfType(n, ["package_identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "module", name.text, undefined, signatureOf(n))] };
  },
};

// --- Java ---------------------------------------------------------------------

function javaClassMemberName(node: Parser.SyntaxNode): string | undefined {
  return childOfType(node, ["identifier"])?.text;
}

const javaRules: Record<string, SymbolRule> = {
  class_declaration: (n) => {
    const name = javaClassMemberName(n);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "class", name, undefined, signatureOf(n))], push: name };
  },
  interface_declaration: (n) => {
    const name = javaClassMemberName(n);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "interface", name, undefined, signatureOf(n))], push: name };
  },
  enum_declaration: (n) => {
    const name = javaClassMemberName(n);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "enum", name, undefined, signatureOf(n))], push: name };
  },
  record_declaration: (n) => {
    const name = javaClassMemberName(n);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "class", name, undefined, signatureOf(n))], push: name };
  },
  method_declaration: (n, ctx) => {
    const name = javaClassMemberName(n);
    return {
      symbols: [makeSym(n, "method", name ?? "(anonymous)", topScope(ctx.scopes), signatureOf(n))],
      push: null,
    };
  },
  constructor_declaration: (n, ctx) => {
    const name = javaClassMemberName(n);
    return {
      symbols: [makeSym(n, "method", name ?? "(constructor)", topScope(ctx.scopes), signatureOf(n))],
      push: null,
    };
  },
  field_declaration: (n, ctx) => {
    const symbols = namedChildren(n)
      .filter((c) => c.type === "variable_declarator")
      .map((c) => childOfType(c, ["identifier"])?.text ?? "(anonymous)")
      .map((name, i) => {
        const decl = namedChildren(n).filter((c) => c.type === "variable_declarator")[i];
        return decl === undefined
          ? null
          : makeSym(decl, "constant", name, topScope(ctx.scopes), signatureOf(decl));
      })
      .filter((s): s is IndexedSymbol => s !== null);
    return symbols.length === 0 ? null : { symbols };
  },
  import_declaration: (n) => {
    const name = childOfType(n, ["scoped_identifier"])?.text;
    return { symbols: [makeSym(n, "import", name ?? "(import)", undefined, signatureOf(n))] };
  },
  package_declaration: (n) => {
    const name = childOfType(n, ["scoped_identifier"])?.text;
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "module", name, undefined, signatureOf(n))] };
  },
};

// --- C / C++ ------------------------------------------------------------------

function cFunctionName(node: Parser.SyntaxNode): string | undefined {
  const declarator = childOfType(node, ["function_declarator"]);
  if (declarator === undefined) return undefined;
  return childOfType(declarator, ["identifier", "field_identifier"])?.text;
}

const cRules: Record<string, SymbolRule> = {
  function_definition: (n) => {
    return {
      symbols: [makeSym(n, "function", cFunctionName(n) ?? "(anonymous)", undefined, signatureOf(n))],
      push: null,
    };
  },
  struct_specifier: (n) => {
    const name = childOfType(n, ["type_identifier"]);
    if (name === undefined) return null; // anonymous struct (typedef target names it)
    return { symbols: [makeSym(n, "struct", name.text, undefined, signatureOf(n))] };
  },
  enum_specifier: (n) => {
    const name = childOfType(n, ["type_identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "enum", name.text, undefined, signatureOf(n))] };
  },
  type_definition: (n) => {
    const name = childOfType(n, ["type_identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "type", name.text, undefined, signatureOf(n))] };
  },
  declaration: (n, ctx) => {
    if (ctx.scopes.length !== 0) return null; // top-level initialised globals only
    const symbols = namedChildren(n)
      .filter((c) => c.type === "init_declarator")
      .map((c) => childOfType(c, ["identifier"])?.text ?? "(anonymous)")
      .map((name, i) => {
        const decl = namedChildren(n).filter((c) => c.type === "init_declarator")[i];
        return decl === undefined ? null : makeSym(decl, "constant", name, undefined, signatureOf(decl));
      })
      .filter((s): s is IndexedSymbol => s !== null);
    return symbols.length === 0 ? null : { symbols };
  },
};

const cppRules: Record<string, SymbolRule> = {
  class_specifier: (n, ctx) => {
    const name = childOfType(n, ["type_identifier"]);
    if (name === undefined) return null;
    return {
      symbols: [makeSym(n, "class", name.text, topScope(ctx.scopes), signatureOf(n))],
      push: name.text,
    };
  },
  struct_specifier: (n, ctx) => {
    const name = childOfType(n, ["type_identifier"]);
    if (name === undefined) return null;
    return {
      symbols: [makeSym(n, "struct", name.text, topScope(ctx.scopes), signatureOf(n))],
      push: name.text,
    };
  },
  enum_specifier: (n) => {
    const name = childOfType(n, ["type_identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "enum", name.text, undefined, signatureOf(n))] };
  },
  namespace_definition: (n) => {
    const name = childOfType(n, ["namespace_identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "module", name.text, undefined, signatureOf(n))], push: name.text };
  },
  function_definition: (n, ctx) => {
    const parent = topScope(ctx.scopes);
    const kind: SymbolKind = parent === undefined ? "function" : "method";
    return {
      symbols: [makeSym(n, kind, cFunctionName(n) ?? "(anonymous)", parent, signatureOf(n))],
      push: null,
    };
  },
  // C++ declares methods inside the class as `field_declaration` with a
  // function_declarator (`void draw();`).
  field_declaration: (n, ctx) => {
    const declarator = childOfType(n, ["function_declarator"]);
    if (declarator === undefined) return null;
    const name = childOfType(declarator, ["field_identifier", "identifier"]);
    return {
      symbols: [makeSym(n, "method", name?.text ?? "(anonymous)", topScope(ctx.scopes), signatureOf(n))],
    };
  },
  template_declaration: () => null, // recurse into the inner declaration
};

// --- C# -----------------------------------------------------------------------

const csharpRules: Record<string, SymbolRule> = {
  class_declaration: (n, ctx) => {
    const name = childOfType(n, ["identifier"]);
    if (name === undefined) return null;
    return {
      symbols: [makeSym(n, "class", name.text, topScope(ctx.scopes), signatureOf(n))],
      push: name.text,
    };
  },
  interface_declaration: (n, ctx) => {
    const name = childOfType(n, ["identifier"]);
    if (name === undefined) return null;
    return {
      symbols: [makeSym(n, "interface", name.text, topScope(ctx.scopes), signatureOf(n))],
      push: name.text,
    };
  },
  struct_declaration: (n, ctx) => {
    const name = childOfType(n, ["identifier"]);
    if (name === undefined) return null;
    return {
      symbols: [makeSym(n, "struct", name.text, topScope(ctx.scopes), signatureOf(n))],
      push: name.text,
    };
  },
  enum_declaration: (n) => {
    const name = childOfType(n, ["identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "enum", name.text, undefined, signatureOf(n))] };
  },
  method_declaration: (n, ctx) => {
    const name = childOfType(n, ["identifier"]);
    return {
      symbols: [makeSym(n, "method", name?.text ?? "(anonymous)", topScope(ctx.scopes), signatureOf(n))],
      push: null,
    };
  },
  field_declaration: (n, ctx) => {
    // `public int Count;` → identifier is a direct child; `public string Name = "x";`
    // nests it under `variable_declaration` → `variable_declarator`.
    const out: IndexedSymbol[] = [];
    const collect = (node: Parser.SyntaxNode): void => {
      if (node.type === "variable_declarator") {
        const id = childOfType(node, ["identifier"]);
        if (id !== undefined) out.push(makeSym(node, "constant", id.text, topScope(ctx.scopes), signatureOf(node)));
        return;
      }
      for (const c of namedChildren(node)) collect(c);
    };
    collect(n);
    if (out.length === 0) {
      const direct = childOfType(n, ["identifier"]);
      if (direct !== undefined) {
        out.push(makeSym(n, "constant", direct.text, topScope(ctx.scopes), signatureOf(n)));
      }
    }
    return out.length === 0 ? null : { symbols: out };
  },
  property_declaration: (n, ctx) => {
    const name = childOfType(n, ["identifier"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "constant", name.text, topScope(ctx.scopes), signatureOf(n))] };
  },
  using_directive: (n) => {
    const name = childOfType(n, ["identifier", "qualified_name"]);
    return { symbols: [makeSym(n, "import", name?.text ?? "(import)", undefined, signatureOf(n))] };
  },
  namespace_declaration: (n) => {
    // `namespace App.Models {` — the name is a `qualified_name`, not a plain identifier.
    const name = childOfType(n, ["identifier", "qualified_name"]);
    if (name === undefined) return null;
    return { symbols: [makeSym(n, "module", name.text, undefined, signatureOf(n))], push: name.text };
  },
};

// --- JSON / YAML / TOML (document structure) ----------------------------------

/** JSON: every `pair` is a symbol; object/array values → `type`, scalars → constant. */
function extractJson(root: Parser.SyntaxNode): IndexedSymbol[] {
  const out: IndexedSymbol[] = [];
  const stack: string[] = [];
  const walk = (node: Parser.SyntaxNode): void => {
    if (node.type === "pair") {
      const key = childOfType(node, ["string"])?.text;
      const value = namedChildren(node)[1];
      const isContainer = value !== undefined && (value.type === "object" || value.type === "array");
      const parent = stack.length > 0 ? stack[stack.length - 1] : undefined;
      if (key !== undefined) {
        out.push(makeSym(node, isContainer ? "type" : "constant", stripQuotes(key), parent, signatureOf(node)));
      }
      if (isContainer && value !== undefined && value.type === "object") {
        stack.push(stripQuotes(key ?? "(object)"));
        walk(value);
        stack.pop();
      } else if (value !== undefined) {
        walk(value);
      }
    } else {
      for (const child of namedChildren(node)) walk(child);
    }
  };
  walk(root);
  return out;
}

/** YAML: `block_mapping_pair` → symbol; nested mappings → `type` with parent key. */
function yamlKey(node: Parser.SyntaxNode): string {
  const keyNode = namedChildren(node)[0];
  if (keyNode === undefined) return "(key)";
  const scalar = descendantOfType(keyNode, new Set(["string_scalar", "integer_scalar", "null_scalar", "boolean_scalar"]));
  return scalar?.text ?? keyNode.text;
}

function yamlValueIsContainer(value: Parser.SyntaxNode | undefined): boolean {
  if (value === undefined) return false;
  const inner = descendantOfType(value, new Set(["block_mapping", "block_sequence", "flow_mapping", "flow_sequence"]));
  return inner !== undefined;
}

function extractYaml(root: Parser.SyntaxNode): IndexedSymbol[] {
  const out: IndexedSymbol[] = [];
  const stack: string[] = [];
  const walk = (node: Parser.SyntaxNode): void => {
    if (node.type === "block_mapping_pair") {
      const key = yamlKey(node);
      const value = namedChildren(node)[1];
      const container = yamlValueIsContainer(value);
      const parent = stack.length > 0 ? stack[stack.length - 1] : undefined;
      out.push(makeSym(node, container ? "type" : "constant", key, parent, signatureOf(node)));
      if (container) {
        stack.push(key);
        if (value !== undefined) walk(value);
        stack.pop();
      } else if (value !== undefined) {
        walk(value);
      }
    } else {
      for (const child of namedChildren(node)) walk(child);
    }
  };
  walk(root);
  return out;
}

/** TOML: `[table]` headers → `module`, keys → `constant` under the current table. */
function tomlKey(node: Parser.SyntaxNode): string {
  const key = childOfType(node, ["bare_key", "dotted_key", "quoted_key"]);
  return key === undefined ? "(key)" : key.text;
}

function extractToml(root: Parser.SyntaxNode): IndexedSymbol[] {
  const out: IndexedSymbol[] = [];
  const stack: string[] = [];
  const walk = (node: Parser.SyntaxNode): void => {
    if (node.type === "table" || node.type === "table_array_element") {
      const key = tomlKey(node);
      // `[server.tls]` is a sibling of `[server]` in the tree — derive its
      // parent from the dotted key prefix so `server.tls` nests under `server`.
      const dotted = key.split(".").filter(Boolean);
      const parent = dotted.length > 1 ? dotted.slice(0, -1).join(".") : undefined;
      out.push(makeSym(node, "module", key, parent, signatureOf(node)));
      stack.push(key);
      for (const child of namedChildren(node)) walk(child);
      stack.pop();
    } else if (node.type === "pair") {
      const key = tomlKey(node);
      const parent = stack.length > 0 ? stack[stack.length - 1] : undefined;
      out.push(makeSym(node, "constant", key, parent, signatureOf(node)));
    } else {
      for (const child of namedChildren(node)) walk(child);
    }
  };
  walk(root);
  return out;
}

// --- dispatch -----------------------------------------------------------------

const RULES: Readonly<Record<SourceLanguage, Record<string, SymbolRule>>> = {
  typescript: jsFamilyRules,
  tsx: jsFamilyRules,
  javascript: jsFamilyRules,
  jsx: jsFamilyRules,
  python: pythonRules,
  rust: rustRules,
  go: goRules,
  java: javaRules,
  c: cRules,
  cpp: cppRules,
  csharp: csharpRules,
  json: {},
  yaml: {},
  toml: {},
};

function isJsonFamily(language: SourceLanguage): boolean {
  return language === "json" || language === "yaml" || language === "toml";
}

function walkWithRules(root: Parser.SyntaxNode, rules: Record<string, SymbolRule>): IndexedSymbol[] {
  const out: IndexedSymbol[] = [];
  const ctx: WalkContext = { scopes: [] };
  const walk = (node: Parser.SyntaxNode): void => {
    const rule = rules[node.type];
    let pushed: string | null | undefined;
    if (rule !== undefined) {
      const res = rule(node, ctx);
      if (res !== null) {
        for (const s of res.symbols) out.push(s);
        if (res.push !== undefined) {
          ctx.scopes.push(res.push);
          pushed = res.push;
        }
      }
    }
    for (const child of namedChildren(node)) walk(child);
    if (pushed !== undefined) ctx.scopes.pop();
  };
  walk(root);
  return out;
}

/** Parses `source` with the grammar for `language` (async: grammar load). */
async function parseSource(
  source: string,
  language: string,
): Promise<{ ok: true; root: Parser.SyntaxNode } | { ok: false; error: string }> {
  if (source.length === 0) return { ok: false, error: "empty source" };
  const parser = await getParser(language);
  if (parser === null) return { ok: false, error: `grammar unavailable for ${language}` };
  let tree: Parser.Tree | null;
  try {
    tree = parser.parse(source);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (tree === null) return { ok: false, error: "parser returned no tree" };
  const root = tree.rootNode;
  // tree-sitter recovers from syntax errors, but a root with ERROR nodes means
  // the tree is unreliable — fall back per the graceful contract.
  if (root.hasError()) {
    return { ok: false, error: "parse errors in source" };
  }
  return { ok: true, root };
}

/**
 * Extracts symbols from `source` for `language` (a classifier language name).
 * Never throws — parse/grammar failures return `{ ok: false }`, and the
 * tree walk itself is guarded so an adversarial input that overflows the stack
 * (e.g. hundreds of thousands of nested brackets) degrades to `{ ok: false }`
 * instead of crashing a full scan mid-pass.
 */
export async function extractSymbols(source: string, language: string): Promise<SymbolExtraction> {
  const parsed = await parseSource(source, language);
  if (!parsed.ok) return { symbols: [], ok: false, error: parsed.error };

  try {
    if (isJsonFamily(language as SourceLanguage)) {
      const root = parsed.root;
      const symbols =
        language === "json"
          ? extractJson(root)
          : language === "yaml"
            ? extractYaml(root)
            : extractToml(root);
      return { symbols, ok: true };
    }

    const symbols = walkWithRules(parsed.root, RULES[language as SourceLanguage]);
    return { symbols, ok: true };
  } catch (err) {
    // Includes RangeError from a call-stack overflow on deeply nested input.
    return { symbols: [], ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Extracts both symbols and imports from a single parse (the indexer uses this
 * so a file is parsed once). `ok` reflects the shared parse; on failure both
 * arrays are empty and the caller must not insert rows. Never throws — a walk
 * that overflows the call stack (deeply nested input) returns `ok:false`.
 */
export async function extractSymbolsAndImports(
  source: string,
  language: string,
): Promise<{ symbols: IndexedSymbol[]; imports: IndexedImport[]; ok: boolean; error?: string }> {
  const parsed = await parseSource(source, language);
  if (!parsed.ok) return { symbols: [], imports: [], ok: false, error: parsed.error };
  const root = parsed.root;
  try {
    if (isJsonFamily(language as SourceLanguage)) {
      const symbols =
        language === "json"
          ? extractJson(root)
          : language === "yaml"
            ? extractYaml(root)
            : extractToml(root);
      return { symbols, imports: [], ok: true };
    }
    const symbols = walkWithRules(root, RULES[language as SourceLanguage]);
    const imports = extractImportsFromRoot(root, language as SourceLanguage);
    return { symbols, imports, ok: true };
  } catch (err) {
    return { symbols: [], imports: [], ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
