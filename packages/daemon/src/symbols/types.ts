/**
 * Symbol/import extraction types (plan §15, §16).
 *
 * Symbol kinds are the stable strings from plan §15; `IndexedSymbol` mirrors the
 * `symbols` table columns (lines are 1-based). `IndexedImport` mirrors the
 * `imports` table. These types are the storage contract shared by the
 * extractors, the indexer integration and the DB layer.
 */

/** Symbol kinds extracted (plan §15). */
export const SYMBOL_KINDS = [
  "class",
  "interface",
  "function",
  "method",
  "type",
  "enum",
  "struct",
  "module",
  "constant",
  "import",
  "export",
] as const;
export type SymbolKind = (typeof SYMBOL_KINDS)[number];

/** One extracted symbol; lines are 1-based. */
export interface IndexedSymbol {
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  /** Name of the enclosing symbol (e.g. a method's class). */
  parent?: string;
  /** Best-effort single-line signature (e.g. `export async function f(...)`). */
  signature?: string;
}

/** Result of `extractSymbols` — the graceful-fallback contract. */
export interface SymbolExtraction {
  symbols: IndexedSymbol[];
  /**
   * `false` when the language is unsupported, the grammar could not be loaded,
   * or the source failed to parse. The indexer treats `ok:false` as "no
   * symbols for this file" and never lets it abort indexing.
   */
  ok: boolean;
  error?: string;
}

/** Import statement families (plan §16). */
export const IMPORT_KINDS = ["esm", "commonjs", "python", "rust", "go", "java"] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];

/** One extracted import statement. */
export interface IndexedImport {
  /** Module/package target as written (e.g. `./mod`, `pathlib`, `std::collections`). */
  target: string;
  kind: ImportKind;
  /** 1-based line of the statement. */
  line: number;
  /**
   * Repo-relative path of the resolved local file, set only when best-effort
   * local resolution succeeded. External/unresolved targets leave it unset —
   * the dependency task (plan §16) distinguishes local/external/unresolved.
   */
  resolvedPath?: string;
}

/** Classifier language names the symbol extractor supports (plan §15). */
export const SOURCE_LANGUAGES = [
  "typescript",
  "tsx",
  "javascript",
  "jsx",
  "python",
  "rust",
  "go",
  "java",
  "c",
  "cpp",
  "csharp",
  "json",
  "yaml",
  "toml",
] as const;
export type SourceLanguage = (typeof SOURCE_LANGUAGES)[number];
