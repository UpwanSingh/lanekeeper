// One pull request against the other open pull requests into the same base (PLAN.md §16): change sets from
// the heads, clash rules pairwise, git merge-tree for real conflicts, and for the riskiest pairs a combined
// build/test run that reports R10 only when the pair fails together but each passes alone.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChangeContext,
  computeCommitChangeSet,
  createChangeContext,
  includedPath,
} from "@lanekeeper/analysis";
import { mergeCommit, mergeTree } from "@lanekeeper/analysis/git";
import {
  type Clash,
  type LaneChangeSet,
  type LanekeeperConfig,
  type MergePlan,
  SEVERITY_RANK,
} from "@lanekeeper/protocol";
import {
  combinedFailureClash,
  detectClashes,
  pairKey,
  planItemSize,
  planMerge,
  rulesConfigFrom,
} from "@lanekeeper/rules";
import type { Pull } from "./inputs.ts";

export interface AnalyzeOptions {
  repoDir: string;
  /** Tip of the base branch. */
  baseCommit: string;
  pull: Pull;
  others: readonly Pull[];
  config: LanekeeperConfig;
  maxPairs: number;
  buildCommand?: string | undefined;
  testCommand?: string | undefined;
  timeoutMs: number;
  now: string;
  log: (message: string) => void;
  /** Reused across pull requests of one run (the base index and change sets are cached in it). */
  context?: ChangeContext;
}

export type CombinedOutcome = "passed" | "failed-together" | "failed-alone" | "conflict" | "error";

export interface CombinedRun {
  other: number;
  outcome: CombinedOutcome;
  /** First failure line of the failing command. */
  failure?: string;
}

export interface Analysis {
  /** Clashes between this pull request and the others, worst first. */
  clashes: Clash[];
  plan: MergePlan;
  /** Lane id → "#123". */
  labels: Record<string, string>;
  combined: CombinedRun[];
}

export const laneOf = (n: number) => `pr-${n}`;

export async function analyze(o: AnalyzeOptions): Promise<Analysis> {
  const pulls = [o.pull, ...o.others];
  const labels = Object.fromEntries(pulls.map((p) => [laneOf(p.number), `#${p.number}`]));
  const ctx = o.context ?? (await createChangeContext(o.repoDir, o.baseCommit, o.config));
  const sets = new Map<number, LaneChangeSet>();
  await Promise.all(
    pulls.map(async (p) => {
      try {
        const r = await computeCommitChangeSet(laneOf(p.number), o.repoDir, p.headSha, ctx);
        sets.set(p.number, r.changeSet);
      } catch (err) {
        o.log(`skipping #${p.number}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }),
  );
  const mine = sets.get(o.pull.number);
  if (!mine) throw new Error(`could not analyze #${o.pull.number} (${o.pull.headSha})`);

  // merge-tree decides text overlap for this pull request's pairs that touch the same files.
  const myFiles = new Set(mine.files.map((f) => f.path));
  const mergeConflicts = new Map<string, string[]>();
  const overlap = new Map<number, number>();
  await Promise.all(
    o.others.map(async (p) => {
      const set = sets.get(p.number);
      const shared = set?.files.filter((f) => myFiles.has(f.path)).length ?? 0;
      if (!set || shared === 0) return;
      overlap.set(p.number, shared);
      const r = await mergeTree(o.repoDir, o.pull.headSha, p.headSha);
      // Ignored and always-skipped files never make a clash, here as in the change sets.
      mergeConflicts.set(
        pairKey(mine.laneId, set.laneId),
        r.conflictedPaths.filter((path) => includedPath(o.config, path)),
      );
    }),
  );

  const all = detectClashes([...sets.values()], [], rulesConfigFrom(o.config), {
    now: o.now,
    lanes: Object.entries(labels).map(([id, label]) => ({ id, label })),
    mergeConflicts,
  });
  const clashes = all.filter((c) => c.lanes.includes(mine.laneId));

  const combined = await combinedCheck(o, clashes, overlap);
  for (const run of combined) {
    if (run.outcome !== "failed-together") continue;
    clashes.unshift(
      combinedFailureClash({
        a: mine.laneId,
        b: laneOf(run.other),
        labelA: labels[mine.laneId]!,
        labelB: labels[laneOf(run.other)]!,
        failure: run.failure ?? "the combined build or tests failed",
        now: o.now,
      }),
    );
  }

  const related = [
    ...new Set([...clashes.flatMap((c) => c.lanes), ...[...overlap.keys()].map(laneOf)]),
  ].filter((id) => id !== mine.laneId);
  const involved = new Set([mine.laneId, ...related]);
  const plan = planMerge(
    pulls
      .filter((p) => involved.has(laneOf(p.number)))
      .map((p) => {
        const set = sets.get(p.number);
        return { id: laneOf(p.number), size: set ? planItemSize(set) : 0, createdAt: p.createdAt };
      }),
    [...all.filter((c) => c.lanes.every((l) => involved.has(l))), ...clashes.filter((c) => c.rule === "R10")],
  );
  return { clashes, plan, labels, combined };
}

/** Pairs worth building together: high clashes or shared files, worst first, same-repository heads only. */
function riskyPairs(
  o: AnalyzeOptions,
  clashes: readonly Clash[],
  overlap: ReadonlyMap<number, number>,
): Pull[] {
  const worst = (n: number) =>
    Math.max(-1, ...clashes.filter((c) => c.lanes.includes(laneOf(n))).map((c) => SEVERITY_RANK[c.severity]));
  return o.others
    .filter((p) => p.sameRepo && (worst(p.number) === SEVERITY_RANK.high || overlap.has(p.number)))
    .sort(
      (a, b) =>
        worst(b.number) - worst(a.number) || (overlap.get(b.number) ?? 0) - (overlap.get(a.number) ?? 0),
    )
    .slice(0, o.maxPairs);
}

async function combinedCheck(
  o: AnalyzeOptions,
  clashes: readonly Clash[],
  overlap: ReadonlyMap<number, number>,
): Promise<CombinedRun[]> {
  const commands = [o.buildCommand, o.testCommand].filter((c): c is string => Boolean(c));
  if (commands.length === 0 || o.maxPairs === 0 || !o.pull.sameRepo) return [];
  // Everything is built on top of the current base tip, so a pull request branched from an older base isn't
  // compared with one that already has newer base changes (that would blame the pair for a base break).
  const onBase = (parents: string[]) => merged(o, [o.baseCommit, ...parents]);
  const alone = new Map<string, Promise<CommandResult>>();
  const runAlone = (head: string) => {
    const cached = alone.get(head);
    if (cached) return cached;
    const r = onBase([head]).then((c) =>
      c ? runAt(o, c, commands) : { ok: false as const, failure: "conflicts with the base" },
    );
    alone.set(head, r);
    return r;
  };
  const out: CombinedRun[] = [];
  for (const other of riskyPairs(o, clashes, overlap)) {
    try {
      const commit = await onBase([o.pull.headSha, other.headSha]);
      if (!commit) {
        out.push({ other: other.number, outcome: "conflict" });
        continue;
      }
      const together = await runAt(o, commit, commands);
      if (together.ok) {
        out.push({ other: other.number, outcome: "passed" });
        continue;
      }
      // Precision first: a pair is only blamed when both pull requests pass on their own.
      const mineAlone = await runAlone(o.pull.headSha);
      const result = mineAlone.ok ? await runAlone(other.headSha) : mineAlone;
      out.push(
        result.ok
          ? { other: other.number, outcome: "failed-together", failure: together.failure }
          : { other: other.number, outcome: "failed-alone", failure: result.failure },
      );
    } catch (err) {
      o.log(`combined check with #${other.number}: ${err instanceof Error ? err.message : String(err)}`);
      out.push({ other: other.number, outcome: "error" });
    }
  }
  return out;
}

/** The commits merged in order (dangling merge commits, never pushed), or null when git can't merge them. */
async function merged(o: AnalyzeOptions, commits: readonly string[]): Promise<string | null> {
  let tip: string | null = commits[0]!;
  for (const next of commits.slice(1)) {
    tip = await mergeCommit(o.repoDir, tip, next);
    if (!tip) return null;
  }
  return tip;
}

type CommandResult = { ok: true } | { ok: false; failure: string };

/** Environment for build/test commands: never the Action's token or the runner's internal credentials. */
function commandEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("INPUT_") || k === "GITHUB_TOKEN" || /^ACTIONS_(RUNTIME|ID_TOKEN_REQUEST)_/.test(k))
      continue;
    env[k] = v;
  }
  return env;
}

/** git for the build checkout: the command environment (no token), no hooks, no prompts. */
function buildGit(args: readonly string[], cwd: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      env: { ...commandEnv(), GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (d: Buffer) => {
      err = (err + d.toString()).slice(-2000);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`git ${args[0]} failed (${code ?? "killed"}): ${err.trim()}`));
    });
  });
}

/**
 * Checks `commit` out into a throwaway clone and runs the commands there, stopping at the first failure. The
 * clone shares the workspace's objects (`--shared`) but not its config, so the token actions/checkout stores
 * in `.git/config` (http extraheader) and the workspace's hooks are out of reach of the commands.
 */
async function runAt(o: AnalyzeOptions, commit: string, commands: readonly string[]): Promise<CommandResult> {
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "lanekeeper-"));
  try {
    const gitTimeout = Math.max(o.timeoutMs, 60_000);
    await buildGit(["clone", "--quiet", "--shared", "--no-checkout", o.repoDir, dir], o.repoDir, gitTimeout);
    await buildGit(["checkout", "--quiet", "--detach", commit], dir, gitTimeout);
    for (const command of commands) {
      const r = await runCommand(command, dir, o.timeoutMs);
      if (!r.ok) return r;
    }
    return { ok: true };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs one command in its own process group, so a timeout stops everything it started. */
function runCommand(command: string, cwd: string, timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], {
      cwd,
      env: commandEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let tail = "";
    const keep = (chunk: Buffer) => {
      tail = (tail + chunk.toString("utf8")).slice(-8000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL"); // the group is already gone; make sure the shell is too
      }
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && !timedOut) return resolve({ ok: true });
      const lines = tail
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const last = lines.findLast((l) => /fail|error|assert|expected/i.test(l)) ?? lines.at(-1) ?? "";
      const why = timedOut ? `timed out after ${Math.round(timeoutMs / 60_000)} min` : `exit ${code}`;
      resolve({
        ok: false,
        failure: `\`${command}\` failed (${why})${last ? `: ${last.slice(0, 200)}` : ""}`,
      });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, failure: `\`${command}\` could not start: ${err.message}` });
    });
  });
}
