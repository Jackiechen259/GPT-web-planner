/**
 * Language → grammar registry (plan §15).
 *
 * Maps the security classifier's language names (see `security/classify.ts`) to
 * the `tree-sitter-wasms` grammar WASM file that parses them, so the indexer can
 * skip unsupported languages fast (`isSupportedLanguage`) without touching the
 * grammar loader. JSX has no grammar of its own — the tree-sitter-javascript
 * grammar handles JSX syntax — so `jsx` maps to the javascript grammar file.
 */
import { SOURCE_LANGUAGES, type SourceLanguage } from "./types.js";

/** Classifier language → tree-sitter-wasms grammar file (no directory). */
export const GRAMMAR_FILES: Readonly<Record<SourceLanguage, string>> = {
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript.wasm",
  jsx: "tree-sitter-javascript.wasm", // JSX is parsed by the javascript grammar
  python: "tree-sitter-python.wasm",
  rust: "tree-sitter-rust.wasm",
  go: "tree-sitter-go.wasm",
  java: "tree-sitter-java.wasm",
  c: "tree-sitter-c.wasm",
  cpp: "tree-sitter-cpp.wasm",
  csharp: "tree-sitter-c_sharp.wasm",
  json: "tree-sitter-json.wasm",
  yaml: "tree-sitter-yaml.wasm",
  toml: "tree-sitter-toml.wasm",
};

/** Grammar file names, as a set for fast membership checks. */
const GRAMMAR_FILE_SET: ReadonlySet<string> = new Set(Object.values(GRAMMAR_FILES));

/** Names of the tree-sitter runtime WASM file shipped beside grammars. */
export const RUNTIME_GRAMMAR_FILE = "tree-sitter.wasm";

/** Type guard: is `language` (as produced by the classifier) extractable? */
export function isSupportedLanguage(language: string | undefined): language is SourceLanguage {
  return language !== undefined && (GRAMMAR_FILES as Record<string, string>)[language] !== undefined;
}

/** The grammar file name for a supported language. */
export function grammarFileName(language: SourceLanguage): string {
  return GRAMMAR_FILES[language];
}

/** True when a filename looks like a shipped grammar/runtime WASM resource. */
export function isGrammarResourceFile(filename: string): boolean {
  return filename === RUNTIME_GRAMMAR_FILE || GRAMMAR_FILE_SET.has(filename);
}

/** The supported languages, sorted (used for status/log surfaces). */
export const SUPPORTED_LANGUAGES: readonly string[] = [...SOURCE_LANGUAGES];
