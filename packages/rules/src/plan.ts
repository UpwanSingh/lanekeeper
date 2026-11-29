import {
  type Clash,
  type LaneChangeSet,
  type MergePlan,
  RULE_NAMES,
  type RuleId,
} from "@lanekeeper/protocol";

export interface PlanItem {
  /** Lane id locally, PR number in CI. */
  id: string;
  /** Size of the change (e.g. changed symbols + files); smaller merges first when nothing else decides. */
  size: number;
  createdAt: string;
}

/** Size of a lane's change for merge ordering: changed symbols plus changed files. */
export function planItemSize(cs: Pick<LaneChangeSet, "symbolChanges" | "files">): number {
  return cs.symbolChanges.length + cs.files.length;
}

/** Rules where the first lane changes an API the second lane uses: the changer merges first. */
const API_RULES = new Set<RuleId>(["R2", "R3", "R6"]);

/**
 * Suggests a merge order. Hard edges: API changes before their new users (R2/R3/R6), the older lane's
 * migration before the newer one's (R7). Other clashes add a soft "smaller change first" edge when it doesn't
 * create a cycle. Ties break by size, then age, then id. Cycles among hard edges are reported.
 */
export function planMerge(items: readonly PlanItem[], clashes: readonly Clash[]): MergePlan {
  const byId = new Map(items.map((i) => [i.id, i]));
  const rank = (a: PlanItem, b: PlanItem) =>
    a.size - b.size ||
    (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1);
  const out = new Map<string, Set<string>>(items.map((i) => [i.id, new Set()]));
  const edges: MergePlan["edges"] = [];
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const n = stack.pop()!;
      if (n === to) return true;
      if (seen.has(n)) continue;
      seen.add(n);
      stack.push(...out.get(n)!);
    }
    return false;
  };
  const addEdge = (before: string, after: string, clash: Clash) => {
    if (out.get(before)!.has(after)) return;
    out.get(before)!.add(after);
    edges.push({
      before,
      after,
      reason: `${clash.rule} ${RULE_NAMES[clash.rule]}: ${clash.summary}`,
      clashId: clash.id,
    });
  };

  const active = clashes.filter(
    (c) => (c.state === "open" || c.state === "acknowledged") && byId.has(c.lanes[0]) && byId.has(c.lanes[1]),
  );
  const soft: Clash[] = [];
  for (const c of active) {
    const [a, b] = c.lanes;
    if (API_RULES.has(c.rule)) addEdge(a, b, c);
    else if (c.rule === "R7") {
      const [first, second] = byId.get(a)!.createdAt <= byId.get(b)!.createdAt ? [a, b] : [b, a];
      addEdge(first, second, c);
    } else soft.push(c);
  }
  for (const c of soft) {
    const [first, second] =
      rank(byId.get(c.lanes[0])!, byId.get(c.lanes[1])!) <= 0 ? c.lanes : [c.lanes[1], c.lanes[0]];
    if (!out.get(second)!.has(first) && !reaches(second, first)) addEdge(first, second, c);
  }

  // Collapse cycles into components so the order stays topological around them, then run Kahn's algorithm
  // over components, always taking the best-ranked ready one. Members of a cycle follow rank order.
  const components = stronglyConnected(
    items.map((i) => i.id),
    out,
  ).map((ids) => ids.map((id) => byId.get(id)!).sort(rank));
  const componentOf = new Map<string, number>();
  components.forEach((members, c) => {
    for (const m of members) componentOf.set(m.id, c);
  });
  const successors = components.map(() => new Set<number>());
  const indegree = components.map(() => 0);
  for (const [from, targets] of out) {
    for (const to of targets) {
      const a = componentOf.get(from)!;
      const b = componentOf.get(to)!;
      if (a !== b && !successors[a]!.has(b)) {
        successors[a]!.add(b);
        indegree[b]!++;
      }
    }
  }
  const ready = components.map((_, c) => c).filter((c) => indegree[c] === 0);
  const order: string[] = [];
  while (ready.length) {
    ready.sort((x, y) => rank(components[x]![0]!, components[y]![0]!));
    const next = ready.shift()!;
    order.push(...components[next]!.map((m) => m.id));
    for (const c of successors[next]!) if (--indegree[c]! === 0) ready.push(c);
  }
  const cycles = components.filter((m) => m.length > 1).map((m) => m.map((x) => x.id).sort());
  const notes = cycles.map(
    (cycle) =>
      `Lanes ${cycle.join(", ")} depend on each other (cycle): resolve one clash by hand before merging.`,
  );
  return { order, edges, cycles, notes };
}

/** Tarjan's algorithm: every strongly connected component of the graph (single lanes included). */
function stronglyConnected(nodes: string[], out: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const result: string[][] = [];
  let next = 0;
  const visit = (v: string) => {
    index.set(v, next);
    low.set(v, next++);
    stack.push(v);
    onStack.add(v);
    for (const w of out.get(v)!) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
    }
    if (low.get(v) === index.get(v)) {
      const component: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      result.push(component);
    }
  };
  for (const n of nodes) if (!index.has(n)) visit(n);
  return result;
}
