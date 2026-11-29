// A layered layout for the merge plan's dependency graph: a node's layer is the longest chain of "merge before"
// edges leading to it. Within a layer, nodes keep the plan's order. Edges that would close a cycle are ignored.

export interface DagLayout {
  layers: string[][];
  layerOf: Map<string, number>;
}

export function layoutDag(
  order: readonly string[],
  edges: readonly { before: string; after: string }[],
): DagLayout {
  const position = new Map(order.map((id, i) => [id, i]));
  const layerOf = new Map<string, number>(order.map((id) => [id, 0]));
  // Process in plan order; only edges that point forward in it count (the plan is a topological order when there's
  // no cycle, so this drops exactly the back edges).
  const forward = edges.filter(
    (e) => (position.get(e.before) ?? Number.POSITIVE_INFINITY) < (position.get(e.after) ?? -1),
  );
  for (const id of order)
    for (const e of forward)
      if (e.before === id) layerOf.set(e.after, Math.max(layerOf.get(e.after)!, layerOf.get(id)! + 1));
  const layers: string[][] = [];
  for (const id of order) {
    const l = layerOf.get(id)!;
    layers[l] = [...(layers[l] ?? []), id];
  }
  return { layers: layers.filter(Boolean), layerOf };
}
