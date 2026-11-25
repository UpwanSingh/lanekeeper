// The Lanekeeper API (PLAN.md §18–19), version 1. Inputs are zod-validated; errors are `{ error: { code, message } }`.
import { zValidator } from "@hono/zod-validator";
import { GitHub, generateState } from "arctic";
import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import {
  type App,
  apiError,
  identify,
  principal,
  requireAuth,
  requireUnscoped,
  sessionCookieName,
  tokenAllowsOrg,
} from "./auth.ts";
import { d1 } from "./db.ts";
import {
  approveDevice,
  clashHistory,
  createApiToken,
  createOrg,
  createWebSession,
  DEVICE_EXPIRES_S,
  DEVICE_INTERVAL_S,
  deleteWebSession,
  getUser,
  linkRepo,
  listTokens,
  members,
  orgBySlug,
  orgRepos,
  pollDevice,
  repoById,
  revokeToken,
  roleIn,
  SESSION_DAYS,
  startDevice,
  upsertGitHubUser,
  userOrgs,
} from "./store.ts";

export const app = new Hono<App>().basePath("/v1");

/** zod validation failures in the API's error shape. */
const json = <S extends z.ZodType>(schema: S) =>
  zValidator("json", schema, (r, c) => {
    if (!r.success)
      return c.json(
        {
          error: {
            code: "bad_request",
            message: r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
          },
        },
        400,
      );
  });

app.onError((err, c) => {
  console.error(
    `${c.req.method} ${c.req.path}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
  );
  return apiError(c, 500, "internal", "Something went wrong on our side.");
});
app.notFound((c) => apiError(c, 404, "not_found", `No route for ${c.req.method} ${c.req.path}.`));

app.use("*", identify);

app.get("/health", (c) => c.json({ ok: true }));

// ---- web sign-in (GitHub OAuth) and sessions

const STATE_COOKIE = "lk_oauth_state";

function github(c: Context<App>): GitHub | null {
  const { GITHUB_CLIENT_ID: id, GITHUB_CLIENT_SECRET: secret } = c.env;
  return id && secret ? new GitHub(id, secret, `${c.env.API_URL}/v1/auth/github/callback`) : null;
}

const secure = (c: Context<App>) => c.env.API_URL.startsWith("https://");

async function startSession(c: Context<App>, userId: string) {
  const s = await createWebSession(d1(c.env.DB), userId);
  setCookie(c, sessionCookieName(c.env), s.id, {
    httpOnly: true,
    secure: secure(c),
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_DAYS * 86_400,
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
  json(z.object({ githubId: z.number().int(), login: z.string().min(1).max(39) })),
  async (c) => {
    const host = new URL(c.req.url).hostname;
    // Off unless explicitly enabled on a server whose own URL is local (Host headers can be spoofed).
    const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(c.env.API_URL);
    if (c.env.DEV_LOGIN !== "1" || !local || !["localhost", "127.0.0.1"].includes(host))
      return apiError(c, 404, "not_found", "No route for POST /v1/auth/dev-login.");
    const { githubId, login } = c.req.valid("json");
    const user = await upsertGitHubUser(d1(c.env.DB), { id: githubId, login });
    const s = await startSession(c, user.id);
    return c.json({ user, csrf: s.csrf });
  },
);

app.post("/auth/logout", requireAuth(), async (c) => {
  const sid = getCookie(c, sessionCookieName(c.env));
  if (sid) await deleteWebSession(d1(c.env.DB), sid);
  deleteCookie(c, sessionCookieName(c.env), { path: "/", secure: secure(c) });
  return c.json({ ok: true });
});

// ---- CLI sign-in: device flow (RFC 8628 shape)

app.post("/auth/device/start", json(z.object({ clientName: z.string().min(1).max(100) })), async (c) => {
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
});

app.post("/auth/device/poll", json(z.object({ deviceCode: z.string().min(1).max(100) })), async (c) => {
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
  const t = await createApiToken(db, { userId: r.userId, name: r.clientName, scopes: ["sync", "read"] });
  return c.json({ token: t.token, token_id: t.id });
});

app.post(
  "/auth/device/approve",
  requireAuth("admin"),
  json(z.object({ userCode: z.string().min(8).max(9), approve: z.boolean().default(true) })),
  async (c) => {
    const p = principal(c);
    if (p.kind !== "session")
      return apiError(c, 403, "forbidden", "Confirm device codes from a signed-in browser.");
    const { userCode, approve } = c.req.valid("json");
    const ok = await approveDevice(d1(c.env.DB), userCode, p.userId, approve);
    return ok
      ? c.json({ ok: true })
      : apiError(c, 404, "not_found", "That code is unknown, expired, or already used.");
  },
);

// ---- me and tokens

app.get("/me", requireAuth(), async (c) => {
  const db = d1(c.env.DB);
  const p = principal(c);
  const user = await getUser(db, p.userId);
  if (!user) return apiError(c, 401, "unauthorized", "This account no longer exists.");
  return c.json({
    user,
    orgs: (await userOrgs(db, p.userId)).filter((o) => tokenAllowsOrg(p, o.id)),
    ...(p.kind === "session" ? { csrf: p.csrf } : {}),
  });
});

app.get("/tokens", requireAuth("admin"), requireUnscoped, async (c) =>
  c.json({ tokens: await listTokens(d1(c.env.DB), principal(c).userId) }),
);

app.post(
  "/tokens",
  requireAuth("admin"),
  requireUnscoped,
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
    const t = await createApiToken(db, { userId: p.userId, orgId, name, scopes });
    return c.json({ id: t.id, token: t.token }, 201);
  },
);

app.delete("/tokens/:id", requireAuth("admin"), requireUnscoped, async (c) => {
  const ok = await revokeToken(d1(c.env.DB), principal(c).userId, c.req.param("id"));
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
  return { org, role };
}

app.get("/orgs", requireAuth("read", "sync"), async (c) => {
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
    if (await orgBySlug(db, slug)) return apiError(c, 409, "taken", `The name ${slug} is taken.`);
    return c.json({ org: await createOrg(db, principal(c).userId, slug, name) }, 201);
  },
);

app.get("/orgs/:org", requireAuth("read", "sync"), async (c) => {
  const m = await memberOrg(c);
  return m ? c.json({ org: m.org, role: m.role }) : apiError(c, 404, "not_found", "No such org.");
});

app.get("/orgs/:org/members", requireAuth("read"), async (c) => {
  const m = await memberOrg(c);
  return m
    ? c.json({ members: await members(d1(c.env.DB), m.org.id) })
    : apiError(c, 404, "not_found", "No such org.");
});

app.get("/orgs/:org/repos", requireAuth("read", "sync"), async (c) => {
  const m = await memberOrg(c);
  return m
    ? c.json({ repos: await orgRepos(d1(c.env.DB), m.org.id) })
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
    return c.json({ repo: await linkRepo(d1(c.env.DB), m.org.id, repoKey, displayName) }, 201);
  },
);

/** The repo in the route, if the caller is a member of its org. */
async function memberRepo(c: Context<App>) {
  const db = d1(c.env.DB);
  const p = principal(c);
  const repo = await repoById(db, c.req.param("repoId") ?? "");
  if (!repo || !tokenAllowsOrg(p, repo.org_id) || !(await roleIn(db, repo.org_id, p.userId))) return null;
  return repo;
}

app.get("/repos/:repoId", requireAuth("read", "sync"), async (c) => {
  const repo = await memberRepo(c);
  return repo ? c.json({ repo }) : apiError(c, 404, "not_found", "No such repository.");
});

app.get(
  "/repos/:repoId/clashes",
  requireAuth("read", "sync"),
  zValidator(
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
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket")
    return apiError(c, 400, "upgrade_required", "Connect with a WebSocket (Upgrade: websocket).");
  const p = principal(c);
  // Browsers send cookies on cross-site WebSocket upgrades: a session may only connect from the dashboard.
  if (p.kind === "session" && c.req.header("Origin") !== c.env.APP_URL)
    return apiError(c, 403, "forbidden", "Connect to the room from the dashboard or with an API token.");
  const [repo, user] = await Promise.all([memberRepo(c), getUser(d1(c.env.DB), p.userId)]);
  if (!repo) return apiError(c, 404, "not_found", "No such repository.");
  const headers = new Headers(c.req.raw.headers);
  for (const h of [...headers.keys()]) if (h.toLowerCase().startsWith("x-lk-")) headers.delete(h);
  headers.set("X-LK-User", p.userId);
  if (p.kind === "token") headers.set("X-LK-Token", p.tokenId);
  headers.set("X-LK-Login", user?.login ?? "");
  headers.set("X-LK-Repo", repo.id);
  headers.set("X-LK-Org", repo.org_id);
  return c.env.ROOM.getByName(repo.id).fetch(new Request(c.req.raw.url, { headers }));
});
