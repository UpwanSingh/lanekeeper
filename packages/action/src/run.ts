// The Action's flow. pull_request: check this pull request against the other open ones into the same base and
// report (comment, check run, summary, exit code by fail-on). push to a base branch: re-check its open pull
// requests and edit their comments only when the result changed. Lanekeeper's own failures never fail the job.
import { appendFileSync } from "node:fs";
import { createChangeContext } from "@lanekeeper/analysis";
import { gitLine, runGit } from "@lanekeeper/analysis/git";
import { loadConfig, loadPolicy } from "@lanekeeper/daemon";
import { evaluateCi, mergePolicies, type Policy, parsePolicy } from "@lanekeeper/rules/policy";
import { parse as parseYaml } from "yaml";
import { type Analysis, analyze } from "./analyze.ts";
import { orgPolicyYaml, reportToCloud } from "./cloud.ts";

/** The organization's policy YAML as a Policy; an invalid one enforces nothing and says so (as on machines). */
function parseOrgPolicy(yaml: string, write: (l: string) => void): Policy | null {
  try {
    const { policy, error } = parsePolicy(parseYaml(yaml) ?? {});
    if (!error) return policy;
    write(`::warning::Lanekeeper: the organization policy is invalid and not enforced: ${error}`);
  } catch (err) {
    write(`::warning::Lanekeeper: the organization policy isn't valid YAML: ${String(err)}`);
  }
  return null;
}

import { GitHub, GitHubError } from "./github.ts";
import { type Context, type Inputs, type Pull, readContext, readInputs } from "./inputs.ts";
import {
  checkRun,
  commentBody,
  hasBuildResults,
  MARKER,
  shouldFail,
  stateInComment,
  stateOf,
  verdictOf,
  workflowAnnotations,
} from "./report.ts";

export interface RunDeps {
  fetch?: typeof fetch;
  /** Where log lines and workflow commands go (stdout in Actions). */
  write?: (line: string) => void;
  now?: () => string;
}

/** Runs the Action; resolves to the process exit code. */
export async function run(env: NodeJS.ProcessEnv = process.env, deps: RunDeps = {}): Promise<number> {
  const write = deps.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  try {
    const inputs = readInputs(env);
    const ctx = readContext(env);
    const gh = new GitHub({
      apiUrl: ctx.apiUrl,
      token: inputs.token,
      repository: ctx.repository,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
    const now = deps.now?.() ?? new Date().toISOString();
    if (ctx.pull) return await onPullRequest(ctx, ctx.pull, inputs, gh, now, write, deps.fetch);
    if (ctx.pushedBranch) return await onPush(ctx, ctx.pushedBranch, inputs, gh, now, write);
    write(`::notice::Lanekeeper runs on pull_request and push events; nothing to do for "${ctx.eventName}".`);
    return 0;
  } catch (err) {
    // Fail open: an internal error is reported, never turned into a failed check.
    write(`::warning::Lanekeeper could not run: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
}

/** Network git calls can take minutes on a large repository; the default 10 s is for local reads. */
const FETCH_TIMEOUT_MS = 15 * 60_000;

/** Full history for merge bases, the current base tip, and every head we compare against. */
async function prepareGit(dir: string, base: string, pulls: readonly Pull[], write: (l: string) => void) {
  const fetch = (args: string[]) =>
    runGit(["fetch", "--no-tags", "--quiet", ...args], { cwd: dir, timeoutMs: FETCH_TIMEOUT_MS });
  if ((await gitLine(["rev-parse", "--is-shallow-repository"], { cwd: dir })) === "true")
    await fetch(["--unshallow", "origin"]);
  await fetch(["origin", `refs/heads/${base}`]);
  const baseCommit = await gitLine(["rev-parse", "FETCH_HEAD^{commit}"], { cwd: dir });
  // Pull heads are fetched without creating refs (they land in FETCH_HEAD): all at once, and one by one when
  // that fails, so one bad ref doesn't lose the others.
  const missing = (p: Pull) =>
    runGit(["cat-file", "-e", `${p.headSha}^{commit}`], { cwd: dir, okCodes: [0, 1, 128] }).then(
      (r) => r.exitCode !== 0,
    );
  const refs = (list: readonly Pull[]) => list.map((p) => `refs/pull/${p.number}/head`);
  const absent = await Promise.all(pulls.map(missing));
  const need = pulls.filter((_, i) => absent[i]);
  if (need.length) {
    await fetch(["origin", ...refs(need)]).catch(async (err: unknown) => {
      write(`::warning::Fetching pull request heads failed, retrying one by one: ${String(err)}`);
      for (const p of need)
        await fetch(["origin", ...refs([p])]).catch((e: unknown) =>
          write(`Fetching #${p.number}: ${String(e)}`),
        );
    });
  }
  const stillMissing = new Set(
    (await Promise.all(need.map(async (p) => ((await missing(p)) ? p : null)))).filter((p) => p !== null),
  );
  for (const p of stillMissing)
    write(`::warning::Skipping #${p.number}: its head ${p.headSha.slice(0, 7)} could not be fetched.`);
  return { baseCommit, present: pulls.filter((p) => !stillMissing.has(p)) };
}

function config(ctx: Context, inputs: Inputs, write: (l: string) => void) {
  const { config, error } = loadConfig(ctx.workspace, inputs.config);
  if (error) write(`::warning::Invalid Lanekeeper config, using defaults: ${error}`);
  return config;
}

async function onPullRequest(
  ctx: Context,
  pull: Pull,
  inputs: Inputs,
  gh: GitHub,
  now: string,
  write: (l: string) => void,
  fetchImpl?: typeof fetch,
): Promise<number> {
  const cfg = config(ctx, inputs, write);
  // A `ci.requireCombinedCheck` policy fails the job if no combined check can run (PLAN.md §23).
  // With a cloud token, the organization's rules come first (as on developers' machines).
  const orgYaml = inputs.cloudToken
    ? await orgPolicyYaml({
        apiBase: inputs.cloudApiUrl,
        token: inputs.cloudToken,
        remote: `${ctx.serverUrl}/${ctx.repository}`,
        write,
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      })
    : null;
  const orgPolicy = orgYaml ? parseOrgPolicy(orgYaml, write) : null;
  const ciPolicy = evaluateCi(mergePolicies(orgPolicy, loadPolicy(ctx.workspace).policy));
  const hasCombined = Boolean(
    (inputs.buildCommand ?? cfg.ci.buildCommand) || (inputs.testCommand ?? cfg.ci.testCommand),
  );
  if (ciPolicy.requireCombinedCheck && !hasCombined) {
    write(
      `::error::Repository policy (${ciPolicy.rules.join(", ")}) requires a combined check, but no build-command or test-command is configured.`,
    );
    return 1;
  }
  const open = (await gh.openPulls(pull.baseRef)).filter(
    (p) => p.number !== pull.number && (inputs.includeDrafts || !p.draft),
  );
  const { baseCommit, present } = await prepareGit(ctx.workspace, pull.baseRef, [pull, ...open], write);
  if (!present.some((p) => p.number === pull.number)) throw new Error(`head of #${pull.number} is missing`);
  const others = present.filter((p) => p.number !== pull.number);
  const a = await analyze({
    repoDir: ctx.workspace,
    baseCommit,
    pull,
    others,
    config: cfg,
    maxPairs: inputs.maxPairs ?? cfg.ci.maxPairs,
    buildCommand: inputs.buildCommand ?? cfg.ci.buildCommand,
    testCommand: inputs.testCommand ?? cfg.ci.testCommand,
    timeoutMs: inputs.commandTimeoutMinutes * 60_000,
    now,
    log: (m) => write(m),
  });
  await report(ctx, pull, a, others.length, inputs, gh, write, fetchImpl);
  return shouldFail(a, inputs.failOn) ? 1 : 0;
}

async function report(
  ctx: Context,
  pull: Pull,
  a: Analysis,
  checked: number,
  inputs: Inputs,
  gh: GitHub,
  write: (l: string) => void,
  fetchImpl?: typeof fetch,
): Promise<void> {
  const body = commentBody(a, pull, checked);
  if (inputs.mode !== "check") {
    try {
      const existing = await gh.findComment(pull.number, MARKER);
      write(`PR comment: ${await gh.writeComment(pull.number, existing, body)}`);
    } catch (err) {
      write(`::warning::Could not comment on #${pull.number} (needs pull-requests: write): ${String(err)}`);
    }
  }
  if (inputs.mode !== "comment") {
    const run = checkRun(a, pull, body, inputs.failOn);
    try {
      await gh.createCheckRun(run);
    } catch (err) {
      // Pull requests from forks get a read-only token: annotate through the log instead.
      if (!(err instanceof GitHubError) || (err.status !== 403 && err.status !== 404)) throw err;
      write(`::notice::No check run (the token can't create one); annotating the job instead.`);
      for (const line of workflowAnnotations(run.annotations)) write(line);
    }
  }
  if (ctx.stepSummary) appendFileSync(ctx.stepSummary, `${body.replace(MARKER, "")}\n`);
  if (ctx.output) {
    const outputs = { verdict: verdictOf(a), clashes: String(a.clashes.length), state: stateOf(a) };
    appendFileSync(
      ctx.output,
      Object.entries(outputs)
        .map(([k, v]) => `${k}=${v}\n`)
        .join(""),
    );
  }
  if (inputs.cloudToken)
    await reportToCloud({
      apiBase: inputs.cloudApiUrl,
      token: inputs.cloudToken,
      remote: `${ctx.serverUrl}/${ctx.repository}`,
      pull,
      analysis: a,
      write,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
}

async function onPush(
  ctx: Context,
  branch: string,
  inputs: Inputs,
  gh: GitHub,
  now: string,
  write: (l: string) => void,
): Promise<number> {
  // A push only updates comments, so a check-only setup has nothing to do.
  if (inputs.mode === "check") return 0;
  const cfg = config(ctx, inputs, write);
  const open = (await gh.openPulls(branch)).filter((p) => inputs.includeDrafts || !p.draft);
  if (open.length === 0) return 0;
  const { baseCommit, present } = await prepareGit(ctx.workspace, branch, open, write);
  const context = await createChangeContext(ctx.workspace, baseCommit, cfg);
  for (const pull of present) {
    // No combined builds here: one push would otherwise build every pair of open pull requests.
    const a = await analyze({
      repoDir: ctx.workspace,
      baseCommit,
      pull,
      others: present.filter((p) => p.number !== pull.number),
      config: cfg,
      maxPairs: 0,
      timeoutMs: 0,
      now,
      log: (m) => write(m),
      context,
    });
    // The fingerprint leaves out combined builds (a push doesn't run them), so a comment that carries build
    // results is only rewritten when the analysis itself changed.
    const existing = await gh.findComment(pull.number, MARKER);
    const changed = existing ? stateInComment(existing.body) !== stateOf(a) : verdictOf(a) !== "safe";
    if (!changed) continue;
    try {
      const dropped = existing ? hasBuildResults(existing.body) : false;
      await gh.writeComment(
        pull.number,
        existing,
        commentBody(a, pull, present.length - 1, { droppedBuilds: dropped }),
      );
      write(`#${pull.number}: ${verdictOf(a)} (comment updated)`);
    } catch (err) {
      write(`::warning::Could not comment on #${pull.number}: ${String(err)}`);
    }
  }
  return 0;
}
