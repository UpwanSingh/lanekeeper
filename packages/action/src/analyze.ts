// One pull request against the other open pull requests into the same base (PLAN.md §16): change sets from
// the heads, clash rules pairwise, git merge-tree for real conflicts, and for the riskiest pairs a combined
// build/test run that reports R10 only when the pair fails together but each passes alone.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  baseUses,
  type ChangeContext,
  computeCommitChangeSet,
  createChangeContext,
  includedPath,
  isMigrationPath,
} from "@lanekeeper/analysis";
import { mergeCommit, mergeTree } from "@lanekeeper/analysis/git";
import {
  type Clash,
  type LaneChangeSet,
  type LanekeeperConfig,
  type MergePlan,
  SEVERITY_RANK,
  type TriageReport,
} from "@lanekeeper/protocol";
import {
  combinedFailureClash,
  detectClashes,
  pairKey,
  planItemSize,
  planMerge,
  rulesConfigFrom,
  triage,
} from "@lanekeeper/rules";
import { approvalRules, type Policy } from "@lanekeeper/rules/policy";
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
  /** The Action's environment (default process.env); build/test commands get commandEnv() of it. */
  env?: NodeJS.ProcessEnv;
  /** The policy in force (org, then repository): its `ci.requireApproval` rules become triage policy tags. */
  policy?: Policy;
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
  /**
   * This pull request's blast-radius triage (PLAN-V3 F1); absent when the uses on the base branch couldn't be read,
   * since without them a breaking change would look unused.
   */
  triage?: TriageReport;
  /** Every pull request's change set (this one first when it could be read), for repair briefs. */
  changeSets: LaneChangeSet[];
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
  return {
    clashes,
    plan,
    labels,
    combined,
    changeSets: [mine, ...[...sets.values()].filter((s) => s !== mine)],
    ...(await triageOf(o, ctx, mine, [...sets.values()], clashes)),
  };
}

/** The pull request's triage against main and the other open pull requests; none (logged) when it can't be done. */
async function triageOf(
  o: AnalyzeOptions,
  ctx: ChangeContext,
  mine: LaneChangeSet,
  sets: readonly LaneChangeSet[],
  clashes: readonly Clash[],
): Promise<{ triage?: TriageReport }> {
  try {
    const uses = await baseUses(
      ctx,
      mine.symbolChanges.map((c) => c.symbolId),
    );
    return {
      triage: triage({
        subject: { kind: "pr", id: String(o.pull.number) },
        lane: mine,
        others: sets.filter((s) => s.laneId !== mine.laneId),
        clashes,
        baseUses: (id) => uses.get(id) ?? [],
        migration: isMigrationPath,
        now: o.now,
        ...(o.policy
          ? {
              policyTags: approvalRules(o.policy, {
                files: mine.files.map((f) => f.path),
                symbols: mine.symbolChanges.map((c) => c.symbolId),
              }),
            }
          : {}),
      }),
    };
  } catch (err) {
    o.log(
      `::notice::Lanekeeper: no blast-radius triage this time: ${err instanceof Error ? err.message : String(err)}`,
    );
    return {};
  }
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

/** A failed run says which command failed (its index) and how it exited (none when it timed out or didn't start). */
export type CommandResult =
  | { ok: true }
  | { ok: false; failure: string; command?: number; exitCode?: number; timedOut?: true };

/** Variables build tools need, by exact name. */
const COMMAND_ENV = new Set([
  "PATH",
  "Path",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TERM",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "CI",
  "GITHUB_ACTIONS",
  "GITHUB_REPOSITORY",
  "GITHUB_SERVER_URL",
  "GITHUB_EVENT_NAME",
  "GITHUB_BASE_REF",
  "GITHUB_HEAD_REF",
  "RUNNER_OS",
  "RUNNER_ARCH",
  "RUNNER_TOOL_CACHE",
  "ImageOS",
  "ImageVersion",
  "pythonLocation",
  // Windows
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ComSpec",
  "PATHEXT",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "ProgramFiles",
]);
/** …and by prefix: locale, and toolchain locations (setup-node, -java, -go, -python, Rust, .NET). */
const COMMAND_ENV_PREFIXES = [
  "LC_",
  "XDG_",
  "NODE_",
  "NPM_CONFIG_",
  "npm_config_",
  "PNPM_",
  "COREPACK_",
  "YARN_",
  "JAVA_HOME",
  "GOROOT",
  "GOPATH",
  "GOCACHE",
  "GOMODCACHE",
  "CARGO_",
  "RUSTUP_",
  "PYTHON",
  "PIP_",
  "DOTNET_",
  "ANDROID_",
  "GRADLE_",
  "MAVEN_",
];
/** Never passed, whatever the name: credentials. */
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|PRIVATE|_KEY$|^KEY$/i;

/**
 * Environment for build/test commands (and git in their checkout): an allowlist, so the Action's inputs and
 * token, the runner's internal tokens (ACTIONS_*), the workspace path and the paths of the workflow-command files
 * (GITHUB_ENV, GITHUB_PATH, GITHUB_OUTPUT, GITHUB_STATE, GITHUB_STEP_SUMMARY, and RUNNER_TEMP, under which hosted
 * runners keep them) never reach code from another pull request. Builds get their own temp dir instead (runAt).
 * That code still runs as the job's OS user, so it can write any file that user can if it finds it (ADR 0009).
 */
export function commandEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || SECRET_NAME.test(k)) continue;
    if (COMMAND_ENV.has(k) || COMMAND_ENV_PREFIXES.some((p) => k.startsWith(p))) out[k] = v;
  }
  return out;
}

/** git for the build checkout: the command environment (no token), no hooks, no prompts. */
export function buildGit(
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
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
 * A throwaway clone of the workspace checked out at `commit`, outside the workspace, removed after `fn`. It shares the
 * workspace's objects (`--shared`) but not its config or hooks, and `fn` gets commandEnv() plus its own temp dir (so
 * nothing run there learns RUNNER_TEMP). Not a sandbox: what runs there runs as the job's OS user (ADR 0009).
 */
export async function inClone<T>(
  o: Pick<AnalyzeOptions, "repoDir" | "env" | "timeoutMs">,
  commit: string,
  fn: (dir: string, env: NodeJS.ProcessEnv, scratch: string) => Promise<T>,
): Promise<T> {
  const temp = (o.env ?? process.env).RUNNER_TEMP ?? tmpdir();
  const inWorkspace = !relative(resolve(o.repoDir), resolve(temp)).startsWith("..");
  const base = mkdtempSync(join(inWorkspace ? tmpdir() : temp, "lanekeeper-"));
  const dir = join(base, "checkout");
  const scratch = join(base, "tmp");
  mkdirSync(scratch);
  const env = { ...commandEnv(o.env ?? process.env), TMPDIR: scratch, TEMP: scratch, TMP: scratch };
  try {
    const gitTimeout = Math.max(o.timeoutMs, 60_000);
    await buildGit(
      ["clone", "--quiet", "--shared", "--no-checkout", o.repoDir, dir],
      o.repoDir,
      gitTimeout,
      env,
    );
    await buildGit(["checkout", "--quiet", "--detach", commit], dir, gitTimeout, env);
    return await fn(dir, env, scratch);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

/** Checks `commit` out into a throwaway clone and runs the commands there, stopping at the first failure. */
function runAt(
  o: Pick<AnalyzeOptions, "repoDir" | "env" | "timeoutMs">,
  commit: string,
  commands: readonly string[],
): Promise<CommandResult> {
  return inClone(o, commit, async (dir, env) => {
    for (const [i, command] of commands.entries()) {
      const r = await runCommand(command, dir, o.timeoutMs, env);
      if (!r.ok) return { ...r, command: i };
    }
    return { ok: true };
  });
}

/** Runs one command in its own process group, so a timeout stops everything it started. */
export function runCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], {
      cwd,
      env,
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
        ...(code !== null && !timedOut ? { exitCode: code } : {}),
        ...(timedOut ? { timedOut: true as const } : {}),
      });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, failure: `\`${command}\` could not start: ${err.message}` });
    });
  });
}

/** How a pull request did on the base as it is now (the landing queue's check before it merges). */
export type LandCheck =
  | { ok: true }
  | { ok: false; step: "build" | "test" | "merge"; exitCode?: number; failure: string };

/**
 * The landing queue's check: `head` merged onto `baseCommit` (a dangling commit), then the build and test commands
 * on it, stopping at the first failure. Without commands it only checks that the pull request still merges.
 */
export async function landCheck(
  o: Pick<AnalyzeOptions, "repoDir" | "env" | "timeoutMs">,
  baseCommit: string,
  head: string,
  commands: { build?: string | undefined; test?: string | undefined },
): Promise<LandCheck> {
  const commit = await mergeCommit(o.repoDir, baseCommit, head);
  if (!commit) return { ok: false, step: "merge", failure: "It doesn't merge cleanly onto the base branch." };
  const steps = (["build", "test"] as const).filter((s) => commands[s]);
  if (!steps.length) return { ok: true };
  const r = await runAt(
    o,
    commit,
    steps.map((s) => commands[s]!),
  );
  if (r.ok) return r;
  return {
    ok: false,
    step: steps[r.command ?? 0]!,
    failure: r.failure,
    ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
  };
}
