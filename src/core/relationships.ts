import type { RawSignalInput } from './types.js';
import { RateDeferred } from './rateLimiter.js';

export interface EntityRef {
  kind: string;
  id: string;
  label: string;
  facts?: Record<string, string>;
}
export interface Link {
  relation: string;
  target: EntityRef;
  evidence: string;
}
export interface Route {
  root: EntityRef;
  links: Link[];
}
export interface RelationshipPlan {
  depth: number;
  seeds(signals: RawSignalInput[], subjectName?: string): Route[];
  // Optional host-facing projection. A blueprint can also consume paths in
  // a shared ranking step with other evidence.
  project?(paths: Route[]): Record<string, unknown>;
  canExpand(node: EntityRef): boolean;
  expand(node: EntityRef): Promise<Link[]>;
}
interface Visit {
  links?: Link[];
  retryAt?: number;
  attempts?: number;
}
export type Graph = Record<string, Visit>;
const key = (node: EntityRef) => JSON.stringify([node.kind, node.id]);

// Replay only reachable paths from current evidence. A shared destination
// needs one lookup, but retains every incoming path and its own provenance.
export function walk(plan: RelationshipPlan, roots: Route[], graph: Graph) {
  const paths: Route[] = [];
  const pending = new Map<string, EntityRef>();
  const seen = new Set<string>();
  const enqueue = (route: Route, edge: Link) => {
    const id = key(edge.target);
    if (!edge.evidence || !edge.relation || !edge.target.id || key(route.root) === id ||
        route.links.some(l => key(l.target) === id)) return;
    const links = [...route.links, edge];
    const fingerprint = JSON.stringify([key(route.root), links.map(l => [l.relation, key(l.target), l.evidence])]);
    if (seen.has(fingerprint)) return;
    seen.add(fingerprint);
    paths.push({ root: route.root, links });
  };
  for (const route of roots) {
    if (route.links.length === 1 && plan.depth > 0) enqueue({ root: route.root, links: [] }, route.links[0]);
  }
  for (const route of paths) {
    const node = route.links.at(-1)!.target;
    if (route.links.length >= plan.depth || !plan.canExpand(node)) continue;
    const id = key(node);
    const edges = graph[id]?.links;
    if (!edges) pending.set(id, node);
    else for (const edge of edges) enqueue(route, edge);
  }
  return { paths, pending };
}

// One expansion per turn, with a durable per-node cooldown. Successful empty
// results are terminal. A deferred node cannot hold up another branch.
export async function advanceRelationships(plan: RelationshipPlan, roots: Route[], previous: Graph,
  expand: boolean, now = Date.now()) {
  const graph = { ...previous };
  let result = walk(plan, roots, graph);
  if (expand) {
    const candidates = [...result.pending].sort(([a], [b]) =>
      (graph[a]?.attempts ?? 0) - (graph[b]?.attempts ?? 0));
    for (const [id, node] of candidates) {
      if ((graph[id]?.retryAt ?? 0) > now) continue;
      try {
        graph[id] = { links: await plan.expand(node) };
      } catch (err) {
        const attempts = (graph[id]?.attempts ?? 0) + 1;
        const retryAt = Math.max(err instanceof RateDeferred ? err.until : 0,
          now + Math.min(3600000, 5000 * 2 ** Math.min(10, attempts - 1)));
        graph[id] = { attempts, retryAt };
      }
      result = walk(plan, roots, graph);
      break;
    }
  }
  const reachable = new Set(result.paths.map(p => key(p.links.at(-1)!.target)));
  for (const id of Object.keys(graph)) if (!reachable.has(id)) delete graph[id];
  let next = Infinity;
  for (const id of result.pending.keys()) next = Math.min(next, graph[id]?.retryAt ?? now);
  return { graph, paths: result.paths, next };
}
