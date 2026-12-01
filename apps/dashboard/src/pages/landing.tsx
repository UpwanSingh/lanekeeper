// Landing (M16, PLAN-V3.md F2): the pull requests waiting to land on the base branch, in the merge planner's order,
// where each one is, and what landed or left recently. The GitHub Action runs the queue; this page reads it.
import {
  type LandingEntry,
  type LandingQueue,
  LandingQueueSchema,
  type LandingState,
} from "@lanekeeper/protocol";
import { api } from "../api.ts";
import { useResource } from "../data.ts";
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

function Row({ e, position }: { e: LandingEntry; position?: number }) {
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
    </tr>
  );
}

function Table({ entries, numbered, label }: { entries: LandingEntry[]; numbered: boolean; label: string }) {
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
          </tr>
        </thead>
        <tbody>
          {entries.map((e, i) => (
            <Row key={`${e.pr}-${e.enqueuedAt}`} e={e} {...(numbered ? { position: i + 1 } : {})} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The queue itself; a pure function of its state, so it renders the same in tests and in the app. */
export function LandingList({ queue }: { queue: LandingQueue }) {
  const live = queue.entries.filter((e) => LIVE.has(e.state));
  const done = queue.entries.filter((e) => !LIVE.has(e.state));
  if (!queue.entries.length)
    return (
      <Empty>
        No pull request is waiting to land on <code>{queue.baseRef}</code>. Add the{" "}
        <code>lanekeeper:land</code> label to a pull request, or set <code>land: auto</code> in{" "}
        <code>.lanekeeper/config.yml</code> so contained and coordinated pull requests join on green CI.
        Lanekeeper lands them in a safe order, each built and tested together with everything ahead of it.
      </Empty>
    );
  return (
    <div style={{ display: "grid", gap: 32 }}>
      <section aria-labelledby="landing-live">
        <h2 id="landing-live" className="h3">
          Waiting to land on <code>{queue.baseRef}</code>
        </h2>
        {live.length ? (
          <Table entries={live} numbered label="Waiting to land" />
        ) : (
          <p className="muted">Nothing is waiting right now.</p>
        )}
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

export function LandingTab({ repoId }: { repoId: string }) {
  const queue = useResource(() => api(LandingQueueSchema, `/repos/${repoId}/queue`), [repoId]);
  return (
    <Load resource={queue} skeleton={<SkeletonRows rows={4} cols={6} />}>
      {(q) => <LandingList queue={q} />}
    </Load>
  );
}
