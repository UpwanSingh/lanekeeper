// The repair job (M17, PLAN-V3 F3, ADR 0033), run by `mode: repair` on a pull request. When the pull request adds
// uses of an API another open pull request breaks (R2/R3/R6, this one adapting), Lanekeeper writes the repair briefs,
// runs the project's own agent headless on them in a throwaway clone, and then checks the agent's change itself: the
// clashes must no longer break a use, nothing new may clash, and the build and tests must pass on the base as it is
// now. Only then is the fix pushed to the pull request's branch. Anything else (a wrong fix, a timeout, an agent
// error) pushes nothing, and a comment tells a person. Forks never get here: their code would run next to secrets.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ChangeContext, createChangeContext } from "@lanekeeper/analysis";
import { gitLine, mergeCommit, runGit } from "@lanekeeper/analysis/git";
import {
  type Clash,
  type LanekeeperConfig,
  REPAIR_OUTCOME_TEXT,
  type RepairBrief,
  type RepairOutcome,
  repairPrompt,
} from "@lanekeeper/protocol";
import { clashUses, repairBrief } from "@lanekeeper/rules";
import type { Policy } from "@lanekeeper/rules/policy";
import { type Analysis, analyze, buildGit, inClone, landCheck, laneOf, runCommand } from "./analyze.ts";
import type { GitHub } from "./github.ts";
import type { Context, Inputs, Pull } from "./inputs.ts";
import { cell, code } from "./report.ts";

/** Marks the repair job's own comment on a pull request. */
export const REPAIR_MARKER = "<!-- lanekeeper:repair -->";
const REPAIRABLE = new Set(["R2", "R3", "R6"]);
/** The branch the fix is made on inside the clone, fetched from there into the workspace. */
const FIX_REF = "refs/heads/lanekeeper-repair";

export interface RepairOptions {
  ctx: Context;
  inputs: Inputs;
  gh: GitHub;
  pull: Pull;
  /** The other open pull requests into the same base whose heads are present. */
  others: readonly Pull[];
  baseCommit: string;
  config: LanekeeperConfig;
  policy: Policy;
  commands: { build?: string | undefined; test?: string | undefined };
  now: string;
  write: (line: string) => void;
  env: NodeJS.ProcessEnv;
}

/** What the agent left: a commit to check, or why there is none. */
type AgentResult =
  | { commit: string }
  | {
      outcome: Extract<RepairOutcome["outcome"], "timed_out" | "agent_failed" | "no_change">;
      exitCode?: number;
    };

/** Runs the repair job for one pull request; resolves to 0 (Lanekeeper's problems never fail the job). */
export async function onRepair(o: RepairOptions): Promise<number> {
  const { inputs, pull, write } = o;
  if (!pull.sameRepo) {
    write(
      "::notice::Lanekeeper repair doesn't run on pull requests from forks: the agent would run their code next to its secrets.",
    );
    return 0;
  }
  if (!inputs.repairCommand) {
    write(
      "::notice::Lanekeeper repair needs repair-command: the command that runs your agent headless on the prompt.",
    );
    return 0;
  }
  const context = await createChangeContext(o.ctx.workspace, o.baseCommit, o.config);
  const before = await analyzeAt(o, pull.headSha, context);
  const lane = laneOf(pull.number);
  const targets = before.clashes.filter((c) => REPAIRABLE.has(c.rule) && c.lanes[1] === lane);
  const briefs = targets
    .map((c) =>
      repairBrief(c, before.changeSets, { now: o.now, baseCommit: o.baseCommit, party: partyOf(o) }),
    )
    .filter((b): b is RepairBrief => b !== null);
  if (briefs.length === 0) {
    write(`Nothing to repair: no clash breaks the uses #${pull.number} adds.`);
    return 0;
  }
  write(`Repairing #${pull.number}: ${briefs.length} clash${briefs.length === 1 ? "" : "es"} for the agent.`);
  const agent = await runAgent(o, briefs.map((b) => repairPrompt(b)).join("\n\n---\n\n"));
  const { outcome, built } =
    "commit" in agent
      ? await verify(o, context, before, briefs, agent.commit)
      : {
          outcome: {
            clashId: briefs[0]!.clashId,
            outcome: agent.outcome,
            ...(agent.exitCode !== undefined ? { exitCode: agent.exitCode } : {}),
          } satisfies RepairOutcome,
          built: null,
        };
  let pushed: string | null = null;
  if (outcome.outcome === "resolved" && "commit" in agent && inputs.repairPush)
    pushed = await push(o, agent.commit);
  await report(o, briefs, outcome, pushed, built);
  return 0;
}

function analyzeAt(o: RepairOptions, headSha: string, context: ChangeContext): Promise<Analysis> {
  return analyze({
    repoDir: o.ctx.workspace,
    baseCommit: o.baseCommit,
    pull: { ...o.pull, headSha },
    others: o.others,
    config: o.config,
    maxPairs: 0,
    timeoutMs: 0,
    now: o.now,
    log: o.write,
    context,
    policy: o.policy,
  });
}

/** How the brief shows a pull request: its number and title. */
function partyOf(o: RepairOptions) {
  const titles = new Map([o.pull, ...o.others].map((p) => [laneOf(p.number), p]));
  return (laneId: string) => {
    const p = titles.get(laneId);
    return p
      ? { kind: "pr" as const, id: String(p.number), label: `#${p.number} ${p.title}` }
      : { kind: "lane" as const, id: laneId };
  };
}

/**
 * The agent's run in a throwaway clone at the pull request's head: the prompt in a file outside the checkout, only
 * the variables `repair-env` names on top of the build environment (never the job's token), and a time limit.
 * Whatever it changed (committed or not) becomes one commit, fetched into the workspace to be checked.
 */
function runAgent(o: RepairOptions, prompt: string): Promise<AgentResult> {
  const timeoutMs = o.inputs.repairTimeoutMinutes * 60_000;
  return inClone(
    { repoDir: o.ctx.workspace, env: o.env, timeoutMs },
    o.pull.headSha,
    async (dir, env, scratch) => {
      const promptFile = join(scratch, "repair-prompt.md");
      writeFileSync(promptFile, `${prompt}\n`);
      const passed = Object.fromEntries(
        o.inputs.repairEnv.flatMap((name) => (o.env[name] === undefined ? [] : [[name, o.env[name]]])),
      );
      const r = await runCommand(o.inputs.repairCommand!, dir, timeoutMs, {
        ...env,
        ...passed,
        LANEKEEPER_REPAIR_PROMPT_FILE: promptFile,
      });
      if (!r.ok) {
        o.write(
          `::warning::Lanekeeper repair: the agent ${r.timedOut ? "ran out of time" : `failed: ${r.failure}`}`,
        );
        return r.timedOut
          ? { outcome: "timed_out" }
          : {
              outcome: "agent_failed",
              ...(r.exitCode !== undefined && r.exitCode <= 255 ? { exitCode: r.exitCode } : {}),
            };
      }
      const git = (args: string[]) => buildGit(args, dir, timeoutMs, env);
      await git(["add", "-A"]);
      const dirty = (await runGit(["status", "--porcelain"], { cwd: dir })).stdout.trim() !== "";
      if (dirty)
        await git([
          "-c",
          "user.name=Lanekeeper",
          "-c",
          "user.email=repair@lanekeeper.dev",
          "commit",
          "--quiet",
          "--no-verify",
          "-m",
          `Lanekeeper repair: update #${o.pull.number} for the API changes it uses`,
        ]);
      const head = await gitLine(["rev-parse", "HEAD"], { cwd: dir });
      if (head === o.pull.headSha) return { outcome: "no_change" };
      await git(["update-ref", FIX_REF, head]);
      await runGit(["fetch", "--no-tags", "--quiet", dir, FIX_REF], { cwd: o.ctx.workspace, timeoutMs });
      return { commit: await gitLine(["rev-parse", "FETCH_HEAD^{commit}"], { cwd: o.ctx.workspace }) };
    },
  );
}

/** The engine's verdict on the agent's commit, then the build and tests on the base as it is now. */
async function verify(
  o: RepairOptions,
  context: ChangeContext,
  before: Analysis,
  briefs: readonly RepairBrief[],
  commit: string,
): Promise<{ outcome: RepairOutcome; built: number[] | null }> {
  const after = await analyzeAt(o, commit, context);
  const done = (outcome: RepairOutcome, built: number[] | null = null) => ({ outcome, built });
  const clashId = briefs[0]!.clashId;
  const still = (b: RepairBrief) => after.clashes.find((c) => c.id === b.clashId);
  // R6 reports any use of a changed shape, so the engine can't tell a fitting use from a broken one: only the
  // project's build or tests (a type check) can confirm that fix. Without either it stays unconfirmed.
  const broken = briefs.filter((b) => {
    const c = still(b);
    return c !== undefined && b.rule !== "R6" && clashUses(c, after.changeSets) !== null;
  });
  const shapes = briefs.filter((b) => b.rule === "R6" && still(b) !== undefined);
  if (shapes.length && !o.commands.build && !o.commands.test) {
    o.write(
      "::notice::Lanekeeper repair: a changed shape (R6) is only confirmed by a build or test command, and none is set.",
    );
    return done({ clashId: shapes[0]!.clashId, outcome: "still_clashing" });
  }
  if (broken.length) return done({ clashId: broken[0]!.clashId, outcome: "still_clashing" });
  const known = new Set(before.clashes.map((c) => c.id));
  const fresh = after.clashes.filter((c: Clash) => !known.has(c.id)).map((c) => c.id);
  if (fresh.length) return done({ clashId, outcome: "new_clash", clashes: fresh.slice(0, 50) });
  const base = await withCauses(o, briefs);
  // What the fix was built with: the cause pull requests merged in, or null when no command ran.
  const built = o.commands.build || o.commands.test ? base.merged : null;
  const check = await landCheck(
    { repoDir: o.ctx.workspace, env: o.env, timeoutMs: o.inputs.commandTimeoutMinutes * 60_000 },
    base.tip,
    commit,
    o.commands,
  );
  if (check.ok) return done({ clashId, outcome: "resolved" }, built);
  // A fix that no longer merges onto the base can't be built there either.
  const step = check.step === "test" ? "test" : "build";
  o.write(`::warning::Lanekeeper repair: the fix fails on ${o.pull.baseRef} as it is now: ${check.failure}`);
  return done(
    {
      clashId,
      outcome: step === "test" ? "test_failed" : "build_failed",
      step,
      ...(check.exitCode !== undefined && check.exitCode >= 0 && check.exitCode <= 255
        ? { exitCode: check.exitCode }
        : {}),
    },
    built,
  );
}

/**
 * The base the fix is built on: the base branch with the pull requests it adapts to merged in (a dangling commit), as
 * they will be when it lands after them. A cause that doesn't merge is left out, and the job log says so.
 */
async function withCauses(
  o: RepairOptions,
  briefs: readonly RepairBrief[],
): Promise<{ tip: string; merged: number[] }> {
  let tip = o.baseCommit;
  const merged: number[] = [];
  const causes = new Set(briefs.filter((b) => b.cause.kind === "pr").map((b) => Number(b.cause.id)));
  for (const p of o.others.filter((x) => causes.has(x.number))) {
    const next = await mergeCommit(o.ctx.workspace, tip, p.headSha);
    if (next) {
      tip = next;
      merged.push(p.number);
    } else
      o.write(
        `Lanekeeper repair: #${p.number} doesn't merge onto ${o.pull.baseRef} cleanly; building the fix without it.`,
      );
  }
  return { tip, merged };
}

/** Pushes the verified fix onto the pull request's branch; null when GitHub refused (say, the branch moved). */
async function push(o: RepairOptions, commit: string): Promise<string | null> {
  try {
    await runGit(["push", "--quiet", "origin", `${commit}:refs/heads/${o.pull.headRef}`], {
      cwd: o.ctx.workspace,
      timeoutMs: 15 * 60_000,
    });
    o.write(`Pushed the repair to ${o.pull.headRef} (${commit.slice(0, 7)}).`);
    return commit;
  } catch (err) {
    o.write(
      `::warning::Lanekeeper repair: couldn't push the fix to ${o.pull.headRef}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** The pull request's repair comment, the job summary and the `repair-outcome` output. */
async function report(
  o: RepairOptions,
  briefs: readonly RepairBrief[],
  outcome: RepairOutcome,
  pushed: string | null,
  built: number[] | null,
): Promise<void> {
  const fixed = outcome.outcome === "resolved";
  // Only what was checked: the engine always; a build and tests only when a command ran, and on what.
  const withWhat = built?.length ? ` with ${built.map((n) => `#${n}`).join(", ")} merged in` : "";
  const checked = `Lanekeeper checked the clashes are gone and nothing new clashes${
    built
      ? `, and the build and tests pass on ${code(o.pull.baseRef)}${withWhat}`
      : " (no build or test command is set, so nothing was built)"
  }.`;
  const details = [
    ...(outcome.clashes?.length ? [`new clashes: ${outcome.clashes.join(", ")}`] : []),
    ...(outcome.step
      ? [`${outcome.step}${outcome.exitCode !== undefined ? ` exited ${outcome.exitCode}` : ""}`]
      : []),
  ];
  const lines = [
    REPAIR_MARKER,
    `**Lanekeeper repair: ${REPAIR_OUTCOME_TEXT[outcome.outcome]}${details.length ? ` (${details.join("; ")})` : ""}.**`,
    "",
    ...briefs.map(
      (b) =>
        // Names from pull request titles and symbols render as text, never as mentions, links or code.
        `- ${cell(b.symbol.id)} (${b.rule}, changed by ${cell(b.cause.label ?? b.cause.id)}): ${b.uses.length} use${b.uses.length === 1 ? "" : "s"} here`,
    ),
    "",
    fixed
      ? pushed
        ? `The fix is pushed to ${code(o.pull.headRef)} as ${pushed.slice(0, 7)}. ${checked}`
        : o.inputs.repairPush
          ? `${checked} The fix couldn't be pushed; see the job log.`
          : `${checked} It wasn't pushed (\`repair-push: false\`).`
      : "Nothing was pushed. A person needs to update these uses (`lk repair` shows the same facts locally).",
  ];
  const body = lines.join("\n");
  try {
    const existing = await o.gh.findComment(o.pull.number, REPAIR_MARKER);
    o.write(`#${o.pull.number} repair comment: ${await o.gh.writeComment(o.pull.number, existing, body)}`);
  } catch (err) {
    o.write(
      `::warning::Could not comment on #${o.pull.number}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (o.ctx.stepSummary) appendFileSync(o.ctx.stepSummary, `${body.replace(REPAIR_MARKER, "")}\n`);
  if (o.ctx.output) appendFileSync(o.ctx.output, `repair-outcome=${outcome.outcome}\n`);
}
