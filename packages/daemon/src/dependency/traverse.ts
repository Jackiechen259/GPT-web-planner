/**
 * Bounded dependency-graph traversal (plan §16, §24, §50).
 *
 * `traceDependencies` BFS-walks the `dependencies` table from a start file,
 * direction-aware: "dependencies" follows outgoing edges (what the file
 * imports/needs), "dependents" follows incoming edges (what imports/needs this
 * file). Both depth (default/max 5) and node count (default/max 200) are hard
 * limits per §50, enforced with structured truncation metadata — a huge repo
 * can never produce an enormous MCP response.
 *
 * `findCycles` reports elementary cycles (a→b→a, …) up to a bounded depth so
 * huge repos don't explode; it is a best-effort overview/analysis helper.
 */
import { MAX_DEPENDENCY_DEPTH, MAX_DEPENDENCY_NODES } from "@repobridge/shared";
import type { IndexDb } from "../indexer/db.js";

/** Thrown when `traceDependencies` cannot find the start file in the index. */
export class DependencyFileNotFoundError extends Error {
  readonly code = "FILE_NOT_FOUND";
  constructor(readonly path: string) {
    super(`file not found in index: ${path}`);
    this.name = "DependencyFileNotFoundError";
  }
}

export type TraceDirection = "dependencies" | "dependents";

/** One graph node — files are the unit for this task (§24). */
export interface GraphNode {
  /** Repo-relative path. */
  path: string;
  kind: "file";
}

export interface TraceResult {
  /** BFS nodes; the start file is first. */
  nodes: GraphNode[];
  /** Directed edges as repo-relative paths (`from` → `to`). */
  edges: { from: string; to: string }[];
  truncated: { depth: boolean; nodes: boolean };
  /** The effective (clamped) limits. */
  maxDepth: number;
  maxNodes: number;
}

export interface TraceOptions {
  db: IndexDb;
  /** Repo-relative path of the start file. */
  filePath: string;
  direction: TraceDirection;
  /** Override the §50 depth cap (default/max 5, clamped to [0, 5]). */
  maxDepth?: number;
  /** Override the §50 node cap (default/max 200, clamped to [1, 200]). */
  maxNodes?: number;
}

/** Clamps a requested bound to [min, max], defaulting to `fallback` when missing/non-finite. */
function clampBound(value: number | undefined, fallback: number, min: number, max: number): number {
  const requested = value === undefined || !Number.isFinite(value) ? fallback : Math.floor(value);
  return Math.min(Math.max(requested, min), max);
}

/**
 * BFS trace of the dependency graph from `filePath`, depth- and node-limited.
 * The start node is always included. Nodes are visited once (a diamond visits
 * its shared target once); edges are recorded for every already-present node,
 * so `b→d` and `c→d` both appear in a diamond. When the node cap stops new
 * nodes, `truncated.nodes` is set; when a node sits at the depth cap with
 * edges beyond, `truncated.depth` is set.
 */
export function traceDependencies(options: TraceOptions): TraceResult {
  const { db, filePath, direction } = options;
  const maxDepth = clampBound(options.maxDepth, MAX_DEPENDENCY_DEPTH, 0, MAX_DEPENDENCY_DEPTH);
  const maxNodes = clampBound(options.maxNodes, MAX_DEPENDENCY_NODES, 1, MAX_DEPENDENCY_NODES);

  const start = db.getFileByPath(filePath);
  if (start === null) throw new DependencyFileNotFoundError(filePath);

  const truncated = { depth: false, nodes: false };
  const nodes: GraphNode[] = [{ path: start.path, kind: "file" }];
  const edges: { from: string; to: string }[] = [];
  const visited = new Set<string>([start.path]);
  // BFS queue: [fileId, path, depth]
  const queue: Array<[string, string, number]> = [[start.id, start.path, 0]];
  let head = 0;

  while (head < queue.length) {
    const entry = queue[head];
    head += 1;
    const [fileId, fromPath, depth] = entry as [string, string, number];
    const neighbors =
      direction === "dependencies" ? db.getOutgoingDependencies(fileId) : db.getIncomingDependencies(fileId);

    if (depth >= maxDepth) {
      // Depth-truncated only when a neighbor at the cap would be a *new* node —
      // back-edges to already-visited cycle members are not deeper structure.
      if (neighbors.some((n) => !visited.has(n.path))) truncated.depth = true;
      continue;
    }

    for (const neighbor of neighbors) {
      if (visited.has(neighbor.path)) {
        // Already in the graph (reached via another path): record the edge but
        // do not re-enqueue — nodes appear exactly once.
        edges.push(edgeFor(direction, fromPath, neighbor.path));
        continue;
      }
      if (nodes.length >= maxNodes) {
        truncated.nodes = true;
        continue; // the node and its edge are omitted once the cap is hit
      }
      visited.add(neighbor.path);
      nodes.push({ path: neighbor.path, kind: "file" });
      edges.push(edgeFor(direction, fromPath, neighbor.path));
      queue.push([neighbor.id, neighbor.path, depth + 1]);
    }
  }

  return { nodes, edges, truncated, maxDepth, maxNodes };
}

/**
 * Edges always point in the actual import direction (dependent → depended-on):
 * for "dependencies" the current node is the importer (`current → neighbor`);
 * for "dependents" the neighbor is the importer (`neighbor → current`).
 */
function edgeFor(direction: TraceDirection, current: string, neighbor: string): { from: string; to: string } {
  return direction === "dependencies"
    ? { from: current, to: neighbor }
    : { from: neighbor, to: current };
}

export interface FindCyclesOptions {
  /**
   * Maximum cycle length (hops; a cycle of length L is reported when L ≤ this).
   * Default/max 5, clamped to [2, 5] — self-loops are ignored.
   */
  maxDepth?: number;
  /** Stop after this many distinct cycles (bounds output; default 1000). */
  maxCycles?: number;
}

/** Work cap per `findCycles` run — dense graphs can't make the DFS explode. */
const MAX_CYCLE_STEPS = 200_000;

/**
 * Elementary cycles (a→b→a, a→b→c→a, …) up to a bounded depth, reported as
 * ordered repo-relative paths. Cycles are canonicalised by rotating each to its
 * smallest node first, so the same cycle is never reported twice. Bounded by
 * `maxDepth` (length), `maxCycles` (distinct cycles) and an internal step
 * budget — best-effort for huge repositories.
 */
export function findCycles(db: IndexDb, options: FindCyclesOptions = {}): string[][] {
  const maxDepth = clampBound(options.maxDepth, MAX_DEPENDENCY_DEPTH, 2, MAX_DEPENDENCY_DEPTH);
  const maxCycles = clampBound(options.maxCycles, 1000, 1, 100_000);

  const adjacency = new Map<string, string[]>();
  for (const edge of db.getAllDependencyEdges()) {
    const list = adjacency.get(edge.sourcePath);
    if (list === undefined) adjacency.set(edge.sourcePath, [edge.targetPath]);
    else if (!list.includes(edge.targetPath)) list.push(edge.targetPath);
  }

  const cycles: string[][] = [];
  const seenKeys = new Set<string>();
  let steps = 0;

  const record = (start: string, trail: string[]): void => {
    // `trail` is the distinct-node trail that returns to `start`; the ring of
    // distinct nodes in order is [...trail, start]. Canonicalise by rotating the
    // ring to its smallest node first, so [a,b,a] and [b,a,b] are one cycle.
    const ring = [...trail, start];
    let minIndex = 0;
    for (let i = 1; i < ring.length; i += 1) {
      if ((ring[i] ?? "") < (ring[minIndex] ?? "")) minIndex = i;
    }
    const rotated = ring.slice(minIndex).concat(ring.slice(0, minIndex));
    const key = rotated.join("\n"); // repo-relative paths never contain newlines
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    // Emit a readable closed walk a→b→…→a.
    const first = rotated[0];
    if (first !== undefined) cycles.push([...rotated, first]);
  };

  // DFS from every node with outgoing edges; a node on a cycle always has an
  // outgoing edge, so every cycle is discovered from some member.
  for (const start of adjacency.keys()) {
    if (cycles.length >= maxCycles) break;
    const trail: string[] = [];
    const onTrail = new Set<string>();

    const dfs = (current: string): void => {
      if (steps >= MAX_CYCLE_STEPS || cycles.length >= maxCycles) return;
      steps += 1;
      const neighbors = adjacency.get(current) ?? [];
      for (const next of neighbors) {
        if (steps >= MAX_CYCLE_STEPS || cycles.length >= maxCycles) return;
        if (next === current) continue; // self-loops are ignored (documented above)
        if (next === start && trail.length >= 1) {
          // Elementary cycle (length ≥ 2 distinct nodes) back to the start.
          record(start, trail);
          if (cycles.length >= maxCycles) return;
          continue;
        }
        // Descend only while the eventual cycle stays within maxDepth distinct
        // nodes (trail nodes + start). trail.length < maxDepth - 1 before push.
        if (trail.length >= maxDepth - 1) continue;
        if (onTrail.has(next)) continue; // keep cycles elementary
        trail.push(next);
        onTrail.add(next);
        dfs(next);
        onTrail.delete(next);
        trail.pop();
      }
    };

    dfs(start);
  }

  return cycles;
}
