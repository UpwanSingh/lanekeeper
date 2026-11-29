// Layout for the live repo view (DESIGN.md §7): one row per lane, one column per code area the lanes touch.
// Claims sit in their area's column, and a clash is a connector between its two lanes' rows at the area where
// they meet. Areas are files when there are few, else directories, coarsened until they fit.
import type { Claim, Clash, RoomState, SyncedLane } from "@lanekeeper/protocol";
import { parseSymbolId } from "@lanekeeper/protocol/ids";

export interface LaneRow {
  lane: SyncedLane;
  /** Column indexes the lane's change set touches. */
  touched: number[];
  claims: { col: number; claim: Claim }[];
}

export interface Connector {
  clash: Clash;
  col: number;
  /** Row indexes; from < to. */
  from: number;
  to: number;
}

export interface LaneMap {
  columns: string[];
  rows: LaneRow[];
  connectors: Connector[];
}

/** `depth` 0 is the file itself; otherwise the first `depth` directories (with a trailing slash). */
export function areaOf(path: string, depth: number): string {
  const parts = path.split("/");
  if (depth === 0 || parts.length <= depth) return path;
  return `${parts.slice(0, depth).join("/")}/`;
}

const STATUS_ORDER = { active: 0, idle: 1, stale: 2, merged: 3 } as const;

/** The path a claim is about: a glob's literal prefix, or a symbol's file. */
function claimPath(c: Claim): string | null {
  if (c.target.type === "symbol") return parseSymbolId(c.target.symbolId)?.file ?? null;
  const literal = c.target.glob.split(/[*?[{]/)[0] ?? "";
  return literal.replace(/\/$/, "") || null;
}

export function layoutLaneMap(state: RoomState, maxColumns = 16): LaneMap {
  const lanes = [...state.lanes].sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.label.localeCompare(b.label),
  );
  const rowOf = new Map(lanes.map((l, i) => [l.id, i]));
  const filesOf = new Map(state.changeSets.map((cs) => [cs.laneId, cs.files.map((f) => f.path)]));
  const claims = state.claims.filter((c) => rowOf.has(c.laneId));
  const paths = new Set<string>();
  for (const l of lanes) for (const p of filesOf.get(l.id) ?? []) paths.add(p);
  for (const c of claims) {
    const p = claimPath(c);
    if (p) paths.add(p);
  }

  // The finest grouping that fits: files, then the deepest directory level with few enough areas.
  const maxDepth = Math.max(1, ...[...paths].map((p) => p.split("/").length - 1));
  let depth = 0;
  let areas = new Set(paths);
  for (let d = maxDepth; areas.size > maxColumns && d >= 1; d--) {
    depth = d;
    areas = new Set([...paths].map((p) => areaOf(p, d)));
  }
  const columns = [...areas].sort();
  const colOf = (path: string) => {
    const area = areaOf(path, depth);
    const i = columns.indexOf(area);
    if (i >= 0) return i;
    // A path outside every area (a clash on a file no change set lists): the closest area by prefix.
    const j = columns.findIndex((c) => path.startsWith(c) || c.startsWith(path));
    return j;
  };

  const rows: LaneRow[] = lanes.map((lane) => ({
    lane,
    touched: [...new Set((filesOf.get(lane.id) ?? []).map(colOf))]
      .filter((c) => c >= 0)
      .sort((a, b) => a - b),
    claims: [],
  }));
  for (const claim of claims) {
    const p = claimPath(claim);
    const col = p ? colOf(p) : -1;
    if (col >= 0) rows[rowOf.get(claim.laneId)!]!.claims.push({ col, claim });
  }

  const connectors: Connector[] = [];
  for (const clash of state.clashes) {
    const [a, b] = clash.lanes.map((id) => rowOf.get(id));
    if (a === undefined || b === undefined) continue;
    const shared = clash.files.map(colOf).filter((c) => c >= 0);
    const touchedBoth = shared.find((c) => rows[a]!.touched.includes(c) && rows[b]!.touched.includes(c));
    connectors.push({
      clash,
      col: touchedBoth ?? shared[0] ?? 0,
      from: Math.min(a, b),
      to: Math.max(a, b),
    });
  }
  return { columns, rows, connectors };
}
