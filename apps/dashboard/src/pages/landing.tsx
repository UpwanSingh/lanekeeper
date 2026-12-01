// Landing (M16, PLAN-V3.md F2): the pull requests waiting to land on the base branch, in the merge planner's order,
// where each one is, and what landed or left recently. The GitHub Action runs the queue; this page reads it, and owners
// and admins approve, add or take out pull requests through the session routes (the API checks roles and the plan).
import {
  type LandingEntry,
  type LandingQueue,
  LandingQueueSchema,
  type LandingState,
} from "@lanekeeper/protocol";
import { useState } from "react";
import { ApiError, api, errorText, type Org } from "../api.ts";
import { A } from "../app.tsx";
import { useResource } from "../data.ts";
import { Action } from "../ui/action.tsx";
import { Ago, SignalShape, TierLine } from "../ui/marks.tsx";
import { Empty, Load, SkeletonRows } from "../ui/states.tsx";

type Mark = "stop" | "caution" | "go" | "ring" | "ring-dot";
// In-progress states aren't signals: a neutral ring (queued) or a ring with a dot (testing), in the text color.
const STATE: Record<LandingState, { text: string; shape: Mark }> = {
  testing: { text: "Testing together", shape: "ring-dot" },
  merging: { text: "Merging", shape: "go" },
  queued: { text: "Queued", shape: "ring" },
  waiting_approval: { text: "Waits for approval", shape: "caution" },
  landed: { text: "Landed", shape: "go" },
  removed: { text: "Removed", shape: "stop" },
};

const REMOVED: Record<NonNullable<LandingEntry["removedBecause"]>, string> = {
  failed_together: "Failed when built together with the pull requests ahead of it",
  conflicts: "Doesn't merge onto the base and the pull requests ahead of it",
  dequeued: "Taken out of the queue",
  closed: "Closed or merged outside the queue",
  rejected: "Its approval was refused",
};

const VIA: Record<LandingEntry["via"], string> = {
  label: "joined by label",
  auto: "joined automatically",
  dashboard: "joined from the dashboard",
};

const LIVE = new Set<LandingState>(["testing", "merging", "queued", "waiting_approval"]);
// A pull request can be taken out until its merge starts.
const REMOVABLE = new Set<LandingState>(["testing", "queued", "waiting_approval"]);

export type Move = "approve" | "land" | "remove";
/** A dashboard move: the API answers with the saved queue, which replaces the one on screen. */
export type MoveFn = (pr: number, move: Move) => Promise<unknown>;

export const movePath = (repoId: string, pr: number, move: Move, base: string) =>
  `/repos/${repoId}/queue/${pr}/${move}?base=${encodeURIComponent(base)}`;

function Ring({ dot }: { dot: boolean }) {
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" aria-hidden="true">
      <circle cx={8} cy={8} r={6.5} fill="none" stroke="currentColor" strokeWidth={1.5} />
      {dot ? <circle cx={8} cy={8} r={3} fill="currentColor" /> : null}
    </svg>
  );
}

function State({ state }: { state: LandingState }) {
  const s = STATE[state];
  return (
    <span className="verdict">
      {s.shape === "ring" || s.shape === "ring-dot" ? (
        <Ring dot={s.shape === "ring-dot"} />
      ) : (
        <SignalShape kind={s.shape} />
      )}
      {s.text}
    </span>
  );
}

const runs = (n: number) => (n ? `${n} combined run${n === 1 ? "" : "s"}` : "");

/** Lanekeeper's own sentence for a failed combined run (the schema carries no build output, ADR 0032). */
function failureText(f: NonNullable<LandingEntry["failure"]>): string {
  const what = f.step === "merge" ? "didn't merge" : `${f.step} failed`;
  const peers = f.with.length ? ` together with ${f.with.map((n) => `#${n}`).join(", ")}` : "";
  return `${what}${peers}${f.exitCode !== undefined ? ` (exit ${f.exitCode})` : ""}`;
}

type Moves = { move?: MoveFn | undefined; canApprove?: boolean | undefined };

function RowMoves({ e, move, canApprove }: { e: LandingEntry } & Moves) {
  if (!move) return null;
  return (
    <td style={{ textAlign: "right" }}>
      <span style={{ display: "inline-flex", gap: 8, alignItems: "baseline" }}>
        {canApprove && e.state === "waiting_approval" ? (
          <Action label="Approve" className="btn btn-small btn-primary" run={() => move(e.pr, "approve")} />
        ) : null}
        {REMOVABLE.has(e.state) ? (
          <Action
            label="Take out"
            className="btn btn-small btn-danger"
            confirm={`Take #${e.pr} out of the landing queue?`}
            run={() => move(e.pr, "remove")}
          />
        ) : null}
      </span>
    </td>
  );
}

function Row({ e, position, move, canApprove }: { e: LandingEntry; position?: number } & Moves) {
  return (
    <tr data-pr={e.pr}>
      <td className="mono">{position ?? ""}</td>
      <td className="mono">#{e.pr}</td>
      <td>
        <State state={e.state} />
      </td>
      <td>{e.tier ? <TierLine tier={e.tier} /> : <span className="muted">—</span>}</td>
      <td className="small">
        {e.state === "removed" && e.removedBecause ? REMOVED[e.removedBecause] : VIA[e.via]}
        {e.failure ? <span className="muted"> ({failureText(e.failure)})</span> : null}
        {e.after?.length && LIVE.has(e.state) ? (
          <span className="muted">{` · waits for ${e.after.map((n) => `#${n}`).join(", ")}`}</span>
        ) : null}
        {e.approvedBy ? <span className="muted">{` · approved by @${e.approvedBy}`}</span> : null}
        {e.runUrl ? (
          <>
            {" · "}
            <a href={e.runUrl} target="_blank" rel="noopener noreferrer">
              workflow run
            </a>
          </>
        ) : null}
        {e.attempts ? <span className="muted">{` · ${runs(e.attempts)}`}</span> : null}
      </td>
      <td className="small">
        <Ago at={e.updatedAt} />
      </td>
      <RowMoves e={e} move={move} canApprove={canApprove} />
    </tr>
  );
}

function Table({
  entries,
  numbered,
  label,
  move,
  canApprove,
}: { entries: LandingEntry[]; numbered: boolean; label: string } & Moves) {
  return (
    <div className="table-wrap">
      <table aria-label={label}>
        <thead>
          <tr>
            <th scope="col">{numbered ? "Order" : ""}</th>
            <th scope="col">Pull request</th>
            <th scope="col">State</th>
            <th scope="col">Review</th>
            <th scope="col">Details</th>
            <th scope="col">Updated</th>
            {move ? (
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {entries.map((e, i) => (
            <Row
              key={`${e.pr}-${e.enqueuedAt}`}
              e={e}
              move={move}
              canApprove={canApprove}
              {...(numbered ? { position: i + 1 } : {})}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Adds a pull request by number; the API checks that the Action has reported on it. */
function LandForm({ move }: { move: MoveFn }) {
  const [pr, setPr] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      onSubmit={async (ev) => {
        ev.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await move(Number(pr), "land");
          setPr("");
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="form-row">
        <label>
          Land a pull request
          <input
            required
            inputMode="numeric"
            pattern="[1-9][0-9]{0,8}"
            placeholder="Number, e.g. 42"
            value={pr}
            onChange={(ev) => setPr(ev.target.value.trim().replace(/^#/, ""))}
          />
        </label>
        <button type="submit" className="btn" disabled={busy}>
          Add to the queue
        </button>
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

/** The queue itself; a pure function of its state, so it renders the same in tests and in the app. */
export function LandingList({ queue, move, canApprove }: { queue: LandingQueue } & Moves) {
  const live = queue.entries.filter((e) => LIVE.has(e.state));
  const done = queue.entries.filter((e) => !LIVE.has(e.state));
  const form = move ? <LandForm move={move} /> : null;
  if (!queue.entries.length)
    return (
      <div style={{ display: "grid", gap: 24 }}>
        <Empty>
          No pull request is waiting to land on <code>{queue.baseRef}</code>. Add the{" "}
          <code>lanekeeper:land</code> label to a pull request, or set <code>land: auto</code> in{" "}
          <code>.lanekeeper/config.yml</code> so contained and coordinated pull requests join on green CI.
          Lanekeeper lands them in a safe order, each built and tested together with everything ahead of it.
        </Empty>
        {form}
      </div>
    );
  return (
    <div style={{ display: "grid", gap: 32 }}>
      <section aria-labelledby="landing-live">
        <h2 id="landing-live" className="h3">
          Waiting to land on <code>{queue.baseRef}</code>
        </h2>
        {live.length ? (
          <Table entries={live} numbered label="Waiting to land" move={move} canApprove={canApprove} />
        ) : (
          <p className="muted">Nothing is waiting right now.</p>
        )}
        {form ? <div style={{ marginTop: 16 }}>{form}</div> : null}
      </section>
      {done.length ? (
        <section aria-labelledby="landing-recent">
          <h2 id="landing-recent" className="h3">
            Recently landed and removed
          </h2>
          <Table entries={done} numbered={false} label="Recently landed and removed" />
        </section>
      ) : null}
    </div>
  );
}

export function LandingTab({ repoId, org }: { repoId: string; org: Org }) {
  const queue = useResource(() => api(LandingQueueSchema, `/repos/${repoId}/queue`), [repoId]);
  // The queue a move saved, shown until the next load; keyed by repository so it never leaks into another one.
  const [saved, setSaved] = useState<{ repoId: string; queue: LandingQueue } | null>(null);
  if (queue.state === "error" && queue.error instanceof ApiError && queue.error.code === "plan_required")
    return (
      <div className="error" role="alert">
        <p>The landing queue is part of the Team plan.</p>
        <A to={`/${org.slug}/settings#billing`}>See billing</A>
      </div>
    );
  return (
    <Load resource={queue} skeleton={<SkeletonRows rows={4} cols={6} />}>
      {(loaded) => {
        const q = saved?.repoId === repoId && saved.queue.version >= loaded.version ? saved.queue : loaded;
        const move: MoveFn = async (pr, m) =>
          setSaved({
            repoId,
            queue: await api(LandingQueueSchema, movePath(repoId, pr, m, q.baseRef), { method: "POST" }),
          });
        return (
          <LandingList queue={q} move={move} canApprove={org.role === "owner" || org.role === "admin"} />
        );
      }}
    </Load>
  );
}
