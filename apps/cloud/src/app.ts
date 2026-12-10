// The Lanekeeper API (PLAN.md §18–19), version 1. Inputs are zod-validated; errors are `{ error: { code, message } }`.
import { zValidator } from "@hono/zod-validator";
import {
  AgentKindSchema,
  type LandingQueue,
  LandingQueueSchema,
  RepoSurfaceSchema,
  repoIdFromRemote,
  SURFACE_MAX_BYTES,
  TelemetryEventSchema,
  TriageReportSchema,
} from "@lanekeeper/protocol";
import { EMPTY_POLICY, evaluateCi, evaluateEdit, type Policy, parsePolicy } from "@lanekeeper/rules/policy";
import { GitHub, generateState } from "arctic";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  appendAudit,
  auditCsv,
  auditJsonl,
  listAudit,
  retentionDays,
  setRetention,
  verifyAudit,
} from "./audit.ts";
import {
  type App,
  type AppEnv,
  actorOf,
  apiError,
  identify,
  principal,
  requireAuth,
  requireUnscoped,
  sessionCookieName,
  tokenAllowsOrg,
  tokenAllowsRepo,
} from "./auth.ts";
import {
  type BillingProvider,
  type PaddleConfig,
  paddle,
  pricesConfigured,
  translatePaddleEvent,
  verifyPaddleSignature,
} from "./billing/paddle.ts";
import { applyBillingEvent, type Billing, type Plan } from "./billing/state.ts";
import {
  decryptSecret,
  encryptSecret,
  newSecret,
  safeEqual,
  secretsKey,
  sha256Hex,
  signState,
  verifyState,
} from "./crypto.ts";
import { type Db, d1 } from "./db.ts";
import { deleteAccount, deleteOrg, liveSubscription, trialClaimed } from "./deletion.ts";
import { addDomain, type DomainRow, orgForEmail, recordFor, verifyDomain } from "./domains.ts";
import { inBackground, reportError } from "./errors.ts";
import {
  type DashboardAction,
  dashboardMove,
  latestBase,
  listEvents,
  newlyFinal,
  newlyWaiting,
  readQueue,
  refuseWrite,
  writeQueue,
} from "./landing.ts";
import {
  approveRequest,
  dropTrust,
  type GithubClaims,
  mintOidcToken,
  OIDC_TOKEN_TTL_S,
  oidcState,
  recordRequest,
  removeOidc,
  trustFor,
  verifyGithubToken,
} from "./oidc.ts";
import { orgPlan, orgPlanAllows as planAllowsFor, planRefusal, planRequired } from "./plans.ts";
import { clientKey, edgeRateLimit, isLoopback, rateLimit, tokenBucket } from "./ratelimit.ts";
import { isoWeek, weeklyReport } from "./report.ts";
import { createScimToken, scim, scimUserByEmail } from "./scim.ts";
import {
  approvalMessage,
  ciBreakMessage,
  landingMessage,
  landingNotifies,
  notify,
  parseSettings,
  SLACK_SCOPES,
  slackApi,
} from "./slack.ts";
import {
  DOMAIN_RE,
  discover,
  emailAllowed,
  exchangeCode,
  pkce,
  SsoError,
  verifyIdToken,
  WORKOS_API,
  workosAuthorizeUrl,
  workosProfile,
} from "./sso.ts";
import {
  groupsFrom,
  type RoleConfig,
  RoleConfigSchema,
  removeRoleConfig,
  roleConfig,
  roleFromGroups,
  saveRoleConfig,
} from "./sso-roles.ts";
import {
  acceptInvite,
  activeDevCount,
  addCiReport,
  approveDevice,
  checkoutOrg,
  clashHistory,
  createApiToken,
  createInvite,
  createOrg,
  createWebSession,
  DEVICE_EXPIRES_S,
  DEVICE_INTERVAL_S,
  deleteWebSession,
  firstDelivery,
  forgetDelivery,
  getBilling,
  getUser,
  historyStats,
  latestCiReports,
  linkRepo,
  listInvites,
  listTokens,
  MAX_OWNED_ORGS,
  members,
  orgAllowance,
  orgBySlug,
  orgRepos,
  pollDevice,
  type Role,
  recordCheckout,
  removeMember,
  repoById,
  revokeInvite,
  revokeToken,
  roleIn,
  SESSION_MAX_DAYS,
  saveBilling,
  saveSsoConnection,
  setMemberRole,
  ssoConnection,
  ssoUser,
  startDevice,
  subscriptionFor,
  subscriptionOrg,
  upsertGitHubUser,
  userExport,
  userOrgs,
} from "./store.ts";
import { repoConsumers, storeSurface } from "./surfaces.ts";
import { trialSummary } from "./trial.ts";
import {
  budgetStatus,
  checkBudgets,
  setBudget,
  storeUsage,
  USAGE_GROUPS,
  type UsageRow,
  UsageUploadSchema,
  usageReport,
} from "./usage.ts";

export const app = new Hono<App>().basePath("/v1");

// Per-key limiters for the abuse surfaces (PLAN.md §28/§30). Device polling is also paced per device code by the
// RFC 8628 `slow_down` answer in pollDevice; its IP bucket only stops hammering with guessed codes and leaves room
// for several people signing in behind one NAT. The Paddle webhook isn't IP-limited: every customer's events come
// from Paddle's few addresses, and its signature check already rejects forgeries.
const deviceStartLimit = tokenBucket(5, 0.5); // 5 at once, then one every 2 s per IP
const devicePollLimit = tokenBucket(120, 2); // 120 at once, then 2 a second per IP
const tokenMintLimit = tokenBucket(10, 10 / 60); // 10 a minute per user
const oauthCallbackLimit = tokenBucket(60, 1); // 60 at once, then 1 a second per IP
const oidcLimit = tokenBucket(30, 0.5); // GitHub Actions sign-ins: 30 at once, then one every 2 s per IP
const ssoLimit = tokenBucket(30, 0.5); // SSO starts and callbacks: 30 at once, then one every 2 s per IP
const telemetryLimit = tokenBucket(60, 1); // CLI usage events: 60 at once, then 1 a second per IP

/** Validates a request part with zod; failures answer in the API's error shape, whichever part it was. */
const valid = <T extends "json" | "query" | "form", S extends z.ZodType>(target: T, schema: S) =>
  zValidator(target, schema, (r, c) => {
    if (!r.success)
      return c.json(
        {
          error: {
            code: "bad_request",
            message: r.error.issues
              .map((i) => `${i.path.join(".") || (target === "json" ? "body" : target)}: ${i.message}`)
              .join("; "),
          },
        },
        400,
      );
  });
const json = <S extends z.ZodType>(schema: S) => valid("json", schema);

app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse();
  // The self-hosted server's seat limit (apps/server/src/db.ts): its license has no seat left for a new user.
  if (err instanceof Error && err.message.includes("lanekeeper_seat_limit"))
    return apiError(
      c,
      403,
      "seat_limit",
      "This Lanekeeper server's license has no free seat. Ask your administrator.",
    );
  const route = routePath(c, -1);
  console.error(
    JSON.stringify({
      type: "error",
      id: c.get("requestId"),
      method: c.req.method,
      route,
      error: err instanceof Error ? (err.stack ?? err.message) : String(err),
    }),
  );
  inBackground(
    executionContext(c),
    reportError(c.env, err, { route: `${c.req.method} ${route}`, request_id: c.get("requestId") ?? "" }),
  );
  return apiError(c, 500, "internal", "Something went wrong on our side.");
});

/** The Worker's execution context; Node hosts have none (Hono throws when it's asked for one that isn't there). */
function executionContext(c: Context<App>): { waitUntil(p: Promise<unknown>): void } | undefined {
  try {
    return c.executionCtx;
  } catch (err) {
    if (err instanceof Error && /This context has no ExecutionContext/i.test(err.message)) return undefined;
    throw err;
  }
}

/**
 * One JSON line per request (PLAN.md §31) on both hosts: id, method, route pattern (never the path's ids or the query
 * string, which can carry OAuth codes), the org it acted on, status and latency. The id is Cloudflare's ray id when
 * there is one and is returned as X-Request-Id, so a user's report can be matched to the log.
 */
app.use("*", async (c, next) => {
  const started = Date.now();
  const requestId = c.req.header("cf-ray") ?? crypto.randomUUID();
  c.set("requestId", requestId);
  await next();
  c.header("X-Request-Id", requestId);
  if (c.env.LOG_REQUESTS === "0") return;
  const orgId = c.get("orgId");
  console.log(
    JSON.stringify({
      type: "request",
      id: requestId,
      method: c.req.method,
      route: routePath(c, -1),
      status: c.res.status,
      ms: Date.now() - started,
      ...(orgId ? { org: orgId } : {}),
    }),
  );
});
app.notFound((c) => apiError(c, 404, "not_found", `No route for ${c.req.method} ${c.req.path}.`));

/**
 * Security headers on every answer. The API serves JSON and redirects, never a page, so nothing it returns may
 * render active content, be framed, sniffed into another type, leak its URL as a referrer, or sit in a shared
 * cache (answers carry account data). A WebSocket upgrade (101) is left as is.
 */
app.use("*", async (c, next) => {
  await next();
  if (c.res.status === 101) return;
  const h = c.res.headers;
  h.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("X-Frame-Options", "DENY");
  h.set("Referrer-Policy", "no-referrer");
  h.set("Cross-Origin-Resource-Policy", "same-site");
  if (!h.has("Cache-Control")) h.set("Cache-Control", "no-store");
  if (secure(c)) h.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
});

// The dashboard (APP_URL) calls the API from the browser with its session cookie. Registered before the limits
// below, so their 413 and 429 answers are readable by the dashboard and preflights don't count against them.
app.use("*", (c, next) =>
  cors({
    origin: c.env.APP_URL,
    credentials: true,
    allowHeaders: ["Content-Type", "X-CSRF-Token", "Authorization"],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  })(c, next),
);
/**
 * Most bytes a request body may carry. The largest legitimate one, a usage upload at its schema's 2,000 rows, is
 * well under it; a bigger body is refused before it is read, so it can't tie up memory on either host.
 */
export const MAX_BODY_BYTES = 1024 * 1024;
const limitTo = (maxSize: number) =>
  bodyLimit({
    maxSize,
    onError: (c) => apiError(c, 413, "too_large", `Request bodies are limited to ${maxSize} bytes.`),
  });
const defaultLimit = limitTo(MAX_BODY_BYTES);
// A repository's surface (ADR 0037) is the one larger body; clients trim to the same limit (fitSurface).
const surfaceLimit = limitTo(SURFACE_MAX_BYTES);
app.use("*", (c, next) =>
  (c.req.method === "PUT" && /^\/v1\/repos\/[^/]+\/surface$/.test(c.req.path) ? surfaceLimit : defaultLimit)(
    c,
    next,
  ),
);

app.use("*", edgeRateLimit());

app.use("*", identify);

app.get("/health", (c) => c.json({ ok: true }));

/**
 * Anonymous CLI usage events (PLAN.md §31), sent only after `lk telemetry on`. The strict schema is the privacy
 * promise. Each event becomes one JSON log line (Workers Logs); nothing is stored and no IP or account is attached.
 */
app.post(
  "/telemetry",
  rateLimit(telemetryLimit, (c) => `telemetry:${clientKey(c)}`),
  json(TelemetryEventSchema),
  (c) => {
    console.log(JSON.stringify({ type: "telemetry", ...c.req.valid("json") }));
    return c.body(null, 204);
  },
);

/** What sign-in methods this server offers (the dashboard shows the matching buttons). */
app.get("/auth/config", (c) =>
  c.json({
    github: Boolean(c.env.GITHUB_CLIENT_ID && c.env.GITHUB_CLIENT_SECRET),
    devLogin: c.env.DEV_LOGIN === "1" && LOCAL_URL.test(c.env.API_URL),
    // Per-org SSO needs SECRETS_KEY (client secrets are stored encrypted); each org then configures its IdP.
    sso: Boolean(secretsKey(c.env.SECRETS_KEY)),
    /** The dashboard, so `lk init --team` can link straight to the repository's page. */
    appUrl: c.env.APP_URL,
  }),
);

// ---- web sign-in (GitHub OAuth) and sessions

const STATE_COOKIE = "lk_oauth_state";

/** A server whose own URL is local; with DEV_LOGIN=1 it allows dev sign-in and plain-http loopback SSO issuers. */
const LOCAL_URL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const localDev = (c: Context<App>) => c.env.DEV_LOGIN === "1" && LOCAL_URL.test(c.env.API_URL);

function github(c: Context<App>): GitHub | null {
  const { GITHUB_CLIENT_ID: id, GITHUB_CLIENT_SECRET: secret } = c.env;
  return id && secret ? new GitHub(id, secret, `${c.env.API_URL}/v1/auth/github/callback`) : null;
}

const secure = (c: Context<App>) => c.env.API_URL.startsWith("https://");

async function startSession(c: Context<App>, userId: string, ssoOrgId: string | null = null) {
  const s = await createWebSession(d1(c.env.DB), userId, ssoOrgId);
  setCookie(c, sessionCookieName(c.env), s.id, {
    httpOnly: true,
    secure: secure(c),
    sameSite: "Lax",
    path: "/",
    // The server ends the session (30 days unused, 90 after sign-in); the cookie only has to outlive it.
    maxAge: SESSION_MAX_DAYS * 86_400,
  });
  return s;
}

app.get("/auth/github/start", (c) => {
  const gh = github(c);
  if (!gh) return apiError(c, 500, "not_configured", "GitHub sign-in isn't configured on this server.");
  const state = generateState();
  setCookie(c, STATE_COOKIE, state, {
    httpOnly: true,
    secure: secure(c),
    sameSite: "Lax",
    path: "/",
    maxAge: 600,
  });
  return c.redirect(gh.createAuthorizationURL(state, ["read:user", "user:email"]).toString());
});

const GitHubUserSchema = z.object({
  id: z.number().int(),
  login: z.string(),
  name: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  avatar_url: z.string().nullable().optional(),
});

app.get("/auth/github/callback", async (c) => {
  const gh = github(c);
  if (!gh) return apiError(c, 500, "not_configured", "GitHub sign-in isn't configured on this server.");
  const { code, state } = c.req.query();
  const expected = getCookie(c, STATE_COOKIE);
  deleteCookie(c, STATE_COOKIE, { path: "/" });
  if (!code || !state || !expected || state !== expected)
    return apiError(
      c,
      400,
      "bad_state",
      "The sign-in link expired or was opened in another browser. Try again.",
    );
  const tokens = await gh.validateAuthorizationCode(code);
  const res = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${tokens.accessToken()}`,
      "User-Agent": "lanekeeper",
      Accept: "application/vnd.github+json",
    },
  });
  if (!res.ok) return apiError(c, 500, "github", `GitHub answered ${res.status} for the user profile.`);
  const user = await upsertGitHubUser(d1(c.env.DB), GitHubUserSchema.parse(await res.json()));
  await startSession(c, user.id);
  return c.redirect(c.env.APP_URL);
});

/** Local development and tests only: sign in as a made-up GitHub user without GitHub. */
app.post(
  "/auth/dev-login",
  json(z.object({ githubId: z.number().int().positive(), login: z.string().min(1).max(39) })),
  async (c) => {
    const host = new URL(c.req.url).hostname;
    // Off unless explicitly enabled on a server whose own URL is local (Host headers can be spoofed). Where the
    // host vouches for the caller's address (the self-host), that address must be loopback too: a server bound
    // to 0.0.0.0 would otherwise sign anyone on the network in who sends `Host: localhost`.
    const local = LOCAL_URL.test(c.env.API_URL);
    const loopbackCaller = c.env.CLIENT_IP === undefined || isLoopback(c.env.CLIENT_IP);
    if (c.env.DEV_LOGIN !== "1" || !local || !loopbackCaller || !["localhost", "127.0.0.1"].includes(host))
      return apiError(c, 404, "not_found", "No route for POST /v1/auth/dev-login.");
    const { githubId, login } = c.req.valid("json");
    const user = await upsertGitHubUser(d1(c.env.DB), { id: githubId, login });
    const s = await startSession(c, user.id);
    return c.json({ user, csrf: s.csrf });
  },
);

/**
 * The GitHub Action's sign-in with its run's OIDC token (ADR 0038). The run names the org; the token names the
 * repository by ids GitHub signs. A linked repository the org's admin approved gets a token for one hour, limited to
 * that repository and the `ci` scope; one not approved yet is recorded for the admin to approve, and refused.
 */
app.post(
  "/auth/github-oidc",
  rateLimit(oidcLimit, (c) => `oidc:${clientKey(c)}`),
  json(z.strictObject({ org: z.string().min(1).max(100), token: z.string().min(20).max(8000) })),
  async (c) => {
    const key = secretsKey(c.env.SECRETS_KEY);
    if (!key)
      return apiError(
        c,
        404,
        "not_configured",
        "GitHub Actions sign-in isn't set up on this server (SECRETS_KEY).",
      );
    const { org: slug, token } = c.req.valid("json");
    let claims: GithubClaims;
    try {
      claims = await verifyGithubToken(token, {
        ...(c.env.GITHUB_OIDC_ISSUER ? { issuer: c.env.GITHUB_OIDC_ISSUER } : {}),
      });
    } catch (err) {
      if (!(err instanceof SsoError)) console.error(`oidc: verifying a token failed: ${String(err)}`);
      return apiError(
        c,
        401,
        "invalid_token",
        err instanceof SsoError ? err.message : "The token couldn't be verified.",
      );
    }
    // Only a verified GitHub run gets this far, so naming the repository in the answer gives nothing away.
    const db = d1(c.env.DB);
    const org = await orgBySlug(db, slug);
    const repo = org
      ? await db.first<{ id: string }>(
          "SELECT id FROM repos WHERE org_id = ? AND repo_key = ?",
          org.id,
          repoIdFromRemote(`https://github.com/${claims.repository}`),
        )
      : null;
    if (!org || !repo)
      return apiError(
        c,
        403,
        "not_linked",
        `${claims.repository} isn't linked to the Lanekeeper organization "${slug}". Link it first (lk sync on, or the dashboard's Repositories page).`,
      );
    const trust = await trustFor(db, org.id, claims.repository_id);
    if (!trust || trust.repo_id !== repo.id || trust.github_owner_id !== claims.repository_owner_id) {
      await recordRequest(db, org.id, repo.id, claims);
      return apiError(
        c,
        403,
        "oidc_not_approved",
        `${claims.repository}'s GitHub Actions asked to sign in to ${slug}. An owner or admin approves it once under Settings → GitHub Actions; then re-run.`,
      );
    }
    const role = await roleIn(db, org.id, trust.approved_by);
    if (role !== "owner" && role !== "admin") {
      // Only an owner or admin grants trust; once the approver isn't one, the approval lapses and asks again.
      await dropTrust(db, org.id, claims.repository_id);
      await recordRequest(db, org.id, repo.id, claims);
      await appendAudit(db, org.id, "oidc.remove", "system", {
        githubRepositoryId: claims.repository_id,
        reason: "approver_not_admin",
      });
      return apiError(
        c,
        403,
        "oidc_not_approved",
        `The admin who approved ${claims.repository} is no longer an owner or admin of ${slug}. Another owner or admin approves it again under Settings → GitHub Actions.`,
      );
    }
    const exp = Math.floor(Date.now() / 1000) + OIDC_TOKEN_TTL_S;
    return c.json({
      token: await mintOidcToken(key, {
        orgId: org.id,
        repoId: repo.id,
        githubRepositoryId: claims.repository_id,
        userId: trust.approved_by,
        approvedAt: trust.created_at,
        exp,
      }),
      expiresAt: new Date(exp * 1000).toISOString(),
      repoId: repo.id,
    });
  },
);

/** GitHub repositories whose Actions may sign in to the org, and pending requests (ADR 0038). Owners and admins. */
app.get("/orgs/:org/github-actions", requireAuth("admin"), requireUnscoped, async (c) => {
  const m = await memberOrg(c);
  if (!m) return apiError(c, 404, "not_found", "No such org.");
  if (!canManage(m.role))
    return apiError(c, 403, "forbidden", "Only owners and admins see GitHub Actions sign-ins.");
  return c.json(await oidcState(d1(c.env.DB), m.org.id));
});

app.post(
  "/orgs/:org/github-actions/:githubRepositoryId/approve",
  requireAuth("admin"),
  requireUnscoped,
  async (c) => {
    const m = await memberOrg(c);
    if (!m) return apiError(c, 404, "not_found", "No such org.");
    if (!canManage(m.role))
      return apiError(c, 403, "forbidden", "Only owners and admins approve GitHub Actions.");
    const id = c.req.param("githubRepositoryId");
    const db = d1(c.env.DB);
    if (!(await approveRequest(db, m.org.id, id, principal(c).userId)))
      return apiError(c, 404, "not_found", "No pending request from that repository.");
    await appendAudit(db, m.org.id, "oidc.approve", principal(c).userId, { githubRepositoryId: id });
    return c.json(await oidcState(db, m.org.id));
  },
);

app.delete(
  "/orgs/:org/github-actions/:githubRepositoryId",
  requireAuth("admin"),
  requireUnscoped,
  async (c) => {
    const m = await memberOrg(c);
    if (!m) return apiError(c, 404, "not_found", "No such org.");
    if (!canManage(m.role))
      return apiError(c, 403, "forbidden", "Only owners and admins remove GitHub Actions.");
    const id = c.req.param("githubRepositoryId");
    const db = d1(c.env.DB);
    if (!(await removeOidc(db, m.org.id, id)))
      return apiError(c, 404, "not_found", "Nothing to remove for that repository.");
    await appendAudit(db, m.org.id, "oidc.remove", principal(c).userId, { githubRepositoryId: id });
    return c.json(await oidcState(db, m.org.id));
  },
);

app.post("/auth/logout", requireAuth(), async (c) => {
  const sid = getCookie(c, sessionCookieName(c.env));
  if (sid) await deleteWebSession(d1(c.env.DB), sid);
  deleteCookie(c, sessionCookieName(c.env), { path: "/", secure: secure(c) });
  return c.json({ ok: true });
});

// ---- CLI sign-in: device flow (RFC 8628 shape)

app.post(
  "/auth/device/start",
  rateLimit(deviceStartLimit, (c) => `device:${clientKey(c)}`),
  json(z.object({ clientName: z.string().min(1).max(100) })),
  async (c) => {
    const { deviceCode, userCode } = await startDevice(d1(c.env.DB), c.req.valid("json").clientName);
    const verification = `${c.env.APP_URL}/device`;
    return c.json({
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: verification,
      verification_uri_complete: `${verification}?code=${userCode}`,
      expires_in: DEVICE_EXPIRES_S,
      interval: DEVICE_INTERVAL_S,
    });
  },
);

app.post(
  "/auth/device/poll",
  rateLimit(devicePollLimit, (c) => `poll:${clientKey(c)}`),
  json(z.object({ deviceCode: z.string().min(1).max(100) })),
  async (c) => {
    const db = d1(c.env.DB);
    const r = await pollDevice(db, c.req.valid("json").deviceCode);
    if (r.status !== "approved") {
      const code = {
        pending: "authorization_pending",
        slow_down: "slow_down",
        denied: "access_denied",
        expired: "expired_token",
      }[r.status];
      return apiError(
        c,
        400,
        code,
        r.status === "pending"
          ? "Waiting for you to confirm the code in the browser."
          : `Device sign-in ${r.status}.`,
      );
    }
    const t = await createApiToken(db, {
      userId: r.userId,
      name: r.clientName,
      scopes: ["sync", "read"],
      ssoOrgId: r.ssoOrgId,
    });
    return c.json({ token: t.token, token_id: t.id });
  },
);

app.post(
  "/auth/device/approve",
  requireAuth("admin"),
  json(z.object({ userCode: z.string().min(8).max(9), approve: z.boolean().default(true) })),
  async (c) => {
    const p = principal(c);
    if (p.kind !== "session")
      return apiError(c, 403, "forbidden", "Confirm device codes from a signed-in browser.");
    const { userCode, approve } = c.req.valid("json");
    // The CLI's token inherits this session's SSO sign-in (see requireSsoIfEnforced).
    const ok = await approveDevice(d1(c.env.DB), userCode, p.userId, approve, p.ssoOrgId);
    return ok
      ? c.json({ ok: true })
      : apiError(c, 404, "not_found", "That code is unknown, expired, or already used.");
  },
);

// ---- me and tokens

app.get("/me", requireAuth(), async (c) => {
  const db = d1(c.env.DB);
  const p = principal(c);
  // A GitHub Actions sign-in acts for the admin who approved it, but is no one's account (ADR 0038).
  if (p.kind === "token" && p.repoId !== undefined)
    return apiError(c, 403, "forbidden", "A GitHub Actions sign-in has no account; use the org's routes.");
  const user = await getUser(db, p.userId);
  if (!user) return apiError(c, 401, "unauthorized", "This account no longer exists.");
  return c.json({
    user,
    orgs: (await userOrgs(db, p.userId)).filter((o) => tokenAllowsOrg(p, o.id)),
    ...(p.kind === "session" ? { csrf: p.csrf } : {}),
  });
});

/** Everything the service holds about the signed-in person, as a JSON download (privacy policy: portability). */
app.get("/me/export", requireAuth("admin"), requireUnscoped, async (c) => {
  const data = await userExport(d1(c.env.DB), principal(c).userId);
  if (!data.user) return apiError(c, 401, "unauthorized", "This account no longer exists.");
  c.header("Content-Disposition", 'attachment; filename="lanekeeper-account.json"');
  return c.json({ exportedAt: new Date().toISOString(), ...data });
});

/**
 * Deletes the signed-in person's account (confirmed by typing their login). Refused while they are the only owner
 * of an org with other members, or while an org they'd take with them still has a live subscription.
 */
app.delete(
  "/me",
  requireAuth("admin"),
  requireUnscoped,
  json(z.strictObject({ confirm: z.string().max(100) })),
  async (c) => {
    const db = d1(c.env.DB);
    const p = principal(c);
    const user = await getUser(db, p.userId);
    if (!user) return apiError(c, 401, "unauthorized", "This account no longer exists.");
    if (c.req.valid("json").confirm !== user.login)
      return apiError(c, 400, "confirm_mismatch", "Type your GitHub username to confirm.");
    const r = await deleteAccount(c.env, db, p.userId);
    if (!r.ok)
      return r.reason === "sole_owner"
        ? apiError(
            c,
            409,
            "sole_owner",
            `You are the only owner of ${r.orgs.join(", ")}. Make another member an owner, or delete the organization, first.`,
          )
        : apiError(
            c,
            409,
            "subscription_active",
            `${r.orgs.join(", ")} still has a subscription. Cancel it in Manage billing; once it has ended, delete your account.`,
          );
    deleteCookie(c, sessionCookieName(c.env), { path: "/", secure: secure(c) });
    return c.json({ ok: true });
  },
);

app.get("/tokens", requireAuth("admin"), requireUnscoped, async (c) =>
  c.json({ tokens: await listTokens(d1(c.env.DB), principal(c).userId) }),
);

app.post(
  "/tokens",
  requireAuth("admin"),
  requireUnscoped,
  rateLimit(tokenMintLimit, (c) => `tokens:${principal(c).userId}`),
  json(
    z.object({
      name: z.string().min(1).max(100),
      scopes: z.array(z.enum(["sync", "ci", "read", "admin"])).min(1),
      org: z.string().optional(),
    }),
  ),
  async (c) => {
    const db = d1(c.env.DB);
    const p = principal(c);
    const { name, scopes, org } = c.req.valid("json");
    let orgId: string | null = null;
    if (org) {
      const o = await orgBySlug(db, org);
      if (!o || !(await roleIn(db, o.id, p.userId))) return apiError(c, 404, "not_found", `No org ${org}.`);
      orgId = o.id;
    }
    const t = await createApiToken(db, { userId: p.userId, orgId, name, scopes, ssoOrgId: p.ssoOrgId });
    if (orgId) await appendAudit(db, orgId, "token.create", p.userId, { tokenId: t.id, name, scopes });
    return c.json({ id: t.id, token: t.token }, 201);
  },
);

app.delete("/tokens/:id", requireAuth("admin"), requireUnscoped, async (c) => {
  const db = d1(c.env.DB);
  const userId = principal(c).userId;
  const id = c.req.param("id");
  const scoped = await db.first<{ org_id: string | null }>(
    "SELECT org_id FROM api_tokens WHERE id = ? AND user_id = ?",
    id,
    userId,
  );
  const ok = await revokeToken(db, userId, id);
  if (ok && scoped?.org_id) await appendAudit(db, scoped.org_id, "token.revoke", userId, { tokenId: id });
  return ok ? c.json({ ok: true }) : apiError(c, 404, "not_found", "No such token.");
});

// ---- orgs and repos

const SLUG = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/, "lowercase letters, digits and dashes");

/** The org named in the route, if the caller is a member (and the token may act on it). */
async function memberOrg(c: Context<App>) {
  const db = d1(c.env.DB);
  const p = principal(c);
  const org = await orgBySlug(db, c.req.param("org") ?? "");
  const role = org ? await roleIn(db, org.id, p.userId) : null;
  if (!org || !role || !tokenAllowsOrg(p, org.id)) return null;
  c.set("orgId", org.id);
  await requireSsoIfEnforced(c, org.id, role);
  return { org, role };
}

/**
 * Enforced SSO (PLAN.md §26): a browser session reaches the org only if it signed in through the org's connection,
 * and a token only if the session that minted it (or approved its device code) did. Otherwise a member blocked in
 * the browser could mint a token and use that instead. Owners are exempt so an org can't lock itself out.
 */
async function requireSsoIfEnforced(c: Context<App>, orgId: string, role: Role): Promise<void> {
  const p = principal(c);
  if (role === "owner" || p.ssoOrgId === orgId) return;
  const conn = await ssoConnection(d1(c.env.DB), orgId);
  // Enforcement is Enterprise: after a downgrade members may sign in with GitHub again (SSO still works).
  if (!conn?.enforced || !(await orgPlanAllows(c, orgId, "enterprise"))) return;
  throw new HTTPException(403, {
    res: Response.json(
      { error: { code: "sso_required", message: "This organization requires signing in with its SSO." } },
      { status: 403 },
    ),
  });
}

// The GitHub Action's `ci` token reads these three to find its repository and the org policy.
app.get("/orgs", requireAuth("read", "sync", "ci"), async (c) => {
  const p = principal(c);
  return c.json({ orgs: (await userOrgs(d1(c.env.DB), p.userId)).filter((o) => tokenAllowsOrg(p, o.id)) });
});

app.post(
  "/orgs",
  requireAuth("admin"),
  requireUnscoped,
  json(z.object({ slug: SLUG, name: z.string().min(1).max(100) })),
  async (c) => {
    const db = d1(c.env.DB);
    const { slug, name } = c.req.valid("json");
    const userId = principal(c).userId;
    const { owned, hadTrial: createdBefore } = await orgAllowance(db, userId);
    const user = await getUser(db, userId);
    // A trial had in an org (or account) since deleted still counts.
    const hadTrial = createdBefore || (!!user && (await trialClaimed(c.env, db, user.github_id)));
    if (owned >= MAX_OWNED_ORGS)
      return apiError(
        c,
        403,
        "org_limit",
        `You already own ${MAX_OWNED_ORGS} organizations, the most one person can.`,
      );
    if (await orgBySlug(db, slug)) return apiError(c, 409, "taken", `The name ${slug} is taken.`);
    // One Team trial per person: their first org has it, later ones start on Free.
    return c.json({ org: await createOrg(db, userId, slug, name, { trial: !hadTrial }) }, 201);
  },
);

app.get("/orgs/:org", requireAuth("read", "sync"), async (c) => {
  const m = await memberOrg(c);
  return m ? c.json({ org: m.org, role: m.role }) : apiError(c, 404, "not_found", "No such org.");
});

/**
 * Deletes an org and everything stored for it (owners only, confirmed by typing its name). Refused while its
 * subscription is still billing: cancel it first, and delete once it has ended.
 */
app.delete(
  "/orgs/:org",
  requireAuth("admin"),
  requireUnscoped,
  json(z.strictObject({ confirm: z.string().max(100) })),
  async (c) => {
    const m = await memberOrg(c);
    if (!m) return apiError(c, 404, "not_found", "No such org.");
    if (m.role !== "owner") return apiError(c, 403, "forbidden", "Only owners delete an organization.");
    if (c.req.valid("json").confirm !== m.org.slug)
      return apiError(c, 400, "confirm_mismatch", "Type the organization's name to confirm.");
    const db = d1(c.env.DB);
    if (await liveSubscription(db, m.org.id))
      return apiError(
        c,
        409,
        "subscription_active",
        "Cancel the subscription in Manage billing first; once it has ended, the organization can be deleted.",
      );
    await deleteOrg(c.env, db, m.org.id);
    return c.json({ ok: true });
  },
);

app.get("/orgs/:org/members", requireAuth("read"), async (c) => {
  const m = await memberOrg(c);
  return m
    ? c.json({ members: await members(d1(c.env.DB), m.org.id) })
    : apiError(c, 404, "not_found", "No such org.");
});

app.get("/orgs/:org/repos", requireAuth("read", "sync", "ci"), async (c) => {
  const m = await memberOrg(c);
  const p = principal(c);
  return m
    ? c.json({ repos: (await orgRepos(d1(c.env.DB), m.org.id)).filter((r) => tokenAllowsRepo(p, r.id)) })
    : apiError(c, 404, "not_found", "No such org.");
});

app.post(
  "/orgs/:org/repos",
  requireAuth("sync", "admin"),
  json(z.object({ repoKey: z.string().regex(/^[0-9a-f]{16,64}$/), displayName: z.string().min(1).max(200) })),
  async (c) => {
    const m = await memberOrg(c);
    if (!m) return apiError(c, 404, "not_found", "No such org.");
    const { repoKey, displayName } = c.req.valid("json");
    const db = d1(c.env.DB);
    const existed = await db.first(
      "SELECT 1 FROM repos WHERE org_id = ? AND repo_key = ?",
      m.org.id,
      repoKey,
    );
    const repo = await linkRepo(db, m.org.id, repoKey, displayName);
    if (!existed)
      await appendAudit(db, m.org.id, "repo.link", principal(c).userId, { repoId: repo.id, displayName });
    return c.json({ repo }, 201);
  },
);

/** The repo in the route, if the caller is a member of its org. */
async function memberRepo(c: Context<App>) {
  const db = d1(c.env.DB);
  const p = principal(c);
  const repo = await repoById(db, c.req.param("repoId") ?? "");
  const role =
    repo && tokenAllowsOrg(p, repo.org_id) && tokenAllowsRepo(p, repo.id)
      ? await roleIn(db, repo.org_id, p.userId)
      : null;
  if (!repo || !role) return null;
  c.set("orgId", repo.org_id);
  await requireSsoIfEnforced(c, repo.org_id, role);
  return repo;
}

app.get("/repos/:repoId", requireAuth("read", "sync"), async (c) => {
  const repo = await memberRepo(c);
  return repo ? c.json({ repo }) : apiError(c, 404, "not_found", "No such repository.");
});

app.get(
  "/repos/:repoId/clashes",
  requireAuth("read", "sync"),
  valid(
    "query",
    z.object({
      state: z.enum(["open", "acknowledged", "resolved"]).optional(),
      since: z.iso.datetime().optional(),
    }),
  ),
  async (c) => {
    const repo = await memberRepo(c);
    if (!repo) return apiError(c, 404, "not_found", "No such repository.");
    const q = c.req.valid("query");
    const rows = await clashHistory(d1(c.env.DB), repo.id, { ...q, limit: 200 });
    return c.json({
      clashes: rows.map(({ lanes_json, ...r }) => ({ ...r, lanes: JSON.parse(lanes_json) as string[] })),
    });
  },
);

/**
 * The room: a WebSocket to the repo's Durable Object. The Worker authenticates; the room trusts only the identity
 * headers set here (any sent by the client are replaced).
 */
app.get("/repos/:repoId/room", requireAuth("sync"), async (c) => {
  const p = principal(c);
  // Browsers send cookies on cross-site WebSocket upgrades: a session may only connect from the dashboard.
  if (p.kind === "session" && c.req.header("Origin") !== c.env.APP_URL)
    return apiError(c, 403, "forbidden", "Connect to the room from the dashboard or with an API token.");
  const [repo, user] = await Promise.all([memberRepo(c), getUser(d1(c.env.DB), p.userId)]);
  if (!repo) return apiError(c, 404, "not_found", "No such repository.");
  if (!(await orgPlanAllows(c, repo.org_id, "team")))
    return planRequired(
      c,
      "team",
      "Team sync needs the Team plan (the trial has ended). Local tools keep working.",
    );
  // Checked after access and plan, so the dashboard's plain-GET probe (a refused upgrade has no status in a
  // browser) learns why it was refused.
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket")
    return apiError(c, 400, "upgrade_required", "Connect with a WebSocket (Upgrade: websocket).");
  const headers = new Headers(c.req.raw.headers);
  for (const h of [...headers.keys()]) if (h.toLowerCase().startsWith("x-lk-")) headers.delete(h);
  headers.set("X-LK-User", p.userId);
  if (p.kind === "token") headers.set("X-LK-Token", p.tokenId);
  // A dashboard socket is tied to its session (stored hashed), so signing out ends its live view too.
  const session = p.kind === "session" ? getCookie(c, sessionCookieName(c.env)) : undefined;
  if (session) headers.set("X-LK-Session", await sha256Hex(session));
  headers.set("X-LK-Login", user?.login ?? "");
  headers.set("X-LK-Repo", repo.id);
  headers.set("X-LK-Org", repo.org_id);
  headers.set("X-LK-Repo-Name", repo.display_name);
  const orgRow = await d1(c.env.DB).first<{ slug: string }>(
    "SELECT slug FROM orgs WHERE id = ?",
    repo.org_id,
  );
  headers.set("X-LK-Org-Slug", orgRow?.slug ?? "");
  return c.env.ROOM.getByName(repo.id).fetch(new Request(c.req.raw.url, { headers }));
});

// ---- plans

function orgPlanAllows(c: Context<App>, orgId: string, needs: Plan): Promise<boolean> {
  return planAllowsFor(c.env, d1(c.env.DB), orgId, needs);
}

/** Owners and admins manage the org. */
const canManage = (role: Role) => role === "owner" || role === "admin";

/**
 * Who may sign people in to the org or vouch for them: SSO, SCIM and verified domains are owner-only, because an
 * admin who controlled them could sign in as anyone the IdP asserts, owners included.
 */
const canManageIdentity = (role: Role) => role === "owner";

app.get("/orgs/:org/billing", requireAuth("read"), async (c) => {
  const m = await memberOrg(c);
  if (!m) return apiError(c, 404, "not_found", "No such org.");
  const db = d1(c.env.DB);
  const now = new Date().toISOString();
  const b = await getBilling(db, m.org.id);
  return c.json({
    billing: {
      ...b,
      effectivePlan: await orgPlan(c.env, db, m.org.id),
      activeDevelopers: await activeDevCount(db, m.org.id, now.slice(0, 7)),
    },
  });
});

/** The org's running Team trial: days left and what Lanekeeper did since it began (null when not on a trial). */
app.get("/orgs/:org/trial", requireAuth("read"), async (c) => {
  const m = await memberOrg(c);
  if (!m) return apiError(c, 404, "not_found", "No such org.");
  return c.json({ trial: await trialSummary(c.env, d1(c.env.DB), m.org.id) });
});

// ---- team cost (PLAN.md §25): usage uploads, rollups, budgets

// ---- surfaces across repositories (ADR 0037): each repository's base-branch surface, and who consumes it

app.put("/repos/:repoId/surface", requireAuth("sync", "ci"), json(RepoSurfaceSchema), async (c) => {
  const repo = await memberRepo(c);
  if (!repo) return apiError(c, 404, "not_found", "No such repository.");
  // Clashes across repositories are a Team feature: below it uploads are accepted and dropped (nothing to retry).
  if (!(await orgPlanAllows(c, repo.org_id, "team"))) return c.json({ ok: true, stored: false });
  const r = await storeSurface(d1(c.env.DB), repo, c.req.valid("json"));
  // Producer rooms whose consumers may have changed reload them; a room that can't be told reloads on its TTL.
  for (const id of r.affected)
    await c.env.ROOM.getByName(id)
      .surfaceChanged()
      .catch((err: unknown) =>
        console.error(`surface: room ${id}: ${err instanceof Error ? err.message : String(err)}`),
      );
  return c.json({ ok: true, stored: r.stored });
});

app.get("/repos/:repoId/consumers", requireAuth("read", "sync", "ci"), async (c) => {
  const repo = await memberRepo(c);
  if (!repo) return apiError(c, 404, "not_found", "No such repository.");
  const refusal = await planRefusal(c, repo.org_id, "team", "Clashes across repositories need");
  if (refusal) return refusal;
  return c.json(await repoConsumers(d1(c.env.DB), repo.id));
});

app.post("/repos/:repoId/usage", requireAuth("sync"), json(UsageUploadSchema), async (c) => {
  const repo = await memberRepo(c);
  if (!repo) return apiError(c, 404, "not_found", "No such repository.");
  const upload = c.req.valid("json");
  const db = d1(c.env.DB);
  // Team cost is Enterprise: below it, uploads are accepted and dropped (nothing stored, nothing to retry).
  if (!(await orgPlanAllows(c, repo.org_id, "enterprise"))) return c.json({ ok: true, rows: 0 });
  await storeUsage(db, repo, principal(c).userId, upload);
  const org = await db.first<{ id: string; name: string; slug: string }>(
    "SELECT id, name, slug FROM orgs WHERE id = ?",
    repo.org_id,
  );
  const month = new Date().toISOString().slice(0, 7);
  if (org && upload.days.some((d) => d.day.startsWith(month))) await checkBudgets(c.env, org, month);
  return c.json({ ok: true, rows: upload.days.length });
});

app.get(
  "/orgs/:org/usage",
  requireAuth("read"),
  valid(
    "query",
    z.object({
      month: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional(),
      by: z.enum(USAGE_GROUPS).default("repo"),
    }),
  ),
  async (c) => {
    const m = await memberOrg(c);
    if (!m) return apiError(c, 404, "not_found", "No such org.");
    const refusal = await planRefusal(c, m.org.id, "enterprise", "Team cost needs");
    if (refusal) return refusal;
    const { month = new Date().toISOString().slice(0, 7), by } = c.req.valid("query");
    // What each developer spends is for owners and admins.
    if (by === "user" && !canManage(m.role))
      return apiError(c, 403, "forbidden", "Only owners and admins see usage per developer.");
    const db = d1(c.env.DB);
    const rows = await usageReport(db, m.org.id, month, by);
    const sum = (k: keyof UsageRow) => rows.reduce((n, r) => n + Number(r[k]), 0);
    return c.json({
      month,
      by,
      rows,
      total: {
        inputTokens: sum("inputTokens"),
        outputTokens: sum("outputTokens"),
        cacheRead: sum("cacheRead"),
        cacheWrite: sum("cacheWrite"),
        costUsd: Math.round(sum("costUsd") * 100) / 100,
      },
      budgets: await budgetStatus(db, m.org.id, month),
    });
  },
);

app.put(
  "/orgs/:org/budgets",
  requireAuth("admin"),
  requireUnscoped,
  json(
    z.strictObject({
      repoId: z.string().min(1).max(64).nullable(),
      monthlyUsd: z.number().positive().max(10_000_000).nullable(),
    }),
  ),
  async (c) => {
    const m = await memberOrg(c);
    if (!m || !canManage(m.role)) return apiError(c, 403, "forbidden", "Only owners and admins set budgets.");
    const refusal = await planRefusal(c, m.org.id, "enterprise", "Budgets need");
    if (refusal) return refusal;
    const { repoId, monthlyUsd } = c.req.valid("json");
    const db = d1(c.env.DB);
    if (repoId) {
      const repo = await repoById(db, repoId);
      if (!repo || repo.org_id !== m.org.id) return apiError(c, 404, "not_found", "No such repository.");
    }
    await setBudget(db, m.org.id, repoId, monthlyUsd, principal(c).userId);
    await appendAudit(db, m.org.id, "budget.update", principal(c).userId, { repoId, monthlyUsd });
    return c.json({ budgets: await budgetStatus(db, m.org.id, new Date().toISOString().slice(0, 7)) });
  },
);

// ---- organization policy (PLAN.md §23): one YAML policy machines enforce ahead of each repository's own

/** Parses and validates policy YAML with the same parser the daemon uses; the error says what's wrong. */
function readPolicy(yaml: string): { policy: Policy; error: string | null } {
  try {
    return parsePolicy(parseYaml(yaml) ?? {});
  } catch (err) {
    return {
      policy: EMPTY_POLICY,
      error: `invalid YAML: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

app.get("/orgs/:org/policy", requireAuth("read", "sync", "ci"), async (c) => {
  const m = await memberOrg(c);
  if (!m) return apiError(c, 404, "not_found", "No such org.");
  // Org policy is Enterprise. Below it machines get no policy and drop the org's rules (fail open); the saved YAML
  // stays and applies again after an upgrade.
  if (!(await orgPlanAllows(c, m.org.id, "enterprise"))) return c.json({ yaml: null, updatedAt: null });
  const row = await d1(c.env.DB).first<{ yaml: string; updated_at: string }>(
    "SELECT yaml, updated_at FROM org_policies WHERE org_id = ?",
    m.org.id,
  );
  return c.json({ yaml: row?.yaml ?? null, updatedAt: row?.updated_at ?? null });
});

app.put(
  "/orgs/:org/policy",
  requireAuth("admin"),
  requireUnscoped,
  json(z.strictObject({ yaml: z.string().min(1).max(200_000) })),
  async (c) => {
    const m = await memberOrg(c);
    if (!m || !canManage(m.role))
      return apiError(c, 403, "forbidden", "Only owners and admins set the policy.");
    const refusal = await planRefusal(c, m.org.id, "enterprise", "Org policies need");
    if (refusal) return refusal;
    const { yaml } = c.req.valid("json");
    const { policy, error } = readPolicy(yaml);
    if (error) return apiError(c, 400, "invalid_policy", error);
    const db = d1(c.env.DB);
    await db.run(
      `INSERT INTO org_policies (org_id, yaml, updated_by, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (org_id) DO UPDATE SET yaml = excluded.yaml, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      m.org.id,
      yaml,
      principal(c).userId,
      new Date().toISOString(),
    );
    await appendAudit(db, m.org.id, "policy.update", principal(c).userId, {
      rules: policy.rules.map((r) => r.id),
    });
    return c.json({ ok: true, rules: policy.rules.map((r) => r.id) });
  },
);

app.delete("/orgs/:org/policy", requireAuth("admin"), requireUnscoped, async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManage(m.role))
    return apiError(c, 403, "forbidden", "Only owners and admins set the policy.");
  const db = d1(c.env.DB);
  await db.run("DELETE FROM org_policies WHERE org_id = ?", m.org.id);
  await appendAudit(db, m.org.id, "policy.remove", principal(c).userId);
  return c.json({ ok: true });
});

/**
 * The dashboard's policy test: what an edit to `file` by `agentKind` would trigger under a draft (or the saved)
 * policy, with the evaluator the daemon uses. Claims and other lanes live on machines, so `require` and `limit`
 * rules are judged as if this edit held no claim and no other lane touched the path.
 */
app.post(
  "/orgs/:org/policy/test",
  requireAuth("read"),
  json(
    z.strictObject({
      yaml: z.string().max(200_000).optional(),
      file: z.string().min(1).max(500),
      agentKind: AgentKindSchema.default("claude-code"),
    }),
  ),
  async (c) => {
    const m = await memberOrg(c);
    if (!m) return apiError(c, 404, "not_found", "No such org.");
    const refusal = await planRefusal(c, m.org.id, "enterprise", "Org policies need");
    if (refusal) return refusal;
    const body = c.req.valid("json");
    const yaml =
      body.yaml ??
      (await d1(c.env.DB).first<{ yaml: string }>("SELECT yaml FROM org_policies WHERE org_id = ?", m.org.id))
        ?.yaml ??
      "";
    const { policy, error } = readPolicy(yaml || "{}");
    if (error) return apiError(c, 400, "invalid_policy", error);
    return c.json({
      decisions: evaluateEdit(policy, {
        file: body.file,
        agentKind: body.agentKind,
        laneId: "dashboard",
        heldClaims: [],
        lanes: [],
      }),
      ci: evaluateCi(policy),
    });
  },
);

// ---- verified domains (PLAN.md §26; ADR 0018)

app.get("/orgs/:org/domains", requireAuth("read"), async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManage(m.role))
    return apiError(c, 403, "forbidden", "Only owners and admins manage domains.");
  const refusal = await planRefusal(c, m.org.id, "enterprise", "Verified domains need");
  if (refusal) return refusal;
  const rows = await d1(c.env.DB).all<DomainRow>(
    "SELECT domain, token, created_at, verified_at FROM org_domains WHERE org_id = ? ORDER BY domain",
    m.org.id,
  );
  return c.json({
    domains: rows.map((r) => ({ domain: r.domain, verifiedAt: r.verified_at, record: recordFor(r) })),
  });
});

app.post(
  "/orgs/:org/domains",
  requireAuth("admin"),
  requireUnscoped,
  json(
    z.strictObject({ domain: z.string().trim().toLowerCase().regex(DOMAIN_RE, "a domain like example.com") }),
  ),
  async (c) => {
    const m = await memberOrg(c);
    if (!m || !canManageIdentity(m.role)) return apiError(c, 403, "forbidden", "Only owners manage domains.");
    const refusal = await planRefusal(c, m.org.id, "enterprise", "Verified domains need");
    if (refusal) return refusal;
    const db = d1(c.env.DB);
    const row = await addDomain(db, m.org.id, c.req.valid("json").domain, principal(c).userId);
    await appendAudit(db, m.org.id, "domain.add", principal(c).userId, { domain: row.domain });
    return c.json({ domain: row.domain, verifiedAt: row.verified_at, record: recordFor(row) }, 201);
  },
);

app.post("/orgs/:org/domains/:domain/verify", requireAuth("admin"), requireUnscoped, async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManageIdentity(m.role)) return apiError(c, 403, "forbidden", "Only owners manage domains.");
  const refusal = await planRefusal(c, m.org.id, "enterprise", "Verified domains need");
  if (refusal) return refusal;
  const db = d1(c.env.DB);
  const row = await db.first<DomainRow>(
    "SELECT domain, token, created_at, verified_at FROM org_domains WHERE org_id = ? AND domain = ?",
    m.org.id,
    c.req.param("domain").toLowerCase(),
  );
  if (!row) return apiError(c, 404, "not_found", "Add the domain first.");
  if (row.verified_at) return c.json({ verified: true });
  const r = await verifyDomain(c.env, db, m.org.id, row);
  if (r === "verified") {
    await appendAudit(db, m.org.id, "domain.verify", principal(c).userId, { domain: row.domain });
    return c.json({ verified: true });
  }
  if (r === "taken")
    return apiError(c, 409, "taken", `Another organization has already verified ${row.domain}.`);
  if (r === "not_found")
    return apiError(
      c,
      400,
      "not_verified",
      `No TXT record ${recordFor(row).value} at ${recordFor(row).name} yet. DNS changes can take a few minutes.`,
    );
  return apiError(c, 400, "dns_error", `Couldn't check ${row.domain}: ${r.error}. Try again shortly.`);
});

app.delete("/orgs/:org/domains/:domain", requireAuth("admin"), requireUnscoped, async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManageIdentity(m.role)) return apiError(c, 403, "forbidden", "Only owners manage domains.");
  const db = d1(c.env.DB);
  const domain = c.req.param("domain").toLowerCase();
  const r = await db.run("DELETE FROM org_domains WHERE org_id = ? AND domain = ?", m.org.id, domain);
  if (r.changes === 0) return apiError(c, 404, "not_found", "No such domain.");
  await appendAudit(db, m.org.id, "domain.remove", principal(c).userId, { domain });
  return c.json({ ok: true });
});

// ---- SCIM directory sync (PLAN.md §26; ADR 0018): the SCIM API itself is scim.ts

app.route("/scim/v2", scim);

app.get("/orgs/:org/scim", requireAuth("read"), async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManage(m.role)) return apiError(c, 403, "forbidden", "Only owners and admins manage SCIM.");
  const refusal = await planRefusal(c, m.org.id, "enterprise", "SCIM needs");
  if (refusal) return refusal;
  const row = await d1(c.env.DB).first<{ created_at: string; last_used_at: string | null }>(
    "SELECT created_at, last_used_at FROM scim_tokens WHERE org_id = ?",
    m.org.id,
  );
  return c.json({
    enabled: Boolean(row),
    baseUrl: `${c.env.API_URL}/v1/scim/v2`,
    createdAt: row?.created_at ?? null,
    lastUsedAt: row?.last_used_at ?? null,
  });
});

app.post("/orgs/:org/scim/token", requireAuth("admin"), requireUnscoped, async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManageIdentity(m.role)) return apiError(c, 403, "forbidden", "Only owners manage SCIM.");
  const refusal = await planRefusal(c, m.org.id, "enterprise", "SCIM needs");
  if (refusal) return refusal;
  const db = d1(c.env.DB);
  const token = await createScimToken(db, m.org.id, principal(c).userId);
  await appendAudit(db, m.org.id, "scim.enable", principal(c).userId);
  return c.json({ token, baseUrl: `${c.env.API_URL}/v1/scim/v2` }, 201);
});

app.delete("/orgs/:org/scim", requireAuth("admin"), requireUnscoped, async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManageIdentity(m.role)) return apiError(c, 403, "forbidden", "Only owners manage SCIM.");
  const db = d1(c.env.DB);
  await db.run("DELETE FROM scim_tokens WHERE org_id = ?", m.org.id);
  await appendAudit(db, m.org.id, "scim.disable", principal(c).userId);
  return c.json({ ok: true });
});

// ---- audit log (PLAN.md §24): owners and admins read, verify and export it

app.get(
  "/orgs/:org/audit",
  requireAuth("read"),
  valid(
    "query",
    z.object({
      after: z.coerce.number().int().min(0).optional(),
      limit: z.coerce.number().int().min(1).max(1000).default(200),
      type: z.string().max(40).optional(),
    }),
  ),
  async (c) => {
    const m = await memberOrg(c);
    if (!m || !canManage(m.role))
      return apiError(c, 403, "forbidden", "Only owners and admins see the audit log.");
    const refusal = await planRefusal(c, m.org.id, "enterprise", "The audit log needs");
    if (refusal) return refusal;
    const q = c.req.valid("query");
    const db = d1(c.env.DB);
    return c.json({
      events: await listAudit(db, m.org.id, {
        limit: q.limit,
        ...(q.after !== undefined ? { afterSeq: q.after } : {}),
        ...(q.type ? { type: q.type } : {}),
      }),
      retentionDays: await retentionDays(db, m.org.id, await orgPlan(c.env, db, m.org.id)),
    });
  },
);

/**
 * Verifies the chain a part at a time (VERIFY_PAGE events per request): an answer with `next` has more to check, and
 * the next request continues from it (`after` and `hash`, the last checked event), so no request hashes the whole log.
 */
app.get(
  "/orgs/:org/audit/verify",
  requireAuth("read"),
  valid(
    "query",
    z.object({
      after: z.coerce.number().int().min(0).optional(),
      hash: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional(),
    }),
  ),
  async (c) => {
    const m = await memberOrg(c);
    if (!m || !canManage(m.role))
      return apiError(c, 403, "forbidden", "Only owners and admins see the audit log.");
    const refusal = await planRefusal(c, m.org.id, "enterprise", "The audit log needs");
    if (refusal) return refusal;
    const { after, hash } = c.req.valid("query");
    if ((after === undefined) !== (hash === undefined))
      return apiError(
        c,
        400,
        "bad_request",
        "Send after and hash together (from the previous answer's next).",
      );
    return c.json(
      await verifyAudit(
        d1(c.env.DB),
        m.org.id,
        after !== undefined && hash ? { seq: after, hash } : undefined,
      ),
    );
  },
);

/** Most events one export file holds; a longer log is exported in parts (`after`, from X-Next-After). */
export const EXPORT_MAX_EVENTS = 20_000;

app.get(
  "/orgs/:org/audit/export",
  requireAuth("read"),
  valid(
    "query",
    z.object({
      format: z.enum(["jsonl", "csv"]).default("jsonl"),
      after: z.coerce.number().int().min(0).default(0),
    }),
  ),
  async (c) => {
    const m = await memberOrg(c);
    if (!m || !canManage(m.role))
      return apiError(c, 403, "forbidden", "Only owners and admins see the audit log.");
    const refusal = await planRefusal(c, m.org.id, "enterprise", "The audit log needs");
    if (refusal) return refusal;
    const { format, after: from } = c.req.valid("query");
    const db = d1(c.env.DB);
    const events = [];
    let more = false;
    for (let after = from; ; ) {
      const page = await listAudit(db, m.org.id, { afterSeq: after, limit: 5000 });
      if (page.length === 0) break;
      if (events.length + page.length > EXPORT_MAX_EVENTS) {
        events.push(...page.slice(0, EXPORT_MAX_EVENTS - events.length));
        more = true;
        break;
      }
      events.push(...page);
      after = page.at(-1)!.seq;
    }
    const day = new Date().toISOString().slice(0, 10);
    const part = from ? `-after-${from}` : "";
    return c.body(format === "csv" ? auditCsv(events) : auditJsonl(events), 200, {
      "Content-Type": format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson",
      "Content-Disposition": `attachment; filename="lanekeeper-audit-${m.org.slug}-${day}${part}.${format}"`,
      ...(more
        ? { "X-Next-After": String(events.at(-1)!.seq), "Access-Control-Expose-Headers": "X-Next-After" }
        : {}),
    });
  },
);

app.put(
  "/orgs/:org/audit/settings",
  requireAuth("admin"),
  requireUnscoped,
  json(z.strictObject({ retentionDays: z.number().int().min(30).max(3650) })),
  async (c) => {
    const m = await memberOrg(c);
    if (!m || m.role !== "owner") return apiError(c, 403, "forbidden", "Only owners change audit retention.");
    const refusal = await planRefusal(c, m.org.id, "enterprise", "Audit retention needs");
    if (refusal) return refusal;
    const db = d1(c.env.DB);
    const { retentionDays: days } = c.req.valid("json");
    await setRetention(db, m.org.id, days);
    await appendAudit(db, m.org.id, "audit.retention", principal(c).userId, { retentionDays: days });
    return c.json({ retentionDays: days });
  },
);

// ---- overview: live counts from each repository's room

app.get("/orgs/:org/overview", requireAuth("read"), async (c) => {
  const m = await memberOrg(c);
  if (!m) return apiError(c, 404, "not_found", "No such org.");
  const repos = await orgRepos(d1(c.env.DB), m.org.id);
  const rows = await Promise.all(
    repos.map(async (r) => ({ ...r, live: await c.env.ROOM.getByName(r.id).summary() })),
  );
  return c.json({ repos: rows });
});

// ---- members and invites

app.get("/orgs/:org/invites", requireAuth("read"), async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManage(m.role)) return apiError(c, 404, "not_found", "No such org.");
  return c.json({ invites: await listInvites(d1(c.env.DB), m.org.id) });
});

app.post(
  "/orgs/:org/invites",
  requireAuth("admin"),
  requireUnscoped,
  json(
    z.object({
      githubLogin: z.string().regex(/^[A-Za-z0-9-]{1,39}$/),
      role: z.enum(["admin", "member"]).default("member"),
    }),
  ),
  async (c) => {
    const m = await memberOrg(c);
    if (!m || !canManage(m.role)) return apiError(c, 403, "forbidden", "Only owners and admins can invite.");
    const { githubLogin, role } = c.req.valid("json");
    const db = d1(c.env.DB);
    const inv = await createInvite(db, m.org.id, githubLogin, role, principal(c).userId);
    await appendAudit(db, m.org.id, "member.invite", principal(c).userId, { githubLogin, role });
    return c.json({ id: inv.id, url: `${c.env.APP_URL}/invite/${inv.token}` }, 201);
  },
);

app.delete("/orgs/:org/invites/:id", requireAuth("admin"), requireUnscoped, async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManage(m.role))
    return apiError(c, 403, "forbidden", "Only owners and admins withdraw invites.");
  const db = d1(c.env.DB);
  const id = c.req.param("id");
  if (!(await revokeInvite(db, m.org.id, id))) return apiError(c, 404, "not_found", "No such invite.");
  await appendAudit(db, m.org.id, "member.invite_revoke", principal(c).userId, { inviteId: id });
  return c.json({ ok: true });
});

app.post(
  "/invites/accept",
  requireAuth(),
  json(z.object({ token: z.string().min(1).max(100) })),
  async (c) => {
    const p = principal(c);
    if (p.kind !== "session")
      return apiError(c, 403, "forbidden", "Accept invites from a signed-in browser.");
    const db = d1(c.env.DB);
    const user = await getUser(db, p.userId);
    const orgId = user ? await acceptInvite(db, c.req.valid("json").token, user) : null;
    if (orgId && user) await appendAudit(db, orgId, "member.join", user.id, { login: user.login });
    return orgId
      ? c.json({ ok: true })
      : apiError(
          c,
          404,
          "not_found",
          "This invite is unknown, expired, withdrawn, or for a different GitHub account.",
        );
  },
);

app.delete("/orgs/:org/members/:userId", requireAuth("admin"), requireUnscoped, async (c) => {
  const m = await memberOrg(c);
  const target = c.req.param("userId");
  if (!m || (!canManage(m.role) && target !== principal(c).userId))
    return apiError(c, 403, "forbidden", "Only owners and admins can remove other members.");
  // As with role changes: only owners remove owners (anyone may still leave).
  if (m.role !== "owner" && target !== principal(c).userId)
    if ((await roleIn(d1(c.env.DB), m.org.id, target)) === "owner")
      return apiError(c, 403, "forbidden", "Only owners remove owners.");
  const r = await removeMember(d1(c.env.DB), m.org.id, target);
  if (r === "last_owner") return apiError(c, 409, "last_owner", "An org needs at least one owner.");
  if (r === "removed")
    await appendAudit(d1(c.env.DB), m.org.id, "member.remove", principal(c).userId, { userId: target });
  return r === "removed" ? c.json({ ok: true }) : apiError(c, 404, "not_found", "No such member.");
});

/**
 * Changes a member's role. Owners can set any role; admins only move people between member and admin (they can't
 * make an owner or change one). The org always keeps an owner.
 */
app.patch(
  "/orgs/:org/members/:userId",
  requireAuth("admin"),
  requireUnscoped,
  json(z.strictObject({ role: z.enum(["owner", "admin", "member"]) })),
  async (c) => {
    const m = await memberOrg(c);
    if (!m || !canManage(m.role))
      return apiError(c, 403, "forbidden", "Only owners and admins change roles.");
    const db = d1(c.env.DB);
    const target = c.req.param("userId");
    const { role } = c.req.valid("json");
    if (m.role !== "owner") {
      const current = await roleIn(db, m.org.id, target);
      if (role === "owner" || current === "owner")
        return apiError(c, 403, "forbidden", "Only owners make or change owners.");
    }
    const r = await setMemberRole(db, m.org.id, target, role);
    if (r === "not_found") return apiError(c, 404, "not_found", "No such member.");
    if (r === "last_owner") return apiError(c, 409, "last_owner", "An org needs at least one owner.");
    await appendAudit(db, m.org.id, "member.role", principal(c).userId, { userId: target, role });
    return c.json({ ok: true });
  },
);

// ---- CI reports from the GitHub Action, and history

app.post(
  "/repos/:repoId/ci-report",
  requireAuth("ci"),
  json(
    z.object({
      prNumber: z.number().int().positive(),
      headSha: z.string().regex(/^[0-9a-f]{40}$/),
      verdict: z.enum(["safe", "coordinate", "breaks"]),
      report: z.record(z.string(), z.unknown()),
      /** The pull request's blast-radius triage (PLAN-V3 F1), strictly validated: a tier that hides its reasons is refused. */
      triage: TriageReportSchema.optional(),
    }),
  ),
  async (c) => {
    const repo = await memberRepo(c);
    if (!repo) return apiError(c, 404, "not_found", "No such repository.");
    const refusal = await planRefusal(c, repo.org_id, "team", "CI reports in the dashboard need");
    if (refusal) return refusal;
    const body = c.req.valid("json");
    // Stored with the report (no schema change); the list route hands it back as the row's own field.
    const json = JSON.stringify(body.triage ? { ...body.report, triage: body.triage } : body.report);
    if (json.length > 256_000) return apiError(c, 400, "too_large", "Reports are limited to 256 KB.");
    const db = d1(c.env.DB);
    const before = (await latestCiReports(db, repo.id)).find((r) => r.pr_number === body.prNumber);
    await addCiReport(db, {
      repoId: repo.id,
      prNumber: body.prNumber,
      headSha: body.headSha,
      verdict: body.verdict,
      json,
    });
    await appendAudit(db, repo.org_id, "ci.verdict", actorOf(principal(c)), {
      repoId: repo.id,
      prNumber: body.prNumber,
      headSha: body.headSha,
      verdict: body.verdict,
    });
    if (body.verdict === "breaks" && before?.verdict !== "breaks") {
      const org = await db.first<{ slug: string }>("SELECT slug FROM orgs WHERE id = ?", repo.org_id);
      const summary =
        typeof body.report.summary === "string" ? body.report.summary : "See the checks for the clash.";
      inBackground(
        executionContext(c),
        notify(
          c.env,
          repo.org_id,
          "ciBreaks",
          `ci:${repo.id}:${body.prNumber}:${body.headSha}`,
          ciBreakMessage(
            { displayName: repo.display_name },
            body.prNumber,
            summary,
            `${c.env.APP_URL}/${org?.slug ?? ""}/repos/${repo.id}/checks`,
          ),
        ),
      );
    }
    return c.json({ ok: true }, 201);
  },
);

app.get("/repos/:repoId/ci-reports", requireAuth("read"), async (c) => {
  const repo = await memberRepo(c);
  if (!repo) return apiError(c, 404, "not_found", "No such repository.");
  const refusal = await planRefusal(c, repo.org_id, "team", "CI reports in the dashboard need");
  if (refusal) return refusal;
  const rows = await latestCiReports(d1(c.env.DB), repo.id);
  return c.json({
    reports: rows.map(({ json, ...r }) => {
      const { triage, ...report } = JSON.parse(json) as Record<string, unknown>;
      // Reports from Actions before triage (or a stored value that no longer validates) carry none.
      const parsed = triage === undefined ? undefined : TriageReportSchema.safeParse(triage);
      return { ...r, report, ...(parsed?.success ? { triage: parsed.data } : {}) };
    }),
  });
});

// ---- the landing queue (M16, ADR 0032): the Action runs it in the customer's CI and keeps its state here

/** Which base branch's queue: the one named, else the one written last, else `main` until the Action's first run. */
const BaseQuery = z.object({ base: z.string().min(1).max(255).optional() });

/**
 * Tells the org's Slack channel what one queue write landed, took out, or left waiting for an approval (ADR 0012,
 * amended for M16 and M19). Runs after the
 * response; a failure is logged and changes nothing (notify itself never throws).
 */
async function announceLanding(
  env: AppEnv,
  repo: { id: string; org_id: string; display_name: string },
  stored: LandingQueue,
  saved: LandingQueue,
): Promise<void> {
  try {
    const told = newlyFinal(stored, saved).filter(landingNotifies);
    const waiting = newlyWaiting(stored, saved);
    if (!told.length && !waiting.length) return;
    const org = await d1(env.DB).first<{ slug: string }>("SELECT slug FROM orgs WHERE id = ?", repo.org_id);
    const link = `${env.APP_URL}/${org?.slug ?? ""}/repos/${repo.id}/landing`;
    for (const e of told)
      await notify(
        env,
        repo.org_id,
        "landing",
        `land:${repo.id}:${saved.baseRef}:${e.pr}:${e.enqueuedAt}:${e.state}`,
        landingMessage({ displayName: repo.display_name }, saved.baseRef, e, link),
      );
    for (const e of waiting)
      await notify(
        env,
        repo.org_id,
        "landing",
        `land:${repo.id}:${saved.baseRef}:${e.pr}:${e.enqueuedAt}:waiting_approval`,
        approvalMessage({ displayName: repo.display_name }, saved.baseRef, e, link),
      );
  } catch (err) {
    console.error(`slack: landing for repo ${repo.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The repository in the route for a queue route: a member's, on the Team plan; otherwise the refusal. */
async function queueRepo(c: Context<App>) {
  const repo = await memberRepo(c);
  if (!repo) return apiError(c, 404, "not_found", "No such repository.");
  if (!(await orgPlanAllows(c, repo.org_id, "team")))
    return planRequired(
      c,
      "team",
      "The landing queue needs the Team plan (the trial has ended). The Action keeps running its checks.",
    );
  return repo;
}

app.get("/repos/:repoId/queue", requireAuth("read", "ci"), valid("query", BaseQuery), async (c) => {
  const repo = await queueRepo(c);
  if (repo instanceof Response) return repo;
  const db = d1(c.env.DB);
  const base = c.req.valid("query").base ?? (await latestBase(db, repo.id)) ?? "main";
  return c.json(await readQueue(db, repo.id, base));
});

/** A refused queue write carries the stored queue, so the Action can read it and start again. */
const queueConflict = (c: Context<App>, code: string, message: string, queue: LandingQueue) =>
  c.json({ error: { code, message }, queue }, 409);

app.put("/repos/:repoId/queue", requireAuth("ci"), json(LandingQueueSchema), async (c) => {
  // People change the queue through the dashboard's moves below, which the server makes itself.
  if (principal(c).kind === "session")
    return apiError(
      c,
      403,
      "forbidden",
      "Use Approve, Land and Remove; the Action writes the queue with a ci token.",
    );
  const repo = await queueRepo(c);
  if (repo instanceof Response) return repo;
  const next = c.req.valid("json");
  const db = d1(c.env.DB);
  const stored = await readQueue(db, repo.id, next.baseRef);
  if (next.version !== stored.version)
    return queueConflict(c, "stale_version", "The queue changed since it was read; read it again.", stored);
  const refused = refuseWrite(stored, next);
  if (refused) return queueConflict(c, "bad_move", refused, stored);
  const saved = await writeQueue(db, repo.org_id, actorOf(principal(c)), stored, next);
  if (!saved)
    return queueConflict(
      c,
      "stale_version",
      "The queue changed since it was read; read it again.",
      await readQueue(db, repo.id, next.baseRef),
    );
  inBackground(executionContext(c), announceLanding(c.env, repo, stored, saved));
  return c.json(saved);
});

app.get(
  "/repos/:repoId/queue/events",
  requireAuth("read", "ci"),
  valid("query", z.object({ since: z.iso.datetime().optional() })),
  async (c) => {
    const repo = await queueRepo(c);
    if (repo instanceof Response) return repo;
    const since = c.req.valid("query").since ?? new Date(Date.now() - 30 * 86_400_000).toISOString();
    return c.json({ events: await listEvents(d1(c.env.DB), repo.id, since) });
  },
);

/**
 * The dashboard's Approve (owners and admins), Land and Remove (any member): the server makes the move on the stored
 * queue with the same version check as the Action's writes, so a click and a workflow run can't both win.
 */
app.post(
  "/repos/:repoId/queue/:pr/:action{approve|land|remove}",
  requireAuth(),
  valid("query", BaseQuery),
  async (c) => {
    const p = principal(c);
    if (p.kind !== "session")
      return apiError(
        c,
        403,
        "forbidden",
        "Approve, land and remove from the dashboard; the Action writes with PUT.",
      );
    const pr = Number(c.req.param("pr"));
    if (!Number.isSafeInteger(pr) || pr <= 0)
      return apiError(c, 400, "bad_request", "pr: a pull request number.");
    const action = c.req.param("action") as DashboardAction;
    const repo = await queueRepo(c);
    if (repo instanceof Response) return repo;
    const db = d1(c.env.DB);
    let login: string | undefined;
    if (action === "approve") {
      const role = await roleIn(db, repo.org_id, p.userId);
      if (!role || !canManage(role))
        return apiError(
          c,
          403,
          "forbidden",
          "Only owners and admins approve here; anyone can approve on GitHub.",
        );
      const user = await getUser(db, p.userId);
      // approvedBy is a GitHub login; SSO-only accounts (negative ids) approve with a review on GitHub instead.
      if (!user || user.github_id <= 0)
        return apiError(
          c,
          403,
          "forbidden",
          "Approve with a GitHub account, or with an approving review on GitHub.",
        );
      login = user.login;
    }
    let checked: { headSha: string; tier?: NonNullable<LandingQueue["entries"][number]["tier"]> } | undefined;
    if (action === "land") {
      const row = (await latestCiReports(db, repo.id)).find((r) => r.pr_number === pr);
      if (row) {
        const triage = TriageReportSchema.safeParse((JSON.parse(row.json) as { triage?: unknown }).triage);
        checked = { headSha: row.head_sha, ...(triage.success ? { tier: triage.data.tier } : {}) };
      }
    }
    const base = c.req.valid("query").base ?? (await latestBase(db, repo.id)) ?? "main";
    // A workflow run may write in between; read and apply again a few times before giving up.
    for (let attempt = 0; attempt < 3; attempt++) {
      const stored = await readQueue(db, repo.id, base);
      const moved = dashboardMove(stored, action, pr, {
        now: new Date().toISOString(),
        ...(login ? { login } : {}),
        ...(checked ? { checked } : {}),
      });
      if ("status" in moved) return apiError(c, moved.status, moved.code, moved.message);
      const next = LandingQueueSchema.parse(moved);
      const saved = await writeQueue(db, repo.org_id, actorOf(p), stored, next);
      if (!saved) continue;
      inBackground(executionContext(c), announceLanding(c.env, repo, stored, saved));
      if (action !== "remove")
        await appendAudit(
          db,
          repo.org_id,
          action === "land" ? "queue.joined" : "queue.approved",
          actorOf(p),
          {
            repoId: repo.id,
            baseRef: base,
            prNumber: pr,
          },
        );
      return c.json(saved);
    }
    return apiError(c, 409, "stale_version", "The queue kept changing; try again.");
  },
);

/** The weekly team report (M19): what Lanekeeper caught and landed for the org in one ISO week. Team plan. */
app.get(
  "/orgs/:org/report",
  requireAuth("read"),
  valid(
    "query",
    z.object({
      week: z
        .string()
        .regex(/^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/)
        .optional(),
    }),
  ),
  async (c) => {
    const m = await memberOrg(c);
    if (!m) return apiError(c, 404, "not_found", "No such org.");
    if (!(await orgPlanAllows(c, m.org.id, "team")))
      return planRequired(c, "team", "The weekly report needs the Team plan.");
    const range = isoWeek(c.req.valid("query").week, new Date());
    return c.json(await weeklyReport(d1(c.env.DB), m.org.id, range));
  },
);

app.get(
  "/repos/:repoId/history",
  requireAuth("read"),
  valid("query", z.object({ days: z.coerce.number().int().min(1).max(365).default(7) })),
  async (c) => {
    const repo = await memberRepo(c);
    if (!repo) return apiError(c, 404, "not_found", "No such repository.");
    const { days } = c.req.valid("query");
    if (days > 7 && !(await orgPlanAllows(c, repo.org_id, "team")))
      return planRequired(c, "team", "History beyond 7 days needs the Team plan.");
    return c.json({ days, ...(await historyStats(d1(c.env.DB), repo.id, days)) });
  },
);

// ---- billing: Paddle checkout, portal and webhooks

/** The configured Paddle price ids (PADDLE_PRICE_ENTERPRISE is a comma-separated list). */
export function paddlePrices(e: App["Bindings"]): PaddleConfig["prices"] {
  return {
    teamMonth: e.PADDLE_PRICE_TEAM_MONTH,
    teamYear: e.PADDLE_PRICE_TEAM_YEAR,
    enterprise: (e.PADDLE_PRICE_ENTERPRISE ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean),
  };
}

/**
 * Paddle, when it is fully configured. There is no default API URL: PADDLE_API_URL names the live API or the
 * sandbox explicitly, so a server can't quietly take sandbox (test card) payments as real ones.
 */
function billingProvider(c: Context<App>): BillingProvider | null {
  const e = c.env;
  if (!e.PADDLE_API_URL || !e.PADDLE_API_KEY || !e.PADDLE_WEBHOOK_SECRET) return null;
  return paddle({
    apiUrl: e.PADDLE_API_URL,
    apiKey: e.PADDLE_API_KEY,
    webhookSecret: e.PADDLE_WEBHOOK_SECRET,
    prices: paddlePrices(e),
  });
}

app.post(
  "/orgs/:org/billing/checkout",
  requireAuth("admin"),
  requireUnscoped,
  json(z.object({ interval: z.enum(["month", "year"]).default("month") })),
  async (c) => {
    const m = await memberOrg(c);
    if (!m || !canManage(m.role))
      return apiError(c, 403, "forbidden", "Only owners and admins manage billing.");
    const provider = billingProvider(c);
    if (!provider) return apiError(c, 500, "not_configured", "Billing isn't configured on this server.");
    const db = d1(c.env.DB);
    const sub = await subscriptionFor(db, m.org.id);
    const seats = await activeDevCount(db, m.org.id, new Date().toISOString().slice(0, 7));
    const { url, transactionId } = await provider.createCheckout(
      { id: m.org.id, customerId: sub?.provider_customer_id ?? null },
      "team",
      c.req.valid("json").interval,
      seats,
    );
    // The subscription this checkout creates is bound to this org (see the webhook).
    await recordCheckout(db, m.org.id, transactionId);
    return c.json({ url });
  },
);

app.post("/orgs/:org/billing/portal", requireAuth("admin"), requireUnscoped, async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManage(m.role))
    return apiError(c, 403, "forbidden", "Only owners and admins manage billing.");
  const provider = billingProvider(c);
  if (!provider) return apiError(c, 500, "not_configured", "Billing isn't configured on this server.");
  const sub = await subscriptionFor(d1(c.env.DB), m.org.id);
  if (!sub?.provider_customer_id)
    return apiError(c, 404, "no_subscription", "This org has no subscription yet.");
  return c.json({ url: await provider.portalUrl(sub.provider_customer_id, sub.provider_sub_id) });
});

/**
 * Paddle notifications: verified, deduplicated by event id, applied in occurred_at order. A subscription belongs to
 * the org whose checkout (opened here) created it: `custom_data.org_id` alone is not trusted, since anyone can pay
 * for a subscription that names another org and later cancel it to downgrade that org.
 */
app.post("/webhooks/paddle", async (c) => {
  const raw = await c.req.text();
  const secret = c.env.PADDLE_WEBHOOK_SECRET ?? "";
  if (!(await verifyPaddleSignature(c.req.header("Paddle-Signature"), raw, secret)))
    return apiError(c, 401, "bad_signature", "Signature check failed.");
  const prices = paddlePrices(c.env);
  // Without price ids no subscription can be classified; Paddle retries until the server is configured.
  if (!pricesConfigured(prices)) {
    console.error(
      "paddle: a webhook arrived but no PADDLE_PRICE_TEAM_* is configured; answering 500 so it retries",
    );
    return apiError(c, 500, "not_configured", "Billing prices aren't configured on this server.");
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return apiError(c, 400, "bad_request", "Not JSON.");
  }
  const t = translatePaddleEvent(body, { prices });
  const db = d1(c.env.DB);
  // Acknowledge events that aren't about an org's subscription; Paddle retries anything else.
  if (!t) return c.json({ ok: true, ignored: true });
  if (!(await db.first("SELECT 1 FROM orgs WHERE id = ?", t.orgId))) {
    console.warn(`paddle: event ${t.eventId} names unknown org ${t.orgId}`);
    return c.json({ ok: true, ignored: true });
  }
  const boundTo = t.subscriptionId ? await subscriptionOrg(db, t.subscriptionId) : null;
  if (boundTo && boundTo !== t.orgId) {
    console.warn(
      `paddle: event ${t.eventId} names org ${t.orgId}, but its subscription belongs to another org`,
    );
    return c.json({ ok: true, ignored: true });
  }
  if (!boundTo) {
    const opened = t.created && t.transactionId ? await checkoutOrg(db, t.transactionId) : null;
    if (opened !== t.orgId) {
      if (t.event.kind === "subscription" && !t.created)
        // Likely an update that overtook its subscription.created: Paddle retries it after the binding exists.
        return apiError(c, 409, "unknown_subscription", "This subscription isn't bound to an org yet.");
      console.warn(`paddle: event ${t.eventId} isn't from a checkout opened for org ${t.orgId}; ignored`);
      return c.json({ ok: true, ignored: true });
    }
  }
  if (!(await firstDelivery(db, "paddle", t.eventId))) return c.json({ ok: true, duplicate: true });
  let next: Billing;
  try {
    const current = await getBilling(db, t.orgId);
    next = applyBillingEvent(current, t.event);
    // An out-of-order (older) event changes nothing; don't let its provider ids revert the newer ones.
    if (next === current) return c.json({ ok: true, stale: true });
    await saveBilling(db, t.orgId, next, {
      name: "paddle",
      customerId: t.customerId,
      subscriptionId: t.subscriptionId,
      priceId: t.priceId,
    });
  } catch (err) {
    // The change wasn't stored: forget the delivery so Paddle's retry applies it instead of being a duplicate.
    await forgetDelivery(db, "paddle", t.eventId).catch((e) =>
      console.error(`paddle: could not release event ${t.eventId} for retry: ${String(e)}`),
    );
    throw err;
  }
  await appendAudit(db, t.orgId, "billing.update", "system", {
    event: t.eventId,
    status: next.status,
    plan: next.plan,
    seats: next.seats,
  });
  return c.json({ ok: true });
});

// ---- Slack

async function slackInstall(c: Context<App>, orgId: string) {
  return d1(c.env.DB).first<{
    team_name: string;
    bot_token_enc: string;
    channel_id: string | null;
    channel_name: string | null;
    settings_json: string;
  }>(
    "SELECT team_name, bot_token_enc, channel_id, channel_name, settings_json FROM slack_installs WHERE org_id = ?",
    orgId,
  );
}

app.get("/orgs/:org/slack", requireAuth("read"), async (c) => {
  const m = await memberOrg(c);
  if (!m) return apiError(c, 404, "not_found", "No such org.");
  const refusal = await planRefusal(c, m.org.id, "team", "Slack needs");
  if (refusal) return refusal;
  const i = await slackInstall(c, m.org.id);
  return c.json({
    available: Boolean(c.env.SLACK_CLIENT_ID && secretsKey(c.env.SECRETS_KEY)),
    installed: Boolean(i),
    ...(i
      ? {
          team: i.team_name,
          channel: i.channel_id ? { id: i.channel_id, name: i.channel_name } : null,
          settings: parseSettings(i.settings_json),
        }
      : {}),
  });
});

// Like every other Slack change: a signed-in browser or an unscoped admin token (never an org-scoped ci or read one).
app.get("/orgs/:org/slack/install", requireAuth("admin"), requireUnscoped, async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManage(m.role)) return apiError(c, 403, "forbidden", "Only owners and admins connect Slack.");
  const refusal = await planRefusal(c, m.org.id, "team", "Slack needs");
  if (refusal) return refusal;
  const key = secretsKey(c.env.SECRETS_KEY);
  if (!c.env.SLACK_CLIENT_ID || !key)
    return apiError(c, 500, "not_configured", "Slack isn't configured on this server.");
  // The state is also bound to this browser (as the GitHub flow's is): otherwise an admin could send someone
  // else the authorize link and connect that person's Slack workspace to their own org.
  const nonce = newSecret(24);
  const state = await signState(key, "slack-state", `${m.org.id}:${principal(c).userId}:${nonce}`);
  setCookie(c, SLACK_STATE_COOKIE, nonce, {
    httpOnly: true,
    secure: secure(c),
    sameSite: "Lax",
    path: "/",
    maxAge: 600,
  });
  const url = new URL("https://slack.com/oauth/v2/authorize");
  url.searchParams.set("client_id", c.env.SLACK_CLIENT_ID);
  url.searchParams.set("scope", SLACK_SCOPES.join(","));
  url.searchParams.set("redirect_uri", `${c.env.API_URL}/v1/slack/oauth/callback`);
  url.searchParams.set("state", state);
  return c.redirect(url.toString());
});

const SLACK_STATE_COOKIE = "lk_slack_state";

const OAuthAccess = z.object({
  access_token: z.string(),
  team: z.object({ id: z.string(), name: z.string() }),
});

app.get(
  "/slack/oauth/callback",
  rateLimit(oauthCallbackLimit, (c) => `slack-oauth:${clientKey(c)}`),
  async (c) => {
    const e = c.env;
    const key = secretsKey(e.SECRETS_KEY);
    if (!e.SLACK_CLIENT_ID || !e.SLACK_CLIENT_SECRET || !key)
      return apiError(c, 500, "not_configured", "Slack isn't configured.");
    const { code, state, error } = c.req.query();
    const payload = state ? await verifyState(key, "slack-state", state) : null;
    const browserNonce = getCookie(c, SLACK_STATE_COOKIE);
    deleteCookie(c, SLACK_STATE_COOKIE, { path: "/" });
    const [orgId, userId, nonce] = (payload ?? "").split(":") as [string, string, string | undefined];
    if (error || !code || !payload || !nonce || !browserNonce || !safeEqual(browserNonce, nonce))
      return apiError(
        c,
        400,
        "bad_state",
        error ?? "The Slack link expired or was opened in another browser. Connect again.",
      );
    // The browser finishing the install must be signed in as the owner or admin who started it: the state and its
    // cookie alone are bearer values, and the role is checked for the caller, not only for whoever the state names.
    const caller = c.get("principal");
    if (caller?.kind !== "session" || caller.userId !== userId)
      return apiError(c, 403, "forbidden", "Finish connecting Slack in the browser you're signed in with.");
    const db = d1(e.DB);
    const org = await db.first<{ slug: string }>("SELECT slug FROM orgs WHERE id = ?", orgId);
    const role = await roleIn(db, orgId, caller.userId);
    if (!org || !role || !canManage(role))
      return apiError(c, 403, "forbidden", "Only owners and admins connect Slack.");
    // An install started on Team can be finished up to 10 minutes later: check the plan again, so no bot token is
    // stored for an org that can't use it.
    const refusal = await planRefusal(c, orgId, "team", "Slack needs");
    if (refusal) return refusal;
    const res = await fetch(`${e.SLACK_API_URL ?? "https://slack.com/api"}/oauth.v2.access`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`${e.SLACK_CLIENT_ID}:${e.SLACK_CLIENT_SECRET}`)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code, redirect_uri: `${e.API_URL}/v1/slack/oauth/callback` }),
    });
    const body: unknown = await res.json();
    const ok = z.object({ ok: z.boolean(), error: z.string().optional() }).parse(body);
    if (!ok.ok) return apiError(c, 400, "slack", `Slack said: ${ok.error ?? "unknown error"}`);
    const access = OAuthAccess.parse(body);
    await db.run(
      `INSERT INTO slack_installs (org_id, team_id, team_name, bot_token_enc, installed_by, installed_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (org_id) DO UPDATE SET team_id = excluded.team_id, team_name = excluded.team_name,
       bot_token_enc = excluded.bot_token_enc, installed_by = excluded.installed_by, installed_at = excluded.installed_at`,
      orgId,
      access.team.id,
      access.team.name,
      await encryptSecret(key, access.access_token),
      userId,
      new Date().toISOString(),
    );
    await appendAudit(db, orgId, "slack.connect", userId, { team: access.team.name });
    return c.redirect(`${e.APP_URL}/${org.slug}/settings?slack=connected`);
  },
);

app.get("/orgs/:org/slack/channels", requireAuth("read"), async (c) => {
  const m = await memberOrg(c);
  // Listing the workspace's channels is part of connecting Slack: owners and admins only.
  if (!m || !canManage(m.role))
    return apiError(c, 403, "forbidden", "Only owners and admins can list channels.");
  const refusal = await planRefusal(c, m.org.id, "team", "Slack needs");
  if (refusal) return refusal;
  const i = await slackInstall(c, m.org.id);
  const key = secretsKey(c.env.SECRETS_KEY);
  if (!i || !key) return apiError(c, 404, "not_found", "Slack isn't connected.");
  const token = await decryptSecret(key, i.bot_token_enc);
  const r = await slackApi(
    c.env,
    token,
    "conversations.list",
    { types: "public_channel", exclude_archived: true, limit: 500 },
    z.object({ channels: z.array(z.object({ id: z.string(), name: z.string() })) }),
  );
  return c.json({ channels: r.channels });
});

app.patch(
  "/orgs/:org/slack",
  requireAuth("admin"),
  requireUnscoped,
  json(
    z.object({
      channel: z.object({ id: z.string().regex(/^[A-Z0-9]+$/), name: z.string().max(80) }).optional(),
      settings: z
        .object({
          highClashes: z.boolean(),
          ciBreaks: z.boolean(),
          budgets: z.boolean().default(true),
          landing: z.boolean().default(true),
          digest: z.boolean().default(true),
        })
        .optional(),
    }),
  ),
  async (c) => {
    const m = await memberOrg(c);
    if (!m || !canManage(m.role))
      return apiError(c, 403, "forbidden", "Only owners and admins change Slack settings.");
    const refusal = await planRefusal(c, m.org.id, "team", "Slack needs");
    if (refusal) return refusal;
    if (!(await slackInstall(c, m.org.id))) return apiError(c, 404, "not_found", "Slack isn't connected.");
    const { channel, settings } = c.req.valid("json");
    const db = d1(c.env.DB);
    if (channel)
      await db.run(
        "UPDATE slack_installs SET channel_id = ?, channel_name = ? WHERE org_id = ?",
        channel.id,
        channel.name,
        m.org.id,
      );
    if (settings)
      await db.run(
        "UPDATE slack_installs SET settings_json = ? WHERE org_id = ?",
        JSON.stringify(settings),
        m.org.id,
      );
    await appendAudit(db, m.org.id, "slack.update", principal(c).userId, {
      ...(channel ? { channel: channel.name } : {}),
      ...(settings ? { settings } : {}),
    });
    return c.json({ ok: true });
  },
);

app.delete("/orgs/:org/slack", requireAuth("admin"), requireUnscoped, async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManage(m.role))
    return apiError(c, 403, "forbidden", "Only owners and admins disconnect Slack.");
  await d1(c.env.DB).run("DELETE FROM slack_installs WHERE org_id = ?", m.org.id);
  await appendAudit(d1(c.env.DB), m.org.id, "slack.disconnect", principal(c).userId);
  return c.json({ ok: true });
});

// ---- single sign-on (OpenID Connect; ADR 0015)

const SSO_COOKIE = "lk_sso";
const ssoRedirectUri = (c: Context<App>) => `${c.env.API_URL}/v1/auth/sso/callback`;

app.get("/orgs/:org/sso", requireAuth("read"), async (c) => {
  const m = await memberOrg(c);
  if (!m) return apiError(c, 404, "not_found", "No such org.");
  const refusal = await planRefusal(c, m.org.id, "enterprise", "SSO needs");
  if (refusal) return refusal;
  const conn = await ssoConnection(d1(c.env.DB), m.org.id);
  return c.json({
    available: Boolean(secretsKey(c.env.SECRETS_KEY)),
    configured: Boolean(conn),
    // The exact redirect URI the sign-in sends, for the admin to register with the IdP.
    redirectUri: ssoRedirectUri(c),
    ...(conn
      ? {
          kind: conn.kind,
          ...(conn.kind === "workos" ? { organization: conn.provider_org } : { issuer: conn.issuer }),
          clientId: conn.client_id,
          allowedDomains: conn.allowed_domains.split(","),
          enforced: Boolean(conn.enforced),
        }
      : {}),
  });
});

app.put(
  "/orgs/:org/sso",
  requireAuth("admin"),
  requireUnscoped,
  json(
    z.object({
      /** "oidc": the IdP directly. "workos": SAML (and others) through the org's WorkOS connection. */
      kind: z.enum(["oidc", "workos"]).default("oidc"),
      issuer: z.string().min(1).max(500).optional(),
      /** The WorkOS organization (org_…), for kind "workos". */
      organization: z
        .string()
        .regex(/^org_[0-9A-Za-z]{1,64}$/, "a WorkOS organization id like org_01H…")
        .optional(),
      clientId: z.string().min(1).max(500),
      /** The IdP's client secret, or for WorkOS its API key. */
      clientSecret: z.string().min(1).max(2000),
      /** Email domains whose users may sign in (exact match). */
      allowedDomains: z
        .array(z.string().trim().toLowerCase().regex(DOMAIN_RE, "a domain like example.com"))
        .min(1)
        .max(20),
      enforced: z.boolean().default(false),
    }),
  ),
  async (c) => {
    const m = await memberOrg(c);
    if (!m || !canManageIdentity(m.role)) return apiError(c, 403, "forbidden", "Only owners configure SSO.");
    const refusal = await planRefusal(c, m.org.id, "enterprise", "SSO needs");
    if (refusal) return refusal;
    const key = secretsKey(c.env.SECRETS_KEY);
    if (!key) return apiError(c, 500, "not_configured", "SSO isn't configured on this server.");
    const body = c.req.valid("json");
    if (body.kind === "workos" && !body.organization)
      return apiError(c, 400, "sso_invalid", "A WorkOS connection needs the WorkOS organization id.");
    if (body.kind === "oidc" && !body.issuer)
      return apiError(c, 400, "sso_invalid", "An OpenID Connect connection needs the issuer URL.");
    // Identities are keyed by issuer: for WorkOS, the WorkOS organization stands in for it.
    const issuer = body.kind === "workos" ? `workos:${body.organization}` : (body.issuer as string);
    if (body.kind === "oidc")
      try {
        await discover(issuer, localDev(c));
      } catch (err) {
        if (err instanceof SsoError) return apiError(c, 400, "sso_invalid", err.message);
        throw err;
      }
    await saveSsoConnection(d1(c.env.DB), {
      orgId: m.org.id,
      kind: body.kind,
      providerOrg: body.kind === "workos" ? (body.organization ?? null) : null,
      issuer,
      clientId: body.clientId,
      clientSecretEnc: await encryptSecret(key, body.clientSecret),
      allowedDomains: [...new Set(body.allowedDomains)],
      enforced: body.enforced,
      by: principal(c).userId,
    });
    // The secret is never recorded.
    await appendAudit(d1(c.env.DB), m.org.id, "sso.update", principal(c).userId, {
      kind: body.kind,
      issuer,
      clientId: body.clientId,
      allowedDomains: [...new Set(body.allowedDomains)],
      enforced: body.enforced,
    });
    return c.json({ ok: true });
  },
);

app.delete("/orgs/:org/sso", requireAuth("admin"), requireUnscoped, async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManageIdentity(m.role)) return apiError(c, 403, "forbidden", "Only owners configure SSO.");
  await d1(c.env.DB).run("DELETE FROM sso_connections WHERE org_id = ?", m.org.id);
  await appendAudit(d1(c.env.DB), m.org.id, "sso.remove", principal(c).userId);
  return c.json({ ok: true });
});

/**
 * Sets the role the sign-in's groups decide (ADR 0039), before the session starts: Enterprise only (below it roles
 * stay as they last were), never an owner, and nothing when the groups are unknown. Audited by `system`.
 */
async function applyGroupRole(
  env: AppEnv,
  db: Db,
  orgId: string,
  userId: string,
  current: "owner" | "admin" | "member",
  mapping: RoleConfig,
  groups: string[] | undefined,
): Promise<void> {
  if (!(await planAllowsFor(env, db, orgId, "enterprise"))) return;
  if (groups === undefined) {
    console.warn(
      `sso: org ${orgId}'s sign-in carried no readable "${mapping.claim}" claim; the role is unchanged`,
    );
    return;
  }
  const next = roleFromGroups(mapping, groups, current);
  if (!next) return;
  await db.run(
    "UPDATE memberships SET role = ? WHERE org_id = ? AND user_id = ? AND role != 'owner'",
    next.role,
    orgId,
    userId,
  );
  await appendAudit(db, orgId, "member.role", "system", {
    userId,
    from: current,
    role: next.role,
    via: "sso_groups",
    ...(next.group ? { group: next.group } : {}),
  });
}

/** Roles from the IdP's groups (ADR 0039). Owners only, like the connection; Enterprise to change. */
app.get("/orgs/:org/sso/roles", requireAuth("admin"), requireUnscoped, async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManageIdentity(m.role)) return apiError(c, 403, "forbidden", "Only owners configure SSO.");
  return c.json({ config: await roleConfig(d1(c.env.DB), m.org.id) });
});

app.put("/orgs/:org/sso/roles", requireAuth("admin"), requireUnscoped, json(RoleConfigSchema), async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManageIdentity(m.role)) return apiError(c, 403, "forbidden", "Only owners configure SSO.");
  const refusal = await planRefusal(c, m.org.id, "enterprise", "Roles from SSO groups need");
  if (refusal) return refusal;
  const config = c.req.valid("json");
  const db = d1(c.env.DB);
  await saveRoleConfig(db, m.org.id, config, principal(c).userId);
  // Group names stay in the audit log, never in Slack.
  await appendAudit(db, m.org.id, "sso.roles_update", principal(c).userId, {
    claim: config.claim,
    authoritative: config.authoritative,
    mappings: config.mappings,
  });
  return c.json({ ok: true });
});

app.delete("/orgs/:org/sso/roles", requireAuth("admin"), requireUnscoped, async (c) => {
  const m = await memberOrg(c);
  if (!m || !canManageIdentity(m.role)) return apiError(c, 403, "forbidden", "Only owners configure SSO.");
  const db = d1(c.env.DB);
  if (await removeRoleConfig(db, m.org.id))
    await appendAudit(db, m.org.id, "sso.roles_remove", principal(c).userId);
  return c.json({ ok: true });
});

/**
 * Starts an SSO sign-in for an org: discovery, then the IdP with state, nonce and a PKCE challenge. A form POST from
 * the dashboard only (`Origin` must be APP_URL): otherwise any site could start a sign-in in a visitor's browser to
 * an org and IdP it controls, and the callback would quietly sign them in to the attacker's account.
 */
app.post(
  "/auth/sso/start",
  rateLimit(ssoLimit, (c) => `sso:${clientKey(c)}`),
  // The org's short name, or a work email whose domain the org verified.
  valid(
    "form",
    z
      .object({ org: SLUG.optional(), email: z.string().trim().max(320).optional() })
      .refine((f) => f.org || f.email, { message: "an org or an email" }),
  ),
  async (c) => {
    const key = secretsKey(c.env.SECRETS_KEY);
    if (!key) return apiError(c, 500, "not_configured", "SSO isn't configured on this server.");
    if (c.req.header("Origin") !== c.env.APP_URL)
      return apiError(c, 403, "forbidden", "Start single sign-on from the Lanekeeper sign-in page.");
    const db = d1(c.env.DB);
    const form = c.req.valid("form");
    const byEmail = !form.org && form.email ? await orgForEmail(db, form.email) : null;
    if (!form.org && !byEmail)
      return apiError(c, 404, "not_found", "No organization signs in with that email address's domain.");
    const org = form.org
      ? await orgBySlug(db, form.org)
      : await db.first<{ id: string; slug: string; name: string }>(
          "SELECT * FROM orgs WHERE id = ?",
          byEmail,
        );
    const conn = org ? await ssoConnection(db, org.id) : null;
    if (!org || !conn) return apiError(c, 404, "not_found", "That organization doesn't use SSO.");
    let authorize: URL | null = null;
    let scope = "openid email profile";
    if (conn.kind === "oidc")
      try {
        const d = await discover(conn.issuer, localDev(c));
        authorize = new URL(d.authorization_endpoint);
        // Okta sends groups only when asked; issuers that don't list the scope aren't sent it (ADR 0039).
        if (d.scopes_supported?.includes("groups") && (await roleConfig(db, org.id))) scope += " groups";
      } catch (err) {
        if (err instanceof SsoError) return apiError(c, 400, "sso_failed", err.message);
        throw err;
      }
    const { verifier, challenge } = await pkce();
    const stateId = newSecret(32);
    const nonce = newSecret(32);
    // The verifier and nonce stay in an HttpOnly cookie signed with SECRETS_KEY; the IdP only sees the state id.
    setCookie(c, SSO_COOKIE, await signState(key, "sso-state", `${org.id}:${stateId}:${nonce}:${verifier}`), {
      httpOnly: true,
      secure: secure(c),
      sameSite: "Lax",
      path: "/",
      maxAge: 600,
    });
    if (!authorize)
      return c.redirect(
        workosAuthorizeUrl(c.env.WORKOS_API_URL ?? WORKOS_API, {
          clientId: conn.client_id,
          redirectUri: ssoRedirectUri(c),
          state: stateId,
          organization: conn.provider_org ?? "",
          challenge,
        }),
      );
    for (const [k, v] of Object.entries({
      response_type: "code",
      client_id: conn.client_id,
      redirect_uri: ssoRedirectUri(c),
      scope,
      state: stateId,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }))
      authorize.searchParams.set(k, v);
    return c.redirect(authorize.toString());
  },
);

app.get(
  "/auth/sso/callback",
  rateLimit(ssoLimit, (c) => `sso:${clientKey(c)}`),
  async (c) => {
    const e = c.env;
    const key = secretsKey(e.SECRETS_KEY);
    if (!key) return apiError(c, 500, "not_configured", "SSO isn't configured on this server.");
    const { code, state, error, error_description: description } = c.req.query();
    const cookie = getCookie(c, SSO_COOKIE);
    deleteCookie(c, SSO_COOKIE, { path: "/" });
    if (error)
      return apiError(
        c,
        400,
        "sso_denied",
        `The identity provider refused: ${description ?? error}`.slice(0, 300),
      );
    const [orgId, stateId, nonce, verifier] =
      (cookie ? await verifyState(key, "sso-state", cookie) : null)?.split(":") ?? [];
    if (!code || !state || !orgId || !stateId || !nonce || !verifier || !safeEqual(state, stateId))
      return apiError(
        c,
        400,
        "bad_state",
        "The sign-in link expired or was opened in another browser. Start again.",
      );
    const db = d1(e.DB);
    // Single use: the first callback with this state claims it.
    const now = Date.now();
    await db.run("DELETE FROM sso_used_states WHERE expires_at < ?", new Date(now).toISOString());
    const claimed = await db.run(
      "INSERT OR IGNORE INTO sso_used_states (state_id, expires_at) VALUES (?, ?)",
      stateId,
      new Date(now + 15 * 60_000).toISOString(),
    );
    if (claimed.changes === 0)
      return apiError(c, 400, "bad_state", "This sign-in link was already used. Start again.");
    const [conn, org] = await Promise.all([
      ssoConnection(db, orgId),
      db.first<{ slug: string }>("SELECT slug FROM orgs WHERE id = ?", orgId),
    ]);
    if (!conn || !org) return apiError(c, 404, "not_found", "This organization no longer uses SSO.");
    try {
      const secret = await decryptSecret(key, conn.client_secret_enc);
      let claims: { sub: string; email?: string; email_verified?: boolean; name?: string };
      const mapping = await roleConfig(db, orgId);
      // Only this sign-in, verified against the org's own connection, says which groups the person is in.
      let groups: string[] | undefined;
      if (conn.kind === "workos") {
        claims = await workosProfile(fetch, e.WORKOS_API_URL ?? WORKOS_API, {
          clientId: conn.client_id,
          apiKey: secret,
          code,
          verifier,
          organization: conn.provider_org ?? "",
        });
        groups = (claims as { groups?: string[] }).groups;
      } else {
        const d = await discover(conn.issuer, localDev(c));
        const idToken = await exchangeCode(d, {
          code,
          redirectUri: ssoRedirectUri(c),
          verifier,
          clientId: conn.client_id,
          clientSecret: secret,
        });
        const verified = await verifyIdToken(idToken, {
          issuer: conn.issuer,
          clientId: conn.client_id,
          jwksUri: d.jwks_uri,
          nonce,
        });
        claims = verified;
        if (mapping) groups = groupsFrom(verified.payload, mapping.claim);
      }
      if (!emailAllowed(claims, conn.allowed_domains.split(",")))
        return apiError(
          c,
          403,
          "sso_domain",
          "Your account's email address isn't one this organization accepts. Ask an owner.",
        );
      // Someone the org's directory provisioned (SCIM) signs in as that user; one it deactivated can't sign in.
      const provisioned = claims.email ? await scimUserByEmail(db, orgId, claims.email) : null;
      if (provisioned && !provisioned.active)
        return apiError(c, 403, "forbidden", "Your organization's directory has deactivated your account.");
      // Only the issuer the person was provisioned under may sign in as them: an IdP the connection was later
      // repointed at could assert anyone's address, an owner's included.
      if (provisioned && provisioned.ssoIssuer !== conn.issuer)
        return apiError(
          c,
          403,
          "sso_unbound",
          "Your directory account belongs to a different identity provider than this organization's SSO now uses. Ask an owner.",
        );
      const user = await ssoUser(db, orgId, conn.issuer, claims, provisioned?.userId);
      // A returning identity whose membership an admin removed stays out, even though the IdP still knows them.
      const role = await roleIn(db, orgId, user.id);
      if (!role)
        return apiError(c, 403, "forbidden", "Your access to this organization was removed. Ask an owner.");
      if (mapping) await applyGroupRole(e, db, orgId, user.id, role, mapping, groups);
      await startSession(c, user.id, orgId);
      return c.redirect(`${e.APP_URL}/${org.slug}`);
    } catch (err) {
      if (err instanceof SsoError) return apiError(c, 400, "sso_failed", err.message);
      throw err;
    }
  },
);
