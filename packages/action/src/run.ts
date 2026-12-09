// The Action's flow. pull_request: check this pull request against the other open ones into the same base and
// report (comment, check run, summary, exit code by fail-on). push to a base branch: re-check its open pull
// requests and edit their comments only when the result changed. Lanekeeper's own failures never fail the job.
import { appendFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { type ChangeContext, createChangeContext, repoSurface } from "@lanekeeper/analysis";
import { gitLine, runGit } from "@lanekeeper/analysis/git";
import { loadConfig, parseConfigText, parsePolicyText } from "@lanekeeper/daemon";
import type { LanekeeperConfig } from "@lanekeeper/protocol";
import { crossRepoClashes, rulesConfigFrom } from "@lanekeeper/rules";
import { evaluateCi, mergePolicies, type Policy, parsePolicy } from "@lanekeeper/rules/policy";
import { parse as parseYaml } from "yaml";
import { type Analysis, analyze, laneOf } from "./analyze.ts";
import { fetchConsumers, oidcToken, orgPolicyYaml, reportToCloud, uploadSurface } from "./cloud.ts";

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
import { onLand } from "./land.ts";
import { onRepair } from "./repair.ts";
import {
  checkRun,
  code,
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
    if (inputs.mode === "land") return await land(ctx, inputs, gh, write, env, deps);
    if (inputs.mode === "repair") {
      if (ctx.pull) return await repair(ctx, ctx.pull, inputs, gh, now, write, env, deps);
      write(`::notice::Lanekeeper repair runs on pull_request events; nothing to do for "${ctx.eventName}".`);
      return 0;
    }
    if (ctx.pull) return await onPullRequest(ctx, ctx.pull, inputs, gh, now, write, env, deps.fetch);
    if (ctx.pushedBranch) return await onPush(ctx, ctx.pushedBranch, inputs, gh, now, write, deps.fetch);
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

const POLICY_PATH = ".lanekeeper/policy.yml";

/**
 * Where the config file is: a path inside the repository (read from the base commit), or a file outside it that
 * the workflow provides (read from disk).
 */
function configPath(ctx: Context, inputs: Inputs): { repoPath: string } | { diskPath: string } {
  if (!inputs.config) return { repoPath: ".lanekeeper/config.yml" };
  const abs = resolve(ctx.workspace, inputs.config);
  const rel = relative(ctx.workspace, abs);
  return rel.startsWith("..") || isAbsolute(rel) ? { diskPath: abs } : { repoPath: rel.split(sep).join("/") };
}

/** A file as `commit` has it; null when it has none. */
async function fileAt(dir: string, commit: string, path: string): Promise<string | null> {
  const spec = `${commit}:${path}`;
  const exists = await runGit(["cat-file", "-e", spec], { cwd: dir, okCodes: [0, 1, 128] });
  if (exists.exitCode !== 0) return null;
  return (await runGit(["cat-file", "blob", spec], { cwd: dir })).stdout;
}

/**
 * The config and repository policy as the base branch has them: never the pull request's own copy, which could
 * otherwise ignore every file or switch rules off to pass its own check. Changes to them apply once merged.
 */
async function baseSettings(
  ctx: Context,
  inputs: Inputs,
  baseCommit: string,
  write: (l: string) => void,
): Promise<{ config: LanekeeperConfig; policy: Policy; files: string[] }> {
  const where = configPath(ctx, inputs);
  const { config, error } =
    "diskPath" in where
      ? loadConfig(ctx.workspace, where.diskPath)
      : parseConfigText(await fileAt(ctx.workspace, baseCommit, where.repoPath));
  if (error) write(`::warning::Invalid Lanekeeper config, using defaults: ${error}`);
  const { policy, error: policyError } = parsePolicyText(
    await fileAt(ctx.workspace, baseCommit, POLICY_PATH),
  );
  if (policyError) write(`::warning::Invalid repository policy, not enforced: ${policyError}`);
  return {
    config,
    policy,
    files: ["repoPath" in where ? where.repoPath : null, POLICY_PATH].filter((f) => f !== null),
  };
}

/** The Lanekeeper settings files this pull request changes (they take effect once it merges). */
async function changedSettings(
  dir: string,
  baseCommit: string,
  head: string,
  files: string[],
  write: (l: string) => void,
): Promise<string[]> {
  try {
    const r = await runGit(["diff", "--name-only", `${baseCommit}...${head}`, "--", ...files], { cwd: dir });
    return r.stdout.split("\n").filter(Boolean);
  } catch (err) {
    write(`Could not tell whether ${head.slice(0, 7)} changes the Lanekeeper settings: ${String(err)}`);
    return [];
  }
}

/** The team server to report to, or null (with a notice when only half of it is configured). */
async function cloudLink(
  ctx: Context,
  pull: Pull | null,
  inputs: Inputs,
  write: (l: string) => void,
  notes: string[],
  fetchImpl?: typeof fetch,
): Promise<{ apiBase: string; token: string; remote: string } | null> {
  const remote = `${ctx.serverUrl}/${ctx.repository}`;
  if (inputs.cloudToken && inputs.cloudApiUrl)
    return { apiBase: inputs.cloudApiUrl, token: inputs.cloudToken, remote };
  // No stored token: sign in with the run's GitHub OIDC token when the workflow names its org (ADR 0038).
  if (!inputs.cloudToken && inputs.cloudOrg && inputs.cloudApiUrl && (!pull || pull.sameRepo)) {
    const token = await oidcToken({
      apiBase: inputs.cloudApiUrl,
      org: inputs.cloudOrg,
      write,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
    return token ? { apiBase: inputs.cloudApiUrl, token, remote } : null;
  }
  if (inputs.cloudToken)
    write(
      "::notice::Lanekeeper: cloud-token is set but cloud-api-url is empty, so nothing is sent to a team server (there is no hosted Lanekeeper service yet; set cloud-api-url to your own server).",
    );
  else if (inputs.cloudApiUrl && pull && !pull.sameRepo) {
    const text =
      "This pull request comes from a fork, which gets no secrets and no OIDC token: the organization policy was not checked and nothing was reported to the team server.";
    write(`::notice::Lanekeeper: ${text}`);
    notes.push(text);
  }
  return null;
}

/** `mode: repair`: the repair job for this pull request, checked against the other open ones into its base. */
async function repair(
  ctx: Context,
  pull: Pull,
  inputs: Inputs,
  gh: GitHub,
  now: string,
  write: (l: string) => void,
  env: NodeJS.ProcessEnv,
  deps: RunDeps,
): Promise<number> {
  const open = (await gh.openPulls(pull.baseRef)).filter(
    (p) => p.number !== pull.number && (inputs.includeDrafts || !p.draft),
  );
  const { baseCommit, present } = await prepareGit(ctx.workspace, pull.baseRef, [pull, ...open], write);
  if (!present.some((p) => p.number === pull.number)) throw new Error(`head of #${pull.number} is missing`);
  const { config, policy } = await baseSettings(ctx, inputs, baseCommit, write);
  const cloud = await cloudLink(ctx, pull, inputs, write, [], deps.fetch);
  const orgYaml = cloud
    ? await orgPolicyYaml({ ...cloud, write, ...(deps.fetch ? { fetch: deps.fetch } : {}) })
    : null;
  const orgPolicy = orgYaml ? parseOrgPolicy(orgYaml, write) : null;
  return onRepair({
    ctx,
    inputs,
    gh,
    pull,
    others: present.filter((p) => p.number !== pull.number),
    baseCommit,
    config,
    policy: mergePolicies(orgPolicy, policy),
    commands: {
      build: inputs.buildCommand ?? config.ci.buildCommand,
      test: inputs.testCommand ?? config.ci.testCommand,
    },
    now,
    write,
    env,
  });
}

/** `mode: land`: the landing queue on whatever event started the run (label, review, schedule, push, dispatch). */
async function land(
  ctx: Context,
  inputs: Inputs,
  gh: GitHub,
  write: (l: string) => void,
  env: NodeJS.ProcessEnv,
  deps: RunDeps,
): Promise<number> {
  const cloud = await cloudLink(ctx, null, inputs, write, [], deps.fetch);
  return onLand({
    ctx,
    inputs,
    gh,
    cloud: cloud ? { ...cloud, ...(deps.fetch ? { fetch: deps.fetch } : {}) } : null,
    now: () => deps.now?.() ?? new Date().toISOString(),
    write,
    env,
    prepare: (base, pulls) => prepareGit(ctx.workspace, base, pulls, write),
    settings: async (baseCommit) => {
      const { config, policy } = await baseSettings(ctx, inputs, baseCommit, write);
      const orgYaml = cloud
        ? await orgPolicyYaml({ ...cloud, write, ...(deps.fetch ? { fetch: deps.fetch } : {}) })
        : null;
      const orgPolicy = orgYaml ? parseOrgPolicy(orgYaml, write) : null;
      return {
        config,
        policy: mergePolicies(orgPolicy, policy),
        commands: {
          build: inputs.buildCommand ?? config.ci.buildCommand,
          test: inputs.testCommand ?? config.ci.testCommand,
        },
      };
    },
  });
}

const TIER_RANK = { contained: 0, coordinated: 1, needs_human: 2 } as const;

/** Whether `fail-on-triage` fails the job for this pull request's blast radius (no triage, no failure). */
function triageFails(a: Analysis, level: Inputs["failOnTriage"]): boolean {
  return level !== "never" && a.triage !== undefined && TIER_RANK[a.triage.tier] >= TIER_RANK[level];
}

async function onPullRequest(
  ctx: Context,
  pull: Pull,
  inputs: Inputs,
  gh: GitHub,
  now: string,
  write: (l: string) => void,
  env: NodeJS.ProcessEnv,
  fetchImpl?: typeof fetch,
): Promise<number> {
  const open = (await gh.openPulls(pull.baseRef)).filter(
    (p) => p.number !== pull.number && (inputs.includeDrafts || !p.draft),
  );
  const { baseCommit, present } = await prepareGit(ctx.workspace, pull.baseRef, [pull, ...open], write);
  if (!present.some((p) => p.number === pull.number)) throw new Error(`head of #${pull.number} is missing`);
  const { config: cfg, policy, files } = await baseSettings(ctx, inputs, baseCommit, write);
  const notes: string[] = [];
  const changed = await changedSettings(ctx.workspace, baseCommit, pull.headSha, files, write);
  if (changed.length) {
    const text = `This pull request changes ${changed.map((f) => code(f)).join(" and ")}; it was checked with the base branch's version, and the change applies once it merges.`;
    write(`::notice::Lanekeeper: ${text}`);
    notes.push(text);
  }
  const cloud = await cloudLink(ctx, pull, inputs, write, notes, fetchImpl);
  // A `ci.requireCombinedCheck` policy fails the job if no combined check can run (PLAN.md §23).
  // With a cloud token, the organization's rules come first (as on developers' machines).
  const orgYaml = cloud
    ? await orgPolicyYaml({ ...cloud, write, ...(fetchImpl ? { fetch: fetchImpl } : {}) })
    : null;
  const orgPolicy = orgYaml ? parseOrgPolicy(orgYaml, write) : null;
  const ciPolicy = evaluateCi(mergePolicies(orgPolicy, policy));
  const hasCombined = Boolean(
    (inputs.buildCommand ?? cfg.ci.buildCommand) || (inputs.testCommand ?? cfg.ci.testCommand),
  );
  if (ciPolicy.requireCombinedCheck && !hasCombined) {
    write(
      `::error::Repository policy (${ciPolicy.rules.join(", ")}) requires a combined check, but no build-command or test-command is configured.`,
    );
    return 1;
  }
  const others = present.filter((p) => p.number !== pull.number);
  // One base index for the analysis and, with a team server, the repository's public surface (R11).
  const context = await createChangeContext(ctx.workspace, baseCommit, cfg);
  const analysed = await analyze({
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
    env,
    policy: mergePolicies(orgPolicy, policy),
    context,
  });
  const a = cloud
    ? await withCrossRepo(analysed, pull, cfg, context, now, {
        ...cloud,
        write,
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      })
    : analysed;
  await report(ctx, pull, a, others.length, inputs, gh, write, { cloud, notes, fetchImpl });
  return shouldFail(a, inputs.failOn) || triageFails(a, inputs.failOnTriage) ? 1 : 0;
}

/**
 * Adds R11 (ADR 0037) to a pull request's analysis: its change against the org's other repositories that use what
 * this one builds, with each consumer named in the labels. In hashed sync the server's names are team-key tokens the
 * Action can't produce, so it leaves R11 to developers' machines and the room.
 */
export async function withCrossRepo(
  a: Analysis,
  pull: Pull,
  cfg: LanekeeperConfig,
  context: ChangeContext,
  now: string,
  link: Parameters<typeof fetchConsumers>[0],
): Promise<Analysis> {
  if (cfg.sync.hashedSymbols) return a;
  const consumers = await fetchConsumers(link);
  if (!consumers?.length) return a;
  const { produces } = await repoSurface(context);
  const mine = a.changeSets.filter((cs) => cs.laneId === laneOf(pull.number));
  const r11 = crossRepoClashes(mine, { produces, consumers }, rulesConfigFrom(cfg), { now });
  if (!r11.length) return a;
  return {
    ...a,
    clashes: [...a.clashes, ...r11],
    labels: { ...a.labels, ...Object.fromEntries(consumers.map((c) => [`repo:${c.repoId}`, c.displayName])) },
  };
}

async function report(
  ctx: Context,
  pull: Pull,
  a: Analysis,
  checked: number,
  inputs: Inputs,
  gh: GitHub,
  write: (l: string) => void,
  opts: {
    cloud: { apiBase: string; token: string; remote: string } | null;
    notes: string[];
    fetchImpl?: typeof fetch | undefined;
  },
): Promise<void> {
  const body = commentBody(a, pull, checked, {
    notes: opts.notes,
    ...(a.triage ? { triage: a.triage } : {}),
  });
  if (inputs.mode !== "check") {
    try {
      const existing = await gh.findComment(pull.number, MARKER);
      write(`PR comment: ${await gh.writeComment(pull.number, existing, body)}`);
    } catch (err) {
      write(`::warning::Could not comment on #${pull.number} (needs pull-requests: write): ${String(err)}`);
    }
  }
  if (inputs.mode !== "comment") {
    const run = checkRun(a, pull, body, inputs.failOn, triageFails(a, inputs.failOnTriage));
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
    const outputs = {
      verdict: verdictOf(a),
      clashes: String(a.clashes.length),
      state: stateOf(a, a.triage),
      "triage-tier": a.triage?.tier ?? "none",
    };
    appendFileSync(
      ctx.output,
      Object.entries(outputs)
        .map(([k, v]) => `${k}=${v}\n`)
        .join(""),
    );
  }
  if (opts.cloud)
    await reportToCloud({
      ...opts.cloud,
      pull,
      analysis: a,
      write,
      ...(opts.fetchImpl ? { fetch: opts.fetchImpl } : {}),
    });
}

async function onPush(
  ctx: Context,
  branch: string,
  inputs: Inputs,
  gh: GitHub,
  now: string,
  write: (l: string) => void,
  fetchImpl?: typeof fetch,
): Promise<number> {
  // A push to the default branch moves the base other repositories compare with (ADR 0037): with a cloud token, its
  // surface goes to the team service, in every mode.
  const cloud =
    branch === ctx.defaultBranch ? await cloudLink(ctx, null, inputs, write, [], fetchImpl) : null;
  if (cloud) {
    const commit = ctx.pushedCommit ?? (await gitLine(["rev-parse", "HEAD"], { cwd: ctx.workspace }));
    const { config } = await baseSettings(ctx, inputs, commit, write);
    await uploadSurface({
      ...cloud,
      write,
      repoDir: ctx.workspace,
      commit,
      config,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
  }
  // A push only updates comments, so a check-only setup has nothing to do.
  if (inputs.mode === "check") return 0;
  const open = (await gh.openPulls(branch)).filter((p) => inputs.includeDrafts || !p.draft);
  if (open.length === 0) return 0;
  const { baseCommit, present } = await prepareGit(ctx.workspace, branch, open, write);
  const { config: cfg } = await baseSettings(ctx, inputs, baseCommit, write);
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
    const changed = existing
      ? stateInComment(existing.body) !== stateOf(a, a.triage)
      : verdictOf(a) !== "safe";
    if (!changed) continue;
    try {
      const dropped = existing ? hasBuildResults(existing.body) : false;
      await gh.writeComment(
        pull.number,
        existing,
        commentBody(a, pull, present.length - 1, {
          droppedBuilds: dropped,
          ...(a.triage ? { triage: a.triage } : {}),
        }),
      );
      write(`#${pull.number}: ${verdictOf(a)} (comment updated)`);
    } catch (err) {
      write(`::warning::Could not comment on #${pull.number}: ${String(err)}`);
    }
  }
  return 0;
}
