// Who is calling (PLAN.md §19): an API token (`Authorization: Bearer lk_live_…`, CLI/daemon/Action) or a web
// session cookie (dashboard). Session requests that change state must echo the session's CSRF token.
import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { safeEqual } from "./crypto.ts";
import { d1 } from "./db.ts";
import { type Scope, tokenPrincipal, webSession } from "./store.ts";

export interface AppEnv extends Env {
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** "1" enables POST /v1/auth/dev-login for local development and tests (localhost only). */
  DEV_LOGIN?: string;
  /** Encrypts stored third-party secrets (Slack bot tokens): 32+ random characters. */
  SECRETS_KEY?: string;
  PADDLE_API_URL?: string;
  PADDLE_API_KEY?: string;
  PADDLE_WEBHOOK_SECRET?: string;
  PADDLE_PRICE_TEAM_MONTH?: string;
  PADDLE_PRICE_TEAM_YEAR?: string;
  SLACK_CLIENT_ID?: string;
  SLACK_CLIENT_SECRET?: string;
  /** Slack Web API base (tests point it at a mock). */
  SLACK_API_URL?: string;
}

export type Principal =
  | { kind: "token"; tokenId: string; userId: string; orgId: string | null; scopes: Scope[] }
  | { kind: "session"; userId: string; csrf: string };

export type Vars = { principal: Principal | null };
export type App = { Bindings: AppEnv; Variables: Vars };

/** `__Host-` cookies must be Secure, so plain-HTTP local development uses an unprefixed name. */
export function sessionCookieName(env: AppEnv): string {
  return env.API_URL.startsWith("https://") ? "__Host-lk_session" : "lk_session";
}

export function apiError(
  c: Context,
  status: 400 | 401 | 403 | 404 | 409 | 429 | 500,
  code: string,
  message: string,
) {
  return c.json({ error: { code, message } }, status);
}

/** Resolves the caller (or null); never rejects by itself. */
export const identify: MiddlewareHandler<App> = async (c, next) => {
  const db = d1(c.env.DB);
  let principal: Principal | null = null;
  const bearer = /^Bearer (\S+)$/.exec(c.req.header("Authorization") ?? "")?.[1];
  if (bearer) {
    const t = await tokenPrincipal(db, bearer);
    if (t)
      principal = { kind: "token", tokenId: t.tokenId, userId: t.userId, orgId: t.orgId, scopes: t.scopes };
  } else {
    const sid = getCookie(c, sessionCookieName(c.env));
    const s = sid ? await webSession(db, sid) : null;
    if (s) principal = { kind: "session", userId: s.user_id, csrf: s.csrf };
  }
  c.set("principal", principal);
  await next();
};

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Requires a caller. Tokens must carry one of `scopes` (`admin` always passes); sessions can do everything their
 * user can, but must send `X-CSRF-Token` on mutating requests.
 */
export function requireAuth(...scopes: Scope[]): MiddlewareHandler<App> {
  return async (c, next) => {
    const p = c.get("principal");
    if (!p)
      return apiError(c, 401, "unauthorized", "Sign in, or send an API token as Authorization: Bearer.");
    if (p.kind === "token" && scopes.length && !p.scopes.some((s) => s === "admin" || scopes.includes(s)))
      return apiError(c, 403, "forbidden", `This token needs one of these scopes: ${scopes.join(", ")}.`);
    if (
      p.kind === "session" &&
      MUTATING.has(c.req.method) &&
      !safeEqual(c.req.header("X-CSRF-Token") ?? "", p.csrf)
    )
      return apiError(c, 403, "csrf", "Missing or wrong X-CSRF-Token header.");
    await next();
  };
}

export function principal(c: Context<App>): Principal {
  const p = c.get("principal");
  if (!p) throw new Error("requireAuth must run first");
  return p;
}

/** Org-scoped tokens can't manage tokens or orgs: that would let them out of their org. */
export const requireUnscoped: MiddlewareHandler<App> = async (c, next) => {
  const p = c.get("principal");
  if (p?.kind === "token" && p.orgId)
    return apiError(c, 403, "forbidden", "This token is limited to one organization and can't do this.");
  await next();
};

/** Tokens scoped to one org may only act on that org. */
export function tokenAllowsOrg(p: Principal, orgId: string): boolean {
  return p.kind === "session" || p.orgId === null || p.orgId === orgId;
}
