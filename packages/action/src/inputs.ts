// Everything the Action reads from its environment: inputs (INPUT_<NAME>), the workflow context (GITHUB_*) and
// the event payload. All of it is validated here; the rest of the Action works on these typed values.
import { readFileSync } from "node:fs";
import { z } from "zod";

/** `url` without trailing slashes (a loop, not a regex: linear on any input). */
export function trimSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

const optional = z
  .string()
  .optional()
  .transform((v) => (v?.trim() ? v.trim() : undefined));

export const InputsSchema = z.object({
  token: z.string().min(1, "the token input is empty (pass github.token)"),
  /** `land` runs the landing queue (M16, ADR 0032) instead of checking one pull request. */
  mode: z.enum(["comment", "check", "both", "land", "repair"]).default("both"),
  testCommand: optional,
  buildCommand: optional,
  /** Defaults to the config file's `ci.maxPairs` (6). */
  maxPairs: z.coerce.number().int().min(0).max(50).optional(),
  failOn: z.enum(["high", "warn", "never"]).default("high"),
  /** Fail the job on a blast radius at or above this tier (PLAN-V3 F1); off by default. */
  failOnTriage: z.enum(["needs_human", "coordinated", "never"]).default("never"),
  cloudToken: optional,
  /**
   * Lanekeeper API base for team reporting. No default: there is no hosted service yet, and a token must never go
   * to a server nobody configured. Without it, cloud reporting is skipped even when `cloud-token` is set.
   */
  cloudApiUrl: z.string().url().transform(trimSlashes).optional(),
  /** The Lanekeeper org to sign in to with the run's GitHub OIDC token instead of a cloud-token (ADR 0038). */
  cloudOrg: z
    .string()
    .regex(/^[a-z0-9]([a-z0-9-]{0,37}[a-z0-9])?$/)
    .optional(),
  config: optional,
  includeDrafts: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  /** Per command run (build or test) in the combined check. */
  commandTimeoutMinutes: z.coerce.number().min(1).max(360).default(20),
  /** The label that puts a pull request in the landing queue. */
  landLabel: z.string().trim().min(1).max(50).default("lanekeeper:land"),
  /** How the landing queue merges: GitHub's merge, squash or rebase. */
  mergeMethod: z.enum(["merge", "squash", "rebase"]).default("merge"),
  /** The base branch whose queue to run; defaults to the pushed branch, else the repository's default branch. */
  landBase: optional,
  /** Most pull requests one run lands. */
  landMax: z.coerce.number().int().min(1).max(50).default(10),
  /** `mode: repair`: the project's own agent, run headless on the repair prompt (in $LANEKEEPER_REPAIR_PROMPT_FILE). */
  repairCommand: optional,
  /** Variables the agent needs that build commands never get (its API key, say), by name, comma-separated. */
  repairEnv: optional.transform((v) =>
    (v ?? "")
      .split(",")
      .map((n) => n.trim())
      .filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n)),
  ),
  /** Fractions allowed (0.5 is 30 s). */
  repairTimeoutMinutes: z.coerce.number().min(0.05).max(120).default(15),
  /** Push a verified fix to the pull request's branch; false only reports what the agent would have fixed. */
  repairPush: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
});
export type Inputs = z.infer<typeof InputsSchema>;

/** Input names as declared in action.yml, mapped to their option keys. */
const NAMES: Record<keyof Inputs, string> = {
  token: "token",
  mode: "mode",
  testCommand: "test-command",
  buildCommand: "build-command",
  maxPairs: "max-pairs",
  failOn: "fail-on",
  failOnTriage: "fail-on-triage",
  cloudToken: "cloud-token",
  cloudApiUrl: "cloud-api-url",
  cloudOrg: "cloud-org",
  config: "config",
  includeDrafts: "include-drafts",
  commandTimeoutMinutes: "command-timeout-minutes",
  landLabel: "land-label",
  mergeMethod: "merge-method",
  landBase: "land-base",
  landMax: "land-max",
  repairCommand: "repair-command",
  repairEnv: "repair-env",
  repairTimeoutMinutes: "repair-timeout-minutes",
  repairPush: "repair-push",
};

/** The runner passes input `x-y` as `INPUT_X-Y` (upper-cased, spaces as underscores, hyphens kept). */
export function readInputs(env: NodeJS.ProcessEnv): Inputs {
  const raw: Record<string, string | undefined> = {};
  for (const [key, name] of Object.entries(NAMES)) {
    const value = env[`INPUT_${name.replaceAll(" ", "_").toUpperCase()}`];
    if (value !== undefined && value.trim() !== "") raw[key] = value;
  }
  return InputsSchema.parse(raw);
}

const PullSchema = z.object({
  number: z.number().int(),
  title: z.string().default(""),
  draft: z.boolean().default(false),
  created_at: z.string().default(""),
  user: z.object({ login: z.string() }).nullable().default(null),
  head: z.object({
    sha: z.string(),
    ref: z.string(),
    repo: z.object({ full_name: z.string() }).nullable().default(null),
  }),
  base: z.object({ ref: z.string(), sha: z.string().optional() }),
  labels: z.array(z.object({ name: z.string() })).default([]),
});
export type PullPayload = z.infer<typeof PullSchema>;
export { PullSchema };

export interface Pull {
  number: number;
  title: string;
  draft: boolean;
  createdAt: string;
  author: string;
  headSha: string;
  headRef: string;
  baseRef: string;
  /** False when the head lives in a fork: its code is never run here. */
  sameRepo: boolean;
  labels: string[];
}

export function toPull(p: PullPayload, repository: string): Pull {
  return {
    number: p.number,
    title: p.title,
    draft: p.draft,
    createdAt: p.created_at,
    author: p.user?.login ?? "",
    headSha: p.head.sha,
    headRef: p.head.ref,
    baseRef: p.base.ref,
    sameRepo: p.head.repo?.full_name === repository,
    labels: p.labels.map((l) => l.name),
  };
}

const EventSchema = z.looseObject({
  pull_request: PullSchema.optional(),
  ref: z.string().optional(),
  /** Push events: the pushed commit. */
  after: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
  repository: z.looseObject({ default_branch: z.string().optional() }).optional(),
});

export interface Context {
  /** `owner/name`. */
  repository: string;
  /** The GitHub server, e.g. `https://github.com` (for the repository's canonical remote). */
  serverUrl: string;
  apiUrl: string;
  eventName: string;
  workspace: string;
  /** The pull request this run is about (pull_request events). */
  pull: Pull | null;
  /** Branch pushed to (push events). */
  pushedBranch: string | null;
  /** The commit pushed (push events). */
  pushedCommit: string | null;
  /** The repository's default branch, as the event names it. */
  defaultBranch: string | null;
  stepSummary: string | null;
  output: string | null;
  /** This workflow run's page, for the landing queue's entries (github.com only, as the queue accepts). */
  runUrl: string | null;
}

export function readContext(env: NodeJS.ProcessEnv): Context {
  const repository = z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/, "GITHUB_REPOSITORY must be owner/name")
    .parse(env.GITHUB_REPOSITORY);
  const eventPath = env.GITHUB_EVENT_PATH;
  const event = EventSchema.parse(eventPath ? JSON.parse(readFileSync(eventPath, "utf8")) : {});
  return {
    repository,
    serverUrl: trimSlashes(env.GITHUB_SERVER_URL ?? "https://github.com"),
    apiUrl: trimSlashes(env.GITHUB_API_URL ?? "https://api.github.com"),
    eventName: env.GITHUB_EVENT_NAME ?? "",
    workspace: env.GITHUB_WORKSPACE ?? process.cwd(),
    pull: event.pull_request ? toPull(event.pull_request, repository) : null,
    pushedBranch: event.ref?.startsWith("refs/heads/") ? event.ref.slice("refs/heads/".length) : null,
    pushedCommit: event.after ?? null,
    defaultBranch: event.repository?.default_branch ?? null,
    stepSummary: env.GITHUB_STEP_SUMMARY ?? null,
    output: env.GITHUB_OUTPUT ?? null,
    runUrl:
      env.GITHUB_RUN_ID && /^\d+$/.test(env.GITHUB_RUN_ID)
        ? `${trimSlashes(env.GITHUB_SERVER_URL ?? "https://github.com")}/${repository}/actions/runs/${env.GITHUB_RUN_ID}`
        : null,
  };
}
