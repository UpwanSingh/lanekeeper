// The live repo view (DESIGN.md §7): lanes as tracks on asphalt, the code areas they touch, hatched claims, and
// clashes as connectors between tracks. Selecting a clash (connector, table row) opens its detail panel.
import type { Clash, RoomState } from "@lanekeeper/protocol";
import { parseSymbolId } from "@lanekeeper/protocol/ids";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, ReposList } from "../api.ts";
import { useResource } from "../data.ts";
import type { LiveRoom } from "../room.ts";
import { Ago, RuleBadge, SignalShape, severityShape } from "../ui/marks.tsx";
import { Empty, ErrorState, PlanNotice, Skeleton } from "../ui/states.tsx";
import { type LaneMap, layoutLaneMap } from "../viz/lanemap.ts";

export function RoomStatusLine({ room, children }: { room: LiveRoom; children?: React.ReactNode }) {
  const [dot, text] =
    room.status === "live"
      ? ["dot-live", "Live"]
      : room.status === "connecting"
        ? ["dot-wait", "Connecting to the room…"]
        : room.status === "reconnecting"
          ? ["dot-wait", "Reconnecting… what you see may be out of date."]
          : ["dot-off", "Not connected"];
  return (
    <p
      className="small"
      role="status"
      style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 16 }}
    >
      <span className={`dot ${dot}`} aria-hidden="true" />
      <span>{text}</span>
      {children}
    </p>
  );
}

/** The room view's common states: refused, loading, or nothing syncing yet. */
export function RoomGate({
  room,
  orgSlug,
  children,
}: {
  room: LiveRoom;
  orgSlug: string;
  children: (state: RoomState) => React.ReactNode;
}) {
  if (room.status === "denied")
    return room.problem?.code === "plan_required" ? (
      <PlanNotice plan={room.problem.plan ?? "team"} message={room.problem.message} orgSlug={orgSlug} />
    ) : (
      <ErrorState error={room.problem ?? new Error("The room refused the connection.")} />
    );
  if (!room.state)
    return (
      <div role="status" aria-label="Loading the room" style={{ display: "grid", gap: 2 }}>
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} height={64} />
        ))}
      </div>
    );
  if (room.state.lanes.length === 0)
    return (
      <Empty command={`lk sync on --org ${orgSlug}`}>
        No lanes are syncing to this repository right now. Lanes show up here as soon as a signed-in machine
        with sync on starts working in it. To turn sync on in a clone:
      </Empty>
    );
  return <>{children(room.state)}</>;
}

/**
 * The name of one side of a clash: a lane's label, or for R11 (ADR 0037) the other repository of the organization
 * whose code the change breaks (`repo:<id>`), named from the org's repositories.
 */
export function partyName(id: string, lanes: RoomState["lanes"], repos: ReadonlyMap<string, string>): string {
  if (id.startsWith("repo:")) return repos.get(id.slice("repo:".length)) ?? "another repository";
  return lanes.find((l) => l.id === id)?.label ?? "a lane that left";
}

export function LiveTab({ room, orgSlug }: { room: LiveRoom; orgSlug: string }) {
  const [selected, setSelected] = useState<string | null>(null);
  // R11's other side is a repository, not a lane: name it from the org's repositories.
  const repoList = useResource(() => api(ReposList, `/orgs/${orgSlug}/repos`), [orgSlug]);
  const repos = useMemo(
    () => new Map(repoList.state === "ready" ? repoList.data.repos.map((r) => [r.id, r.display_name]) : []),
    [repoList],
  );
  const map = useMemo(() => (room.state ? layoutLaneMap(room.state) : null), [room.state]);
  const clash = room.state?.clashes.find((c) => c.id === selected) ?? null;

  // ?clash=<id> (links from Slack) selects that clash once it's in the room.
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("clash");
    if (id) setSelected(id);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector("dialog[open]")) setSelected(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const open = room.state?.clashes.filter((c) => c.state === "open") ?? [];
  return (
    <>
      <RoomStatusLine room={room}>
        {room.state ? (
          <span className="muted">
            {room.state.lanes.length} {room.state.lanes.length === 1 ? "lane" : "lanes"}, {open.length} open{" "}
            {open.length === 1 ? "clash" : "clashes"}
          </span>
        ) : null}
      </RoomStatusLine>
      <RoomGate room={room} orgSlug={orgSlug}>
        {(state) => (
          <div className={`live${clash ? " has-panel" : ""}`}>
            <div style={{ minWidth: 0 }}>
              {map ? <LaneMapView map={map} selected={selected} onSelect={setSelected} /> : null}
              <MapLegend />
              <ClashTable state={state} repos={repos} selected={selected} onSelect={setSelected} />
            </div>
            {clash ? (
              <ClashPanel
                clash={clash}
                state={state}
                repos={repos}
                room={room}
                onClose={() => setSelected(null)}
              />
            ) : null}
          </div>
        )}
      </RoomGate>
    </>
  );
}

const LABEL_W = 220;
const HEAD_H = 36;
const ROW_H = 72;
const MIN_COL_W = 88;

/** The last path segment that fits a column (directories keep their slash); the full path is in a <title>. */
function shortArea(area: string): string {
  const parts = area.replace(/\/$/, "").split("/");
  const tail = parts.at(-1) ?? area;
  const s = area.endsWith("/") ? `${tail}/` : tail;
  return s.length > 13 ? `${s.slice(0, 12)}…` : s;
}

/** The element's content width, kept current as the layout changes. */
function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(880);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.floor(entry?.contentRect.width ?? 880)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

function LaneMapView({
  map,
  selected,
  onSelect,
}: {
  map: LaneMap;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const available = useWidth(box);
  const cols = Math.max(1, map.columns.length);
  // Fill the space there is; narrow screens and many areas scroll sideways instead of squeezing.
  const colW = Math.max(MIN_COL_W, Math.floor((available - LABEL_W - 16) / cols));
  const width = LABEL_W + cols * colW + 16;
  const height = HEAD_H + map.rows.length * ROW_H + 8;
  const colX = (c: number) => LABEL_W + c * colW;
  const rowY = (r: number) => HEAD_H + r * ROW_H;

  // Connectors that appear after the first render draw in (DESIGN.md §8).
  const seen = useRef<Set<string> | null>(null);
  const first = seen.current === null;
  const fresh = new Set(
    first ? [] : map.connectors.map((c) => c.clash.id).filter((id) => !seen.current!.has(id)),
  );
  useEffect(() => {
    seen.current = new Set(map.connectors.map((c) => c.clash.id));
  });

  // Several connectors in one column sit side by side.
  const slot = new Map<string, number>();
  const perCol = new Map<number, number>();
  for (const c of map.connectors) {
    const n = perCol.get(c.col) ?? 0;
    slot.set(c.clash.id, n);
    perCol.set(c.col, n + 1);
  }

  return (
    <div className="map-scroll" ref={box}>
      {/* biome-ignore lint/a11y/useSemanticElements: an SVG can't be a <fieldset>; the group names the map for its focusable connectors. */}
      <svg
        className="map"
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="group"
        aria-label={`Lane map: ${map.rows.length} lanes across ${map.columns.length} code areas. Clashes are listed in the table below.`}
      >
        <defs>
          <pattern
            id="hatch"
            width="8"
            height="8"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <rect width="8" height="8" fill="rgb(242 183 5 / 0.08)" />
            <line x1="0" y1="0" x2="0" y2="8" stroke="rgb(242 183 5 / 0.45)" strokeWidth="3" />
          </pattern>
        </defs>
        {map.columns.map((col, c) => (
          <text key={col} className="col-label" x={colX(c) + colW / 2} y={22} textAnchor="middle">
            <title>{col}</title>
            {shortArea(col)}
          </text>
        ))}
        <line className="edge" x1={0} x2={width} y1={HEAD_H} y2={HEAD_H} />
        {map.rows.map((row, r) => {
          const y = rowY(r);
          const dim = row.lane.status !== "active";
          return (
            <g key={row.lane.id} className={dim ? "row-dim" : undefined}>
              <text className="lane-label" x={16} y={y + 26}>
                {row.lane.label.length > 22 ? `${row.lane.label.slice(0, 21)}…` : row.lane.label}
              </text>
              <text className="lane-meta" x={16} y={y + 44}>
                {[row.lane.owner.login, row.lane.status === "active" ? null : row.lane.status]
                  .filter(Boolean)
                  .join(" · ")}
              </text>
              {row.lane.agents.slice(0, 3).map((a, i) => (
                <g key={a.sessionId} className="plate" transform={`translate(${16 + i * 66}, ${y + 52})`}>
                  <title>{a.intent ? `${a.kind}: ${a.intent}` : a.kind}</title>
                  <rect width={60} height={14} rx={2} />
                  <text x={4} y={11}>
                    {a.kind.replace(/-code$/, "").slice(0, 8)}
                  </text>
                </g>
              ))}
              {row.touched.map((c) => (
                <rect
                  key={c}
                  className="touched"
                  x={colX(c) + 6}
                  y={y + 14}
                  width={colW - 12}
                  height={ROW_H - 28}
                  rx={2}
                />
              ))}
              {row.claims.map(({ col, claim }) => (
                <g key={claim.id}>
                  <title>
                    {claim.mode === "exclusive" ? "Exclusive claim" : "Claim"}: {claim.intent}
                  </title>
                  <rect
                    className="claim"
                    x={colX(col) + 6}
                    y={y + 14}
                    width={colW - 12}
                    height={ROW_H - 28}
                    rx={2}
                  />
                  <text className="claim-label" x={colX(col) + 10} y={y + ROW_H - 18}>
                    {claim.intent.length > 12 ? `${claim.intent.slice(0, 11)}…` : claim.intent}
                  </text>
                </g>
              ))}
              {r < map.rows.length - 1 ? (
                <line className="marking" x1={LABEL_W - 8} x2={width} y1={y + ROW_H} y2={y + ROW_H} />
              ) : null}
            </g>
          );
        })}
        <line className="edge" x1={0} x2={width} y1={rowY(map.rows.length)} y2={rowY(map.rows.length)} />
        {map.connectors.map((c) => {
          const n = perCol.get(c.col) ?? 1;
          const x = colX(c.col) + colW / 2 + (slot.get(c.clash.id)! - (n - 1) / 2) * 14;
          const y1 = rowY(c.from) + ROW_H / 2;
          const y2 = rowY(c.to) + ROW_H / 2;
          const sev = `sev-${c.clash.severity}`;
          const on = selected === c.clash.id;
          return (
            // biome-ignore lint/a11y/useSemanticElements: an SVG group can't be a <button>; it gets the role and keys.
            <g
              key={c.clash.id}
              className={`connector${c.clash.state === "acknowledged" ? " acked" : ""}${fresh.has(c.clash.id) ? " fresh" : ""}`}
              role="button"
              tabIndex={0}
              aria-pressed={on}
              aria-label={`${c.clash.severity} clash ${c.clash.rule}: ${c.clash.summary}`}
              onClick={() => onSelect(c.clash.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelect(c.clash.id);
                }
              }}
            >
              <line className="hit" x1={x} x2={x} y1={y1} y2={y2} />
              <line className={sev} x1={x} x2={x} y1={y1} y2={y2} />
              <circle className={sev} cx={x} cy={y1} r={5} />
              <circle className={sev} cx={x} cy={y2} r={5} />
              <rect
                className="ring"
                x={x - 9}
                y={y1 - 9}
                width={18}
                height={y2 - y1 + 18}
                rx={2}
                fill="none"
              />
              <text x={x + 9} y={(y1 + y2) / 2 + 4}>
                {c.clash.rule}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function MapLegend() {
  return (
    <p className="legend">
      <span>
        <svg width="22" height="12" aria-hidden="true">
          <rect width="22" height="12" rx="2" fill="var(--road)" />
          <rect x="3" y="2" width="16" height="8" rx="1" fill="rgb(236 234 228 / 0.3)" />
        </svg>
        Changed area
      </span>
      <span>
        <svg width="22" height="12" aria-hidden="true">
          <rect width="22" height="12" rx="2" fill="var(--road)" />
          <rect x="3" y="2" width="16" height="8" fill="url(#hatch)" stroke="var(--marking)" />
        </svg>
        Claimed
      </span>
      <span>
        <SignalShape kind="stop" size={12} />
        High clash
      </span>
      <span>
        <SignalShape kind="caution" size={12} />
        Warning
      </span>
      <span>
        <SignalShape kind="info" size={12} />
        Info
      </span>
      <span>Dashed connector: acknowledged</span>
    </p>
  );
}

const STATE_TEXT: Record<Clash["state"], string> = {
  open: "Open",
  acknowledged: "Acknowledged",
  resolved: "Resolved",
  suppressed: "Suppressed",
};

const SEV_RANK = { high: 0, warn: 1, info: 2 } as const;

function ClashTable({
  state,
  repos,
  selected,
  onSelect,
}: {
  state: RoomState;
  repos: ReadonlyMap<string, string>;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const label = (id: string) => partyName(id, state.lanes, repos);
  const clashes = [...state.clashes].sort(
    (a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || b.lastSeenAt.localeCompare(a.lastSeenAt),
  );
  return (
    <section className="section" aria-labelledby="clashes-h">
      <h2 id="clashes-h">Clashes</h2>
      {clashes.length === 0 ? (
        <p className="muted">No clashes between these lanes right now.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Rule</th>
                <th scope="col">What</th>
                <th scope="col">Lanes</th>
                <th scope="col">State</th>
                <th scope="col">Since</th>
              </tr>
            </thead>
            <tbody>
              {clashes.map((c) => (
                <tr
                  key={c.id}
                  className="clickable"
                  aria-selected={selected === c.id}
                  onClick={() => onSelect(c.id)}
                >
                  <td>
                    <RuleBadge rule={c.rule} severity={c.severity} />
                  </td>
                  <td>
                    <button type="button" className="btn-link" onClick={() => onSelect(c.id)}>
                      {c.summary}
                    </button>
                  </td>
                  <td>
                    {label(c.lanes[0])} and {label(c.lanes[1])}
                  </td>
                  <td className="state">{STATE_TEXT[c.state]}</td>
                  <td className="small">
                    <Ago at={c.firstSeenAt} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function symbolText(id: string): string {
  const s = parseSymbolId(id);
  return s ? `${s.qualifiedName} in ${s.file}` : id;
}

function ClashPanel({
  clash,
  state,
  repos,
  room,
  onClose,
}: {
  clash: Clash;
  state: RoomState;
  repos: ReadonlyMap<string, string>;
  room: LiveRoom;
  onClose: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: move focus when a different clash opens.
  useEffect(() => {
    heading.current?.focus();
    setError(null);
  }, [clash.id]);
  const side = (laneId: string) => {
    const lane = state.lanes.find((l) => l.id === laneId);
    const where = (clash.locations ?? []).filter((l) => l.laneId === laneId);
    const name = partyName(laneId, state.lanes, repos);
    return (
      <div>
        <strong>{name.charAt(0).toUpperCase() + name.slice(1)}</strong>
        <span className="muted small">
          {laneId.startsWith("repo:") ? "another repository in your organization" : (lane?.owner.login ?? "")}
        </span>
        {where.length ? (
          <ul>
            {where.map((l) => (
              <li key={`${l.file}:${l.line ?? ""}`}>
                <code>
                  {l.file}
                  {l.line ? `:${l.line}` : ""}
                </code>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  };
  return (
    <aside className="panel" aria-labelledby="clash-h">
      <header>
        <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
          <SignalShape kind={severityShape(clash.severity)} />
          <RuleBadge rule={clash.rule} severity={clash.severity} />
        </span>
        <button
          type="button"
          className="btn btn-small"
          onClick={onClose}
          aria-label="Close the clash details"
        >
          Close
        </button>
      </header>
      <h2 id="clash-h" ref={heading} tabIndex={-1}>
        {clash.summary}
      </h2>
      <div className="sides">
        {side(clash.lanes[0])}
        {side(clash.lanes[1])}
      </div>
      <dl>
        <div>
          <dt>Do this</dt>
          <dd>{clash.suggestion}</dd>
        </div>
        {clash.detail ? (
          <div>
            <dt>Why</dt>
            <dd>{clash.detail}</dd>
          </div>
        ) : null}
        {clash.symbols.length ? (
          <div>
            <dt>Symbols</dt>
            <dd>
              <ul>
                {clash.symbols.map((s) => (
                  <li key={s}>
                    <code>{symbolText(s)}</code>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        ) : null}
        {clash.files.length ? (
          <div>
            <dt>Files</dt>
            <dd>
              <ul>
                {clash.files.map((f) => (
                  <li key={f}>
                    <code>{f}</code>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        ) : null}
        <div>
          <dt>State</dt>
          <dd>
            {STATE_TEXT[clash.state]}, first seen <Ago at={clash.firstSeenAt} />. Confidence{" "}
            {Math.round(clash.confidence * 100)}%.
          </dd>
        </div>
      </dl>
      {clash.state === "open" ? (
        <div style={{ display: "grid", gap: 8 }}>
          <p className="small muted">
            Acknowledging tells both lanes' agents you know about it. It opens again if either side changes.
          </p>
          <p>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || room.status !== "live"}
              onClick={async () => {
                setBusy(true);
                setError(await room.ack(clash.id));
                setBusy(false);
              }}
            >
              Acknowledge
            </button>
          </p>
          {error ? (
            <p className="form-error" role="alert">
              {/forbidden|other machines/.test(error)
                ? "Only the owners of these two lanes can acknowledge this clash."
                : error}
            </p>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}
