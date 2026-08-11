/**
 * Tree-sitter grammar runtime + loader (plan §15).
 *
 * Runtime choice: **web-tree-sitter 0.20.8** (WASM, no native compile) with
 * **tree-sitter-wasms 0.1.13** grammar binaries. This pairing was verified to
 * load and parse under Bun (the standalone-executable target) — the newer
 * web-tree-sitter 0.22+ requires the newer WASM linking format that the
 * tree-sitter-wasms binaries do not use, and the @vscode/tree-sitter-wasm
 * package omits the C/JSON/YAML/TOML grammars this product needs. Grammar
 * loading is async (`Parser.Language.load` is a Promise), so `getParser` is
 * async and cached per language.
 *
 * Grammar resolution for the standalone executable (which cannot read
 * `node_modules`), in order:
 *   1. `<dataDir>/grammars/<file>`          — configured via `configureGrammarDirs`
 *   2. `<executable dir>/grammars/<file>`   — `path.dirname(process.execPath)`
 *   3. dev fallback into node_modules        — `tree-sitter-wasms/out/<file>`
 *
 * Phase 14 (release) copies the grammar files AND the runtime `tree-sitter.wasm`
 * into one of those directories; until then, the dev fallback keeps `bun
 * src/index.ts` working. Any load failure degrades to `null` (the extractors
 * return `ok:false`) and logs a warning once — symbol extraction never throws.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import Parser from "web-tree-sitter";
import type { Logger } from "../logging/index.js";
import { grammarFileName, isSupportedLanguage, RUNTIME_GRAMMAR_FILE } from "./registry.js";
import type { SourceLanguage } from "./types.js";

const requireFromThisFile = createRequire(import.meta.url);

/** `null` until configured; the indexer sets it to the daemon data dir. */
let configuredDataDir: string | null = null;
let logger: Logger | null = null;

/** Search roots for a grammar file, first match wins (see module docs). */
function searchDirs(): string[] {
  const dirs: string[] = [];
  if (configuredDataDir !== null) dirs.push(join(configuredDataDir, "grammars"));
  try {
    dirs.push(join(dirname(process.execPath), "grammars"));
  } catch {
    // process.execPath is always defined under Bun; defensive only.
  }
  return dirs;
}

/**
 * Points the grammar loader at a data dir and (optionally) a logger. Called by
 * the index service at startup; the default search chain works without it
 * (executable-dir grammars + node_modules dev fallback).
 */
export function configureGrammarDirs(dataDir: string, log?: Logger): void {
  configuredDataDir = dataDir;
  if (log !== undefined) logger = log;
}

const warnedOnce = new Set<string>();
function warnOnce(key: string, message: string): void {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  if (logger !== null) logger.warn(message);
  else console.warn(`[repobridge:grammar] ${message}`);
}

/** Reads a resource from the search chain; dev fallback then null. */
function readResource(fileName: string, devFallback: () => Buffer | null): Buffer | null {
  for (const dir of searchDirs()) {
    const candidate = join(dir, fileName);
    try {
      if (existsSync(candidate)) return readFileSync(candidate);
    } catch {
      // A missing/unreadable grammar degrades gracefully below.
    }
  }
  try {
    return devFallback();
  } catch {
    return null;
  }
}

/** Dev fallback for the runtime wasm (ships inside the web-tree-sitter package). */
function devRuntimeWasm(): Buffer | null {
  const pkg = requireFromThisFile.resolve("web-tree-sitter");
  return readFileSync(join(dirname(pkg), RUNTIME_GRAMMAR_FILE));
}

/** Dev fallback for a grammar wasm (ships inside the tree-sitter-wasms package). */
function devGrammarWasm(fileName: string): Buffer | null {
  const resolved = requireFromThisFile.resolve(`tree-sitter-wasms/out/${fileName}`);
  return readFileSync(resolved);
}

// --- runtime lifecycle -------------------------------------------------------

let runtimeReady = false;
let runtimeFailed = false;
let runtimeInitPromise: Promise<boolean> | null = null;

/** Initialises the tree-sitter WASM runtime exactly once (idempotent). */
function ensureRuntime(): Promise<boolean> {
  if (runtimeReady) return Promise.resolve(true);
  if (runtimeFailed) return Promise.resolve(false);
  if (runtimeInitPromise !== null) return runtimeInitPromise;
  runtimeInitPromise = (async () => {
    const wasm = readResource(RUNTIME_GRAMMAR_FILE, devRuntimeWasm);
    if (wasm === null) {
      warnOnce("runtime-missing", `tree-sitter runtime wasm not found (expected tree-sitter.wasm in a grammars dir)`);
      runtimeFailed = true;
      return false;
    }
    try {
      await Parser.init({ wasmBinary: wasm });
      runtimeReady = true;
      return true;
    } catch (err) {
      warnOnce(
        "runtime-init-failed",
        `tree-sitter WASM runtime failed to initialise: ${err instanceof Error ? err.message : String(err)}`,
      );
      runtimeFailed = true;
      return false;
    }
  })();
  return runtimeInitPromise;
}

// --- grammar loading ---------------------------------------------------------

/** Language → parser. Presence in the map means "resolved"; `null` = failed. */
const parserCache = new Map<SourceLanguage, Parser | null>();

/**
 * Returns a Parser bound to `language`, loading + caching its grammar. Returns
 * `null` when the language is unsupported, the runtime failed, or the grammar
 * wasm could not be loaded/instantiated — callers must treat `null` as a
 * graceful "no extraction for this file".
 */
export async function getParser(language: string): Promise<Parser | null> {
  if (!isSupportedLanguage(language)) return null;
  const existing = parserCache.get(language);
  if (existing !== undefined) return existing;

  const ready = await ensureRuntime();
  if (!ready) return null;

  const fileName = grammarFileName(language);
  const bytes = readResource(fileName, () => devGrammarWasm(fileName));
  if (bytes === null) {
    warnOnce(`grammar-missing-${fileName}`, `grammar wasm not found for ${language} (expected ${fileName})`);
    parserCache.set(language, null);
    return null;
  }

  try {
    const lang = await Parser.Language.load(bytes);
    const parser = new Parser();
    parser.setLanguage(lang);
    parserCache.set(language, parser);
    return parser;
  } catch (err) {
    warnOnce(
      `grammar-load-${fileName}`,
      `failed to load grammar ${fileName} for ${language}: ${err instanceof Error ? err.message : String(err)}`,
    );
    parserCache.set(language, null);
    return null;
  }
}

/** Clears cached parsers/runtime (test isolation). */
export function resetGrammarRuntime(): void {
  parserCache.clear();
  runtimeReady = false;
  runtimeFailed = false;
  runtimeInitPromise = null;
  warnedOnce.clear();
}
