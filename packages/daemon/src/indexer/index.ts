/**
 * Repository indexer — SQLite index + streaming scanner + incremental watcher
 * (plan §11–§13). Phase 4 later wires symbol/import/dependency extraction into
 * the scanner's marked extension points via the db methods.
 */
export * from "./db.js";
export * from "./scanner.js";
export * from "./watcher.js";
export * from "./service.js";
