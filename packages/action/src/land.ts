// The landing queue (M16, PLAN-V3.md F2, ADR 0032), run by `mode: land`. One run syncs the queue on the team
// service with GitHub (closed, unlabeled and changed pull requests, new labels, approvals), orders it with the merge
// planner, then lands from the head of the line: each pull request is merged onto the base as it is now, built and
// tested there, and merged with GitHub's API only when that passes. A failure removes only that pull request.
// Merges made with the workflow's token start no new workflow runs, so one run keeps going until the queue is empty
// or `land-max` pull requests have landed. Code never leaves the runner: the queue holds numbers, commits and tiers.
import { appendFileSync } from "node:fs";
import { createChangeContext } from "@lanekeeper/analysis";
import { gitLine, runGit } from "@lanekeeper/analysis/git";
import {
  type Clash,
  canonicalJson,
  type LandingEntry,
  type LandingFailure,
  type LandingQueue,
  type LanekeeperConfig,
  MAX_QUEUE_ENTRIES,
  type TriageTier,
} from "@lanekeeper/protocol";
import { planMerge } from "@lanekeeper/rules";
import type { Policy } from "@lanekeeper/rules/policy";
import { analyze, landCheck, laneOf } from "./analyze.ts";
import { type CloudLink, queueCall, resolveRepo } from "./cloud.ts";
import { type GitHub, GitHubError } from "./github.ts";
import type { Context, Inputs, Pull } from "./inputs.ts";
import { cell, code } from "./report.ts";

/** Marks the landing queue's own comment on a pull request (kept apart from the check's comment). */
export const LAND_MARKER = "<!-- lanekeeper:land -->";

const isFinal = (e: LandingEntry) => e.state === "landed" || e.state === "removed";
const mayJoinUnapproved = (tier: TriageTier | undefined) => tier === "contained" || tier === "coordinated";

/** What GitHub and the engine say about an open pull request this run. */
export interface PullView {
  pull: Pull;
  /** Its triage against the base and the other open pull requests; none when it couldn't be computed. */
  tier?: TriageTier;
  /** A person with write access who approved its current head. */
  approvedBy?: string;
}

/**
 * The queue brought up to date with GitHub. Pull requests that closed leave (`closed`), lose the label (`dequeued`,
 * when they joined by label) or come from a fork (`rejected`: the queue never runs a fork's code with a write token).
 * A new head drops its approval. Anything that needs a human, or has no triage, waits for an approval. Entries left
 * testing or merging by an interrupted run go back to queued, unless GitHub merged it (then it landed). Labeled pull
 * requests that aren't queued join.
 */
export function syncQueue(
  q: LandingQueue,
  open: ReadonlyMap<number, PullView>,
  opts: {
    label: string;
    now: string;
    /** Pull requests GitHub merged: one left `merging` by a cancelled run did land. */
    merged?: ReadonlySet<number>;
  },
): LandingQueue {
  const live: LandingEntry[] = [];
  const left: LandingEntry[] = [];
  const gone = (e: LandingEntry, why: NonNullable<LandingEntry["removedBecause"]>): LandingEntry => {
    const { failure: _f, ...rest } = e;
    return { ...rest, state: "removed", removedBecause: why, updatedAt: opts.now };
  };
  for (const e of q.entries.filter((x) => !isFinal(x))) {
    const view = open.get(e.pr);
    if (!view)
      left.push(
        e.state === "merging" && opts.merged?.has(e.pr)
          ? { ...e, state: "landed", updatedAt: opts.now }
          : gone(e, "closed"),
      );
    else if (e.via === "label" && !view.pull.labels.includes(opts.label)) left.push(gone(e, "dequeued"));
    else if (!view.pull.sameRepo) left.push(gone(e, "rejected"));
    else live.push(refresh(e, view, opts.now));
  }
  const queued = new Set(live.map((e) => e.pr));
  for (const view of open.values()) {
    const p = view.pull;
    if (queued.has(p.number) || !p.sameRepo || !p.labels.includes(opts.label)) continue;
    live.push({
      pr: p.number,
      headSha: p.headSha,
      state: mayJoinUnapproved(view.tier) || view.approvedBy ? "queued" : "waiting_approval",
      via: "label",
      ...(view.tier ? { tier: view.tier } : {}),
      ...(view.approvedBy ? { approvedBy: view.approvedBy } : {}),
      enqueuedAt: opts.now,
      updatedAt: opts.now,
      attempts: 0,
    });
  }
  const done = [...left, ...q.entries.filter(isFinal)];
  return { ...q, entries: [...live, ...done].slice(0, MAX_QUEUE_ENTRIES) };
}

/** A live entry with its pull request's current head, tier and approval. */
function refresh(e: LandingEntry, view: PullView, now: string): LandingEntry {
  const moved = view.pull.headSha !== e.headSha;
  const approvedBy = (moved ? undefined : e.approvedBy) ?? view.approvedBy;
  const ready = mayJoinUnapproved(view.tier) || approvedBy !== undefined;
  const { tier: _t, approvedBy: _a, ...rest } = e;
  const next: LandingEntry = {
    ...rest,
    headSha: view.pull.headSha,
    state:
      e.state === "waiting_approval" || e.state === "queued"
        ? ready
          ? "queued"
          : "waiting_approval"
        : "queued",
    ...(view.tier ? { tier: view.tier } : {}),
    ...(approvedBy ? { approvedBy } : {}),
  };
  return canonicalJson(next) === canonicalJson(e) ? e : { ...next, updatedAt: now };
}

/**
 * Live entries in the merge planner's order (API changers before their users, the older pull request's migration
 * first; then by age), each with the pull requests it must wait for. Final entries follow, as they were.
 */
export function orderQueue(
  q: LandingQueue,
  clashes: readonly Clash[],
  /** When each pull request was opened (its age decides which migration goes first); else when it joined. */
  openedAt: ReadonlyMap<number, string> = new Map(),
): LandingQueue {
  const live = q.entries.filter((e) => !isFinal(e));
  const lanes = new Set(live.map((e) => laneOf(e.pr)));
  const plan = planMerge(
    live.map((e) => ({ id: laneOf(e.pr), size: 0, createdAt: openedAt.get(e.pr) || e.enqueuedAt })),
    clashes.filter((c) => c.lanes.every((l) => lanes.has(l))),
  );
  const prOf = (lane: string) => Number(lane.slice("pr-".length));
  const rank = new Map(plan.order.map((lane, i) => [prOf(lane), i]));
  const after = new Map<number, Set<number>>();
  for (const edge of plan.edges) {
    const set = after.get(prOf(edge.after)) ?? new Set<number>();
    set.add(prOf(edge.before));
    after.set(prOf(edge.after), set);
  }
  const ordered = live
    .map((e, i) => ({ e, i }))
    .sort((a, b) => (rank.get(a.e.pr) ?? 1e9) - (rank.get(b.e.pr) ?? 1e9) || a.i - b.i)
    .map(({ e }) => {
      const { after: _a, ...rest } = e;
      const before = [...(after.get(e.pr) ?? [])].sort((x, y) => x - y);
      return before.length ? { ...rest, after: before } : rest;
    });
  return { ...q, entries: [...ordered, ...q.entries.filter(isFinal)] };
}

/** The latest decisive review per person (comments don't change it), oldest first as GitHub lists them. */
async function approverOf(gh: GitHub, pull: Pull, write: (l: string) => void): Promise<string | undefined> {
  try {
    const latest = new Map<string, { state: string; commitId: string | null }>();
    for (const r of await gh.reviews(pull.number))
      if (r.state !== "COMMENTED" && r.state !== "PENDING") latest.set(r.login, r);
    for (const [login, r] of latest)
      if (r.state === "APPROVED" && r.commitId === pull.headSha && (await gh.canWrite(login))) return login;
  } catch (err) {
    write(
      `Could not read the reviews of #${pull.number}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return undefined;
}

export interface LandOptions {
  ctx: Context;
  inputs: Inputs;
  gh: GitHub;
  cloud: Omit<CloudLink, "write"> | null;
  now: () => string;
  write: (line: string) => void;
  env: NodeJS.ProcessEnv;
  /** The config and the build and test commands, as the base commit has them (never a pull request's own). */
  settings: (baseCommit: string) => Promise<{
    config: LanekeeperConfig;
    /** The policy in force (org, then repository): `ci.requireApproval` rules make a change wait for a person. */
    policy: Policy;
    commands: { build?: string | undefined; test?: string | undefined };
  }>;
  /** Fetches the base branch and the pull request heads; the base tip and the pulls whose heads are present. */
  prepare: (base: string, pulls: readonly Pull[]) => Promise<{ baseCommit: string; present: Pull[] }>;
}

/** Runs the landing queue for one base branch; resolves to the exit code (0: Lanekeeper's problems never fail it). */
export async function onLand(o: LandOptions): Promise<number> {
  const { ctx, inputs, gh, write } = o;
  if (!o.cloud) {
    write(
      "::notice::Lanekeeper: the landing queue keeps its state on your team server; set cloud-token and cloud-api-url. Nothing was landed.",
    );
    return 0;
  }
  const link: CloudLink = { ...o.cloud, write };
  const repo = await resolveRepo(link, link.fetch ?? fetch);
  if (!repo) return 0;
  const base = inputs.landBase ?? ctx.pushedBranch ?? ctx.pull?.baseRef ?? (await gh.defaultBranch());
  const read = await queueCall(link, repo.id, base);
  if (read.kind !== "ok") return 0;
  let q = read.queue;

  /** Writes the queue; false (and the run stops) when another run wrote first or the server refused the move. */
  const save = async (next: LandingQueue): Promise<boolean> => {
    const r = await queueCall(link, repo.id, base, next);
    if (r.kind === "ok") {
      q = r.queue;
      return true;
    }
    if (r.kind === "conflict")
      write(
        `::notice::Lanekeeper: the landing queue changed under this run (${r.message}); the next run continues.`,
      );
    return false;
  };

  const open = (await gh.openPulls(base, 100)).filter((p) => !p.draft);
  const wanted = open.filter(
    (p) => p.labels.includes(inputs.landLabel) || q.entries.some((e) => !isFinal(e) && e.pr === p.number),
  );
  // Triage compares each pull request with every open one, queued or not (a clash with any of them counts).
  let { baseCommit, present } = await o.prepare(base, open);
  const { config, commands, policy } = await o.settings(baseCommit);
  const triage = async (pulls: readonly Pull[]) => {
    const context = await createChangeContext(ctx.workspace, baseCommit, config);
    const views = new Map<number, PullView>();
    const clashes: Clash[] = [];
    for (const pull of pulls) {
      const view: PullView = { pull };
      if (pull.sameRepo && present.includes(pull)) {
        try {
          const a = await analyze({
            repoDir: ctx.workspace,
            baseCommit,
            pull,
            others: present.filter((p) => p !== pull),
            config: config,
            maxPairs: 0,
            timeoutMs: 0,
            now: o.now(),
            log: write,
            context,
            policy,
          });
          if (a.triage) view.tier = a.triage.tier;
          clashes.push(...a.clashes);
        } catch (err) {
          write(`Could not triage #${pull.number}: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!mayJoinUnapproved(view.tier)) {
          const by = await approverOf(gh, pull, write);
          if (by) view.approvedBy = by;
        }
      }
      views.set(pull.number, view);
    }
    return { views, clashes };
  };

  const first = await triage(wanted);
  // A pull request left merging by a cancelled run may have merged on GitHub before the run could record it.
  const openNumbers = new Set(open.map((p) => p.number));
  const merged = new Set<number>();
  for (const e of q.entries)
    if (e.state === "merging" && !openNumbers.has(e.pr)) {
      try {
        if (await gh.merged(e.pr)) merged.add(e.pr);
      } catch (err) {
        write(`Could not tell whether #${e.pr} merged: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  const synced = orderQueue(
    syncQueue(q, first.views, { label: inputs.landLabel, now: o.now(), merged }),
    first.clashes,
    new Map(open.map((p) => [p.number, p.createdAt])),
  );
  if (canonicalJson(synced.entries) !== canonicalJson(q.entries) && !(await save(synced))) return 0;

  const landed: number[] = [];
  while (landed.length < inputs.landMax) {
    const head = q.entries.find((e) => e.state === "queued");
    if (!head) break;
    const pull = present.find((p) => p.number === head.pr);
    if (!pull) break;
    // The base may have moved since the queue was triaged (this run landed something): look again.
    if (landed.length) {
      const again = (await triage([pull])).views.get(pull.number);
      if (again && !mayJoinUnapproved(again.tier) && !head.approvedBy) {
        const waiting = { ...refresh(head, again, o.now()), state: "waiting_approval" as const };
        if (!(await save(replace(q, head, waiting)))) return 0;
        continue;
      }
    }
    const testing: LandingEntry = {
      ...head,
      state: "testing",
      attempts: head.attempts + 1,
      updatedAt: o.now(),
      ...(ctx.runUrl && /^https:\/\/github\.com\//.test(ctx.runUrl) ? { runUrl: ctx.runUrl } : {}),
    };
    if (!(await save(replace(q, head, testing)))) return 0;
    write(`Landing #${pull.number}: checking it on ${base} as it is now (${baseCommit.slice(0, 7)}).`);
    const check = await landCheck(
      { repoDir: ctx.workspace, env: o.env, timeoutMs: inputs.commandTimeoutMinutes * 60_000 },
      baseCommit,
      pull.headSha,
      commands,
    );
    if (!check.ok) {
      const failure: LandingFailure = {
        step: check.step,
        ...(check.exitCode !== undefined && check.exitCode >= 0 && check.exitCode <= 255
          ? { exitCode: check.exitCode }
          : {}),
        with: [...landed],
      };
      const removed: LandingEntry = {
        ...testing,
        state: "removed",
        removedBecause: check.step === "merge" ? "conflicts" : "failed_together",
        failure,
        updatedAt: o.now(),
      };
      if (!(await save(replace(q, testing, removed)))) return 0;
      write(`::warning::Lanekeeper took #${pull.number} out of the landing queue: ${check.failure}`);
      await explain(gh, pull, base, check.failure, landed, inputs.landLabel, write);
      continue;
    }
    const merging: LandingEntry = { ...testing, state: "merging", updatedAt: o.now() };
    if (!(await save(replace(q, testing, merging)))) return 0;
    try {
      await gh.merge(pull.number, pull.headSha, inputs.mergeMethod);
    } catch (err) {
      if (!(err instanceof GitHubError)) throw err;
      // Back in line: GitHub said no for a reason the next run may not have (a new head, a missing check or review).
      const why =
        err.status === 409
          ? "its head changed"
          : err.status === 405
            ? "GitHub can't merge it yet (a required check or review, or branch protection)"
            : err.status === 403 || err.status === 404
              ? "the token can't merge (give the job contents: write and pull-requests: write); until then the queue only suggests an order"
              : `GitHub answered ${err.status}`;
      write(`::notice::Lanekeeper didn't merge #${pull.number}: ${why}.`);
      await save(replace(q, merging, { ...merging, state: "queued", updatedAt: o.now() }));
      break;
    }
    if (!(await save(replace(q, merging, { ...merging, state: "landed", updatedAt: o.now() })))) return 0;
    landed.push(pull.number);
    write(`Landed #${pull.number}.`);
    baseCommit = await refetchBase(ctx.workspace, base);
    present = present.filter((p) => p !== pull);
  }
  summarize(ctx, q, base, landed);
  return 0;
}

const replace = (q: LandingQueue, from: LandingEntry, to: LandingEntry): LandingQueue => ({
  ...q,
  entries: q.entries.map((e) =>
    e === from || (e.pr === from.pr && e.enqueuedAt === from.enqueuedAt) ? to : e,
  ),
});

async function refetchBase(dir: string, base: string): Promise<string> {
  await runGit(["fetch", "--no-tags", "--quiet", "origin", `refs/heads/${base}`], {
    cwd: dir,
    timeoutMs: 15 * 60_000,
  });
  return gitLine(["rev-parse", "FETCH_HEAD^{commit}"], { cwd: dir });
}

/** Tells the pull request why it left the queue, in its own comment; the output stays on GitHub. */
async function explain(
  gh: GitHub,
  pull: Pull,
  base: string,
  failure: string,
  landed: readonly number[],
  label: string,
  write: (l: string) => void,
): Promise<void> {
  const ahead = landed.length
    ? ` together with what just landed (${landed.map((n) => `#${n}`).join(", ")})`
    : "";
  const body = [
    LAND_MARKER,
    `**Lanekeeper took this pull request out of the landing queue.** Merged onto ${code(base)} as it is now${ahead}, it failed:`,
    "",
    // Build output: shown as text, so it can't mention people or render links.
    `> ${cell(failure)}`,
    "",
    `Fix it, then add the ${code(label)} label again to put it back in line.`,
  ].join("\n");
  try {
    write(
      `#${pull.number} comment: ${await gh.writeComment(pull.number, await gh.findComment(pull.number, LAND_MARKER), body)}`,
    );
  } catch (err) {
    write(
      `::warning::Could not comment on #${pull.number}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** The queue as this run left it, in the job summary. */
function summarize(ctx: Context, q: LandingQueue, base: string, landed: readonly number[]): void {
  if (!ctx.stepSummary) return;
  const live = q.entries.filter((e) => !isFinal(e));
  const lines = [
    `### Landing queue for \`${base}\``,
    "",
    landed.length ? `Landed this run: ${landed.map((n) => `#${n}`).join(", ")}.` : "Nothing landed this run.",
    "",
    ...(live.length
      ? live.map(
          (e, i) =>
            `${i + 1}. #${e.pr}: ${e.state.replace("_", " ")}${e.after?.length ? ` (after ${e.after.map((n) => `#${n}`).join(", ")})` : ""}`,
        )
      : ["No pull request is waiting."]),
  ];
  appendFileSync(ctx.stepSummary, `${lines.join("\n")}\n`);
}
