// Merge plan: the same planner the CLI and the Action use (@lanekeeper/rules planMerge), run on the room's lanes.
import { planItemSize, planMerge } from "@lanekeeper/rules";
import { useMemo } from "react";
import type { LiveRoom } from "../room.ts";
import { layoutDag } from "../viz/dag.ts";
import { RoomGate, RoomStatusLine } from "./live.tsx";

export function PlanTab({ room, orgSlug }: { room: LiveRoom; orgSlug: string }) {
  return (
    <>
      <RoomStatusLine room={room} />
      <RoomGate room={room} orgSlug={orgSlug}>
        {(state) => <Plan state={state} />}
      </RoomGate>
    </>
  );
}

function Plan({ state }: { state: NonNullable<LiveRoom["state"]> }) {
  const lanes = state.lanes.filter((l) => l.status !== "merged");
  const plan = useMemo(() => {
    const changeSets = new Map(state.changeSets.map((cs) => [cs.laneId, cs]));
    const items = lanes.map((l) => {
      const cs = changeSets.get(l.id);
      return { id: l.id, size: cs ? planItemSize(cs) : 0, createdAt: l.lastActivityAt };
    });
    const ids = new Set(items.map((i) => i.id));
    const clashes = state.clashes.filter(
      (c) => (c.state === "open" || c.state === "acknowledged") && c.lanes.every((id) => ids.has(id)),
    );
    return planMerge(items, clashes);
  }, [state, lanes]);
  const label = (id: string) => state.lanes.find((l) => l.id === id)?.label ?? id;
  const dag = layoutDag(plan.order, plan.edges);

  return (
    <>
      <p style={{ maxWidth: "var(--measure)", marginBottom: 24 }}>
        Merge in this order to avoid breaking main. API changes go before the lanes that start using them, and
        older migrations before newer ones; otherwise smaller changes go first.
      </p>
      {plan.cycles.length ? (
        <div className="error" role="alert" style={{ marginBottom: 24 }}>
          <p>
            These lanes depend on each other, so no order is safe:{" "}
            {plan.cycles.map((c) => c.map(label).join(", ")).join("; ")}. Merge them together or split a
            change.
          </p>
        </div>
      ) : null}
      <ol className="plan-list">
        {plan.order.map((id) => {
          const before = plan.edges.filter((e) => e.after === id);
          return (
            <li key={id}>
              <div>
                <strong>{label(id)}</strong>
                {before.length ? (
                  <ul className="why" style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                    {before.map((e) => (
                      <li key={`${e.before}-${e.reason}`}>
                        After {label(e.before)}: {e.reason}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="why">Nothing needs to merge before it.</p>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {plan.notes.length ? (
        <ul className="small muted" style={{ marginTop: 16 }}>
          {plan.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : null}
      {plan.edges.length ? (
        <section className="section" aria-labelledby="dag-h">
          <h2 id="dag-h">Dependencies</h2>
          <Dag layers={dag.layers} layerOf={dag.layerOf} edges={plan.edges} label={label} />
        </section>
      ) : null}
    </>
  );
}

const NODE_W = 168;
const NODE_H = 36;
const GAP_X = 72;
const GAP_Y = 20;

function Dag({
  layers,
  layerOf,
  edges,
  label,
}: {
  layers: string[][];
  layerOf: Map<string, number>;
  edges: { before: string; after: string; reason: string }[];
  label: (id: string) => string;
}) {
  const pos = new Map<string, { x: number; y: number }>();
  for (const [l, ids] of layers.entries())
    for (const [i, id] of ids.entries()) pos.set(id, { x: l * (NODE_W + GAP_X), y: i * (NODE_H + GAP_Y) });
  const width = layers.length * (NODE_W + GAP_X) - GAP_X + 2;
  const height = Math.max(...layers.map((l) => l.length)) * (NODE_H + GAP_Y) - GAP_Y + 2;
  const forward = edges.filter((e) => (layerOf.get(e.before) ?? 0) < (layerOf.get(e.after) ?? 0));
  return (
    <div style={{ overflowX: "auto" }}>
      <svg
        className="dag"
        width={width}
        height={height}
        role="img"
        aria-label={`Merge dependencies: ${forward.map((e) => `${label(e.before)} before ${label(e.after)}`).join("; ")}`}
      >
        <defs>
          <marker
            id="arrow"
            viewBox="0 0 8 8"
            refX="8"
            refY="4"
            markerWidth="8"
            markerHeight="8"
            orient="auto"
          >
            <path d="M0,0 L8,4 L0,8 z" />
          </marker>
        </defs>
        {forward.map((e) => {
          const a = pos.get(e.before)!;
          const b = pos.get(e.after)!;
          const x1 = a.x + NODE_W + 1;
          const y1 = a.y + NODE_H / 2 + 1;
          const x2 = b.x;
          const y2 = b.y + NODE_H / 2 + 1;
          const mid = (x1 + x2) / 2;
          return (
            <path
              key={`${e.before}-${e.after}-${e.reason}`}
              className={/API|migration/i.test(e.reason) ? "hard" : undefined}
              d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2 - 2},${y2}`}
              markerEnd="url(#arrow)"
            />
          );
        })}
        {[...pos.entries()].map(([id, p]) => (
          <g key={id} transform={`translate(${p.x + 1}, ${p.y + 1})`}>
            <rect width={NODE_W} height={NODE_H} rx={2} />
            <text x={10} y={23}>
              {label(id).length > 20 ? `${label(id).slice(0, 19)}…` : label(id)}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}
