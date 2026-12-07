// The dashboard's view of the Lanekeeper API (apps/cloud/src/app.ts). Every response is validated with zod before
// it reaches a page; the session cookie rides along and mutating calls echo the CSRF token from /v1/me.
import { TriageReportSchema } from "@lanekeeper/protocol";
import { z } from "zod";

export const API_URL: string =
  (import.meta.env.VITE_API_URL as string | undefined) ?? "http://localhost:8787";

export type PaidPlan = "team" | "enterprise";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** For `plan_required`: the plan the feature needs. */
  readonly plan: PaidPlan | undefined;
  constructor(status: number, code: string, message: string, plan?: PaidPlan) {
    super(message);
    this.status = status;
    this.code = code;
    this.plan = plan;
  }
}

const ErrorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    plan: z.enum(["team", "enterprise"]).optional().catch(undefined),
  }),
});

/** The message to show a user for a failed API call. */
export const errorText = (err: unknown): string => (err instanceof ApiError ? err.message : String(err));

let csrf = "";
export const setCsrf = (token: string) => {
  csrf = token;
};

export async function api<T>(
  schema: z.ZodType<T>,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const method = init.method ?? "GET";
  let res: Response;
  try {
    res = await fetch(`${API_URL}/v1${path}`, {
      method,
      credentials: "include",
      headers: {
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(method === "GET" ? {} : { "X-CSRF-Token": csrf }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  } catch (err) {
    throw new ApiError(
      0,
      "offline",
      `Can't reach ${API_URL}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const e = ErrorBody.safeParse(json);
    throw e.success
      ? new ApiError(res.status, e.data.error.code, e.data.error.message, e.data.error.plan)
      : new ApiError(res.status, "http", `The API answered ${res.status}.`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    console.error(`api: unexpected response from ${method} ${path}`, parsed.error.issues);
    throw new ApiError(res.status, "bad_response", `The API sent an unexpected answer for ${path}.`);
  }
  return parsed.data;
}

// ---- response shapes

export const Role = z.enum(["owner", "admin", "member"]);
export type Role = z.infer<typeof Role>;

export const User = z.object({
  id: z.string(),
  login: z.string(),
  name: z.string().nullable().optional(),
  avatar_url: z.string().nullable().optional(),
});
export const Org = z.object({ id: z.string(), slug: z.string(), name: z.string(), role: Role.optional() });
export type Org = z.infer<typeof Org>;
export const Me = z.object({ user: User, orgs: z.array(Org), csrf: z.string().optional() });
export type Me = z.infer<typeof Me>;

export const AuthConfig = z.object({
  github: z.boolean(),
  devLogin: z.boolean(),
  sso: z.boolean().default(false),
});

export const Repo = z.object({
  id: z.string(),
  org_id: z.string(),
  display_name: z.string(),
  created_at: z.string(),
});
export type Repo = z.infer<typeof Repo>;
export const ReposList = z.object({ repos: z.array(Repo) });

export const Live = z.object({
  lanes: z.number(),
  agents: z.number(),
  openHigh: z.number(),
  openWarn: z.number(),
});
export const Overview = z.object({ repos: z.array(Repo.extend({ live: Live })) });
export type OverviewRepo = z.infer<typeof Overview>["repos"][number];

export const Severity = z.enum(["info", "warn", "high"]);
export type Severity = z.infer<typeof Severity>;

export const History = z.object({
  days: z.number(),
  perDay: z.array(z.object({ day: z.string(), severity: Severity, count: z.number() })),
  meanMinutesToResolve: z.number().nullable(),
  topSymbols: z.array(z.object({ symbol: z.string(), count: z.number() })),
});
export type History = z.infer<typeof History>;

export const ClashRecord = z.object({
  id: z.string(),
  rule: z.string(),
  severity: Severity,
  lanes: z.array(z.string()),
  summary: z.string(),
  opened_at: z.string(),
  resolved_at: z.string().nullable(),
  state: z.string(),
});
export type ClashRecord = z.infer<typeof ClashRecord>;

export const Verdict = z.enum(["safe", "coordinate", "breaks"]);
export type Verdict = z.infer<typeof Verdict>;

/** What the Action sends; only the fields the page shows are read, the rest may be anything. */
export const CiReport = z.object({
  pr_number: z.number(),
  head_sha: z.string(),
  verdict: Verdict,
  created_at: z.string(),
  /** Blast-radius triage (M15), absent for reports from older Actions; a malformed one is dropped, not fatal. */
  triage: TriageReportSchema.optional().catch(undefined),
  report: z.looseObject({
    summary: z.string().optional(),
    clashes: z
      .array(
        z.looseObject({
          rule: z.string(),
          severity: Severity,
          summary: z.string(),
          with: z.array(z.number()).optional(),
        }),
      )
      .optional(),
    combined: z.looseObject({ command: z.string().optional(), passed: z.boolean().optional() }).optional(),
  }),
});
export type CiReport = z.infer<typeof CiReport>;

export const Member = z.object({
  id: z.string(),
  login: z.string(),
  role: Role,
  avatar_url: z.string().nullable().optional(),
});
export const Invite = z.object({
  id: z.string(),
  github_login: z.string(),
  role: z.string(),
  expires_at: z.string(),
});
export const Token = z.object({
  id: z.string(),
  name: z.string(),
  /** Space-separated. */
  scopes: z.string(),
  org_id: z.string().nullable().optional(),
  created_at: z.string(),
  last_used_at: z.string().nullable().optional(),
});
export type Token = z.infer<typeof Token>;

export const Billing = z.object({
  plan: z.string(),
  status: z.string(),
  trialEndsAt: z.string().nullable(),
  graceUntil: z.string().nullable(),
  currentPeriodEnd: z.string().nullable(),
  seats: z.number(),
  effectivePlan: z.string(),
  activeDevelopers: z.number(),
});
export type Billing = z.infer<typeof Billing>;

export const Slack = z.object({
  available: z.boolean(),
  installed: z.boolean(),
  team: z.string().optional(),
  channel: z.object({ id: z.string(), name: z.string().nullable() }).nullable().optional(),
  settings: z
    .object({
      highClashes: z.boolean(),
      ciBreaks: z.boolean(),
      budgets: z.boolean().default(true),
      landing: z.boolean().default(true),
      digest: z.boolean().default(true),
    })
    .optional(),
});
export type Slack = z.infer<typeof Slack>;

const UsageTotals = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  costUsd: z.number(),
});
export const Budget = z.object({
  repoId: z.string().nullable(),
  repoName: z.string().nullable(),
  monthlyUsd: z.number(),
  spentUsd: z.number(),
});
export type Budget = z.infer<typeof Budget>;
export const UsageReport = z.object({
  month: z.string(),
  by: z.enum(["repo", "user", "model", "day", "agent"]),
  rows: z.array(UsageTotals.extend({ key: z.string(), label: z.string() })),
  total: UsageTotals,
  budgets: z.array(Budget),
});
export type UsageReport = z.infer<typeof UsageReport>;

export const Sso = z.object({
  available: z.boolean(),
  configured: z.boolean(),
  redirectUri: z.string(),
  kind: z.enum(["oidc", "workos"]).optional(),
  issuer: z.string().optional(),
  organization: z.string().nullable().optional(),
  clientId: z.string().optional(),
  allowedDomains: z.array(z.string()).optional(),
  enforced: z.boolean().optional(),
});
export type Sso = z.infer<typeof Sso>;

/**
 * Where an org's SSO sign-in starts: a form POST (with an `org` field) from this origin. The API checks the Origin, so
 * no other site can start a sign-in in someone's browser; it then redirects to the identity provider.
 */
export const SSO_START_URL = `${API_URL}/v1/auth/sso/start`;

export const Ok = z.looseObject({ ok: z.literal(true) });

export const AuditEvent = z.object({
  seq: z.number(),
  at: z.string(),
  type: z.string(),
  actor: z.string(),
  data: z.record(z.string(), z.unknown()),
  hash: z.string(),
});
export type AuditEvent = z.infer<typeof AuditEvent>;
export const AuditList = z.object({ events: z.array(AuditEvent), retentionDays: z.number() });
export const AuditVerdict = z.object({
  ok: z.boolean(),
  count: z.number(),
  anchorSeq: z.number(),
  lastSeq: z.number(),
  brokenAt: z.number().optional(),
  reason: z.string().optional(),
  /** More to check: the API verifies a page per request, continuing from here. */
  next: z.object({ after: z.number(), hash: z.string() }).optional(),
});

/** One ISO week of the team's numbers (GET /v1/orgs/:org/report, M19). */
export const WeeklyReportSchema = z.object({
  week: z.string(),
  from: z.string(),
  to: z.string(),
  clashes: z.object({ caught: z.number(), high: z.number(), resolved: z.number() }),
  landing: z.object({
    landed: z.number(),
    removed: z.number(),
    removedBecause: z.object({
      failed_together: z.number(),
      conflicts: z.number(),
      dequeued: z.number(),
      closed: z.number(),
      rejected: z.number(),
    }),
  }),
  checks: z.object({ prsChecked: z.number(), breaks: z.number() }),
  hoursSaved: z.object({
    hours: z.number(),
    formula: z.string(),
    inputs: z.object({
      highClashes: z.number(),
      minutesPerHighClash: z.number(),
      landed: z.number(),
      minutesPerLanding: z.number(),
    }),
  }),
  repos: z.array(
    z.object({ repoId: z.string(), displayName: z.string(), caught: z.number(), landed: z.number() }),
  ),
});
export type WeeklyReport = z.infer<typeof WeeklyReportSchema>;
