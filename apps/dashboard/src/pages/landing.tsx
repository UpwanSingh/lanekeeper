// Landing (M16, PLAN-V3.md F2): the pull requests waiting to land on the base branch, in the merge planner's order,
// where each one is, and what landed or left recently. The GitHub Action runs the queue; this page reads it, and owners
// and admins approve, add or take out pull requests through the session routes (the API checks roles and the plan).
import {
  LANDING_REMOVED_TEXT,
  type LandingEntry,
  type LandingQueue,
  LandingQueueSchema,
  type LandingState,
  landingFailureText,
} from "@lanekeeper/protocol";
import { useState } from "react";
import { ApiError, api, errorText, type Org } from "../api.ts";
import { A } from "../app.tsx";
import { useResource } from "../data.ts";
import { navigate, useLocation } from "../router.ts";
import { Action } from "../ui/action.tsx";
import { Ago, SignalShape, TierLine } from "../ui/marks.tsx";
import { Empty, Load, SkeletonRows } from "../ui/states.tsx";

type Mark = "stop" | "caution" | "go" | "ring" | "ring-dot";
// In-progress states aren't signals: a neutral ring (queued) or a ring with a dot (testing), in the text color.
const STATE: Record<LandingState, { text: string; shape: Mark }> = {
  testing: { text: "Testing on the base branch", shape: "ring-dot" },
  merging: { text: "Merging", shape: "go" },
  queued: { text: "Queued", shape: "ring" },
  waiting_approval: { text: "Waits for approval", shape: "caution" },
  landed: { text: "Landed", shape: "go" },
  removed: { text: "Removed", shape: "stop" },
};

const VIA: Record<LandingEntry["via"], string> = {
  label: "joined by label",
  auto: "joined automatically",
  dashboard: "joined from the dashboard",
};

/** States of a pull request still waiting to land. */
export const LIVE = new Set<LandingState>(["testing", "merging", "queued", "waiting_approval"]);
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

type Moves = { move?: MoveFn | undefined; canApprove?: boolean | undefined };

/** A move a link asked for (Slack's buttons open `…/landing?pr=9&action=approve`). */
export type Focus = { pr: number; action: "approve" | "remove" };

/** What to say about a linked move: a question with the move when it still applies, else why not. */
export function focusNote(
  queue: LandingQueue,
  pr: number,
  action: Focus["action"],
  canApprove: boolean,
): { text: string; move?: Move } {
  const entries = queue.entries.filter((x) => x.pr === pr);
  const e = entries.find((x) => LIVE.has(x.state)) ?? entries.at(-1);
  if (!e) return { text: `#${pr} isn't in the landing queue.` };
  if (!LIVE.has(e.state)) return { text: `#${pr} isn't waiting to land any more: it ${DOING[e.state]}.` };
  if (action === "approve") {
    if (e.state !== "waiting_approval")
      return { text: `#${pr} isn't waiting for an approval: it ${DOING[e.state]}.` };
    if (!canApprove)
      return {
        text: `Only owners and admins approve here; anyone with write access can approve #${pr}'s current head on GitHub.`,
      };
    return { text: `Approve #${pr}?`, move: "approve" };
  }
  if (!REMOVABLE.has(e.state)) return { text: `#${pr} has started merging, so it can't be taken out now.` };
  return { text: `Take #${pr} out of the landing queue?`, move: "remove" };
}

function FocusNote({
  queue,
  focus,
  move,
  canApprove,
  onDone,
}: { queue: LandingQueue; focus: Focus; onDone?: (() => void) | undefined } & Moves) {
  const note = focusNote(queue, focus.pr, focus.action, canApprove ?? false);
  const doIt = note.move;
  return (
    <section className="focus-note" aria-label="From your link">
      <p>{note.text}</p>
      {doIt && move ? (
        <span style={{ display: "inline-flex", gap: 8, alignItems: "baseline" }}>
          <Action
            label={doIt === "approve" ? `Approve #${focus.pr}` : `Take #${focus.pr} out`}
            className={`btn btn-small ${doIt === "approve" ? "btn-primary" : "btn-danger"}`}
            run={async () => {
              await move(focus.pr, doIt);
              onDone?.();
            }}
          />
          {onDone ? (
            <button type="button" className="btn btn-small" onClick={onDone}>
              Not now
            </button>
          ) : null}
        </span>
      ) : null}
    </section>
  );
}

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

function Row({
  e,
  position,
  move,
  canApprove,
  focused,
}: { e: LandingEntry; position?: number; focused?: boolean } & Moves) {
  return (
    <tr data-pr={e.pr} className={focused ? "row-focus" : undefined}>
      <td className="mono">{position ?? ""}</td>
      <td className="mono">#{e.pr}</td>
      <td>
        <State state={e.state} />
      </td>
      <td>{e.tier ? <TierLine tier={e.tier} /> : <span className="muted">—</span>}</td>
      <td className="small">
        {e.state === "removed" && e.removedBecause ? LANDING_REMOVED_TEXT[e.removedBecause] : VIA[e.via]}
        {e.failure ? <span className="muted"> ({landingFailureText(e.failure)})</span> : null}
        {e.after?.length && LIVE.has(e.state) ? (
          <span className="muted sep">{`waits for ${e.after.map((n) => `#${n}`).join(", ")}`}</span>
        ) : null}
        {e.approvedBy ? <span className="muted sep">{`approved by @${e.approvedBy}`}</span> : null}
        {e.runUrl ? (
          <span className="sep">
            <a href={e.runUrl} target="_blank" rel="noopener noreferrer">
              workflow run
            </a>
          </span>
        ) : null}
        {e.attempts ? <span className="muted sep">{runs(e.attempts)}</span> : null}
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
  focusPr,
}: { entries: LandingEntry[]; numbered: boolean; label: string; focusPr?: number | undefined } & Moves) {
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
              focused={e.pr === focusPr}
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

const DOING: Record<LandingState, string> = {
  testing: "is being tested on the base branch",
  merging: "is merging",
  queued: "is queued",
  waiting_approval: "is waiting for an approval",
  landed: "has landed",
  removed: "was taken out",
};

/** "a and b"; items that have commas of their own get one before the "and" too, so the list stays readable. */
const andList = (items: string[]) =>
  items.length < 2
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")}${items.some((i) => i.includes(",")) ? ", and " : " and "}${items.at(-1)}`;

/**
 * Who is blocked by whom, in sentences: the pull requests that hold up the most first, then what each live pull
 * request waits for (an earlier pull request the merge planner put first, or an approval).
 */
export function holdUps(queue: LandingQueue): string[] {
  const live = queue.entries.filter((e) => LIVE.has(e.state));
  const byPr = new Map(live.map((e) => [e.pr, e]));
  const waiting = new Map<number, number[]>();
  for (const e of live) for (const n of e.after ?? []) waiting.set(n, [...(waiting.get(n) ?? []), e.pr]);
  const lines = [...waiting]
    .filter(([, prs]) => prs.length > 1)
    .sort(([a, x], [b, y]) => y.length - x.length || a - b)
    .map(([n, prs]) => `#${n} holds up ${prs.length} pull requests: ${prs.map((p) => `#${p}`).join(", ")}`);
  for (const e of live) {
    if (e.after?.length)
      lines.push(
        `#${e.pr} waits for ${andList(
          e.after.map((n) => {
            const ahead = byPr.get(n);
            return ahead
              ? `#${n}, which ${DOING[ahead.state]}`
              : `#${n}, which isn't in the queue: it lands after #${n} merges`;
          }),
        )}`,
      );
    if (e.state === "waiting_approval")
      lines.push(
        `#${e.pr} waits for an approval: ${e.tier === "needs_human" ? "its blast radius needs a human" : "its blast radius hasn't been worked out yet"}. Anyone with write access can approve its current head on GitHub, or an admin here`,
      );
  }
  return lines;
}

/** The queue itself; a pure function of its state, so it renders the same in tests and in the app. */
export function LandingList({
  queue,
  move,
  canApprove,
  focus,
  onFocusDone,
}: { queue: LandingQueue; focus?: Focus | undefined; onFocusDone?: (() => void) | undefined } & Moves) {
  const live = queue.entries.filter((e) => LIVE.has(e.state));
  const done = queue.entries.filter((e) => !LIVE.has(e.state));
  const form = move ? <LandForm move={move} /> : null;
  const held = holdUps(queue);
  if (!queue.entries.length)
    return (
      <div style={{ display: "grid", gap: 24 }}>
        <Empty>
          No pull request is waiting to land on <code>{queue.baseRef}</code>. Add the{" "}
          <code>lanekeeper:land</code> label to a pull request (or add it here) and the Action's{" "}
          <code>mode: land</code> lands it in a safe order, each one built and tested on the base branch as it
          is then.
        </Empty>
        {form}
      </div>
    );
  return (
    <div style={{ display: "grid", gap: 32 }}>
      {focus ? (
        <FocusNote queue={queue} focus={focus} move={move} canApprove={canApprove} onDone={onFocusDone} />
      ) : null}
      {held.length ? (
        <section aria-labelledby="landing-held">
          <h2 id="landing-held" className="h3">
            What's holding things up
          </h2>
          <ul className="held">
            {held.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </section>
      ) : null}
      <section aria-labelledby="landing-live">
        <h2 id="landing-live" className="h3">
          Waiting to land on <code>{queue.baseRef}</code>
        </h2>
        {live.length ? (
          <Table
            entries={live}
            numbered
            label="Waiting to land"
            move={move}
            canApprove={canApprove}
            focusPr={focus?.pr}
          />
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
  const loc = useLocation();
  const linkedPr = Number(loc.searchParams.get("pr"));
  const linkedAction = loc.searchParams.get("action");
  const focus: Focus | undefined =
    Number.isInteger(linkedPr) && linkedPr > 0 && (linkedAction === "approve" || linkedAction === "remove")
      ? { pr: linkedPr, action: linkedAction }
      : undefined;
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
          <LandingList
            queue={q}
            move={move}
            canApprove={org.role === "owner" || org.role === "admin"}
            focus={focus}
            onFocusDone={() => navigate(loc.pathname, { replace: true })}
          />
        );
      }}
    </Load>
  );
}
