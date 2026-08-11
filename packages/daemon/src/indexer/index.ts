/**
 * Repository indexer — SQLite index + streaming scanner + incremental watcher
 * + tree-sitter symbol/import extraction (plan §11–§13, §15, §16).
 */
export * from "./db.js";
export * from "./scanner.js";
export * from "./watcher.js";
export * from "./service.js";
export * from "../symbols/index.js";
