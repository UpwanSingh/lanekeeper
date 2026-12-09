// Who is calling (PLAN.md §19): an API token (`Authorization: Bearer lk_live_…`, CLI/daemon/Action) or a web
// session cookie (dashboard). Session requests that change state must echo the session's CSRF token.
import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { safeEqual, secretsKey } from "./crypto.ts";
import { d1 } from "./db.ts";
import { grantStands, readOidcToken } from "./oidc.ts";
import { type Scope, tokenPrincipal, webSession } from "./store.ts";

/** The subset of D1's shape we actually use (prepared statements + `batch`). */
export interface Database {
  prepare(sql: string): {
    bind(...params: unknown[]): {
      first<T = unknown>(): Promise<T | null>;
      all<T = unknown>(): Promise<{ results: T[] }>;
      run(): Promise<{ meta: { changes?: number } }>;
    };
  };
  batch(statements: unknown[]): Promise<unknown>;
}

/** The room namespace shape the Hono app depends on: a per-id handle with `fetch` (WS upgrade) and `summary` (RPC). */
export interface RoomNamespace {
  getByName(id: string): {
    fetch(req: Request): Promise<Response>;
    summary(): Promise<{ lanes: number; agents: number; openHigh: number; openWarn: number }>;
    /** Closes the room's sockets and deletes everything it stores (the repository was deleted). */
    purge(): Promise<void>;
    /** The org's surfaces changed: reload this repository's consumers before the next check (ADR 0037). */
    surfaceChanged(): Promise<void>;
  };
}

/** The slice of Cloudflare's `RateLimit` binding the API uses. */
export interface EdgeLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface AppEnv {
  /** The API's own public URL (also governs the dev-login allow-list). */
  API_URL: string;
  /** The dashboard URL (CORS origin and the Origin required to open a room from a browser). */
  APP_URL: string;
  /** Relational store (D1 on Workers, node:sqlite on the self-hosted server). */
  DB: Database;
  /** Per-repository room namespace (Durable Object in the cloud; stub in the self-hosted server). */
  ROOM: RoomNamespace;
  /** WorkOS's API (default https://api.workos.com); tests point it at a mock. */
  WORKOS_API_URL?: string;
  /** DNS-over-HTTPS JSON endpoint for domain verification (default Cloudflare's); tests point it at a mock. */
  DNS_RESOLVER_URL?: string;
  /** Where unexpected errors are reported (Sentry DSN); unset sends nothing. */
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  /** "0" turns off the one-JSON-line-per-request log. */
  LOG_REQUESTS?: string;
  /** Daily audit log archives: an R2 bucket on Cloudflare, a directory on the self-host; optional. */
  AUDIT_ARCHIVE?: {
    put(key: string, value: string): Promise<unknown>;
    /** R2's listing and delete, for removing a deleted org's archive (absent in some test doubles). */
    list?(o: {
      prefix: string;
      cursor?: string;
    }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>;
    delete?(keys: string[]): Promise<unknown>;
  };
  /**
   * The caller's IP, set per request by the self-hosted server from its socket or trusted proxy. Never configure
   * it on Cloudflare (there the trusted source is `cf-connecting-ip`).
   */
  CLIENT_IP?: string;
  /** Tests only: how often (ms) a live room socket's access is re-checked; defaults to 60 s. */
  ROOM_RECHECK_MS?: string;
  /** Cloudflare's rate limiting binding (staging and production; ADR 0021). Absent locally and on the self-host. */
  EDGE_LIMITER?: EdgeLimiter;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** "1" enables POST /v1/auth/dev-login for local development and tests (localhost only). */
  DEV_LOGIN?: string;
  /**
   * Encrypts stored third-party secrets (Slack bot tokens, IdP client secrets) and signs the Slack and SSO OAuth
   * state, each with its own key derived from it: 32+ random characters, or Slack and SSO stay off.
   */
  SECRETS_KEY?: string;
  /** The issuer the Action's OIDC tokens must come from (ADR 0038); GitHub's by default. Tests point it at a mock. */
  GITHUB_OIDC_ISSUER?: string;
  /** "1" on the self-hosted server: every org is Enterprise there (the license limits seats, not features). */
  SELF_HOSTED?: string;
  /** Paddle's API: https://api.paddle.com, or https://sandbox-api.paddle.com for testing. No default. */
  PADDLE_API_URL?: string;
  PADDLE_API_KEY?: string;
  PADDLE_WEBHOOK_SECRET?: string;
  PADDLE_PRICE_TEAM_MONTH?: string;
  PADDLE_PRICE_TEAM_YEAR?: string;
  /** Comma-separated Paddle price ids that make a subscription Enterprise; any price not configured is ignored. */
  PADDLE_PRICE_ENTERPRISE?: string;
  SLACK_CLIENT_ID?: string;
  SLACK_CLIENT_SECRET?: string;
  /** Slack Web API base (tests point it at a mock). */
  SLACK_API_URL?: string;
}

export type Principal =
  | {
      kind: "token";
      tokenId: string;
      userId: string;
      orgId: string | null;
      scopes: Scope[];
      /** The org whose SSO the session that minted this token had signed in through, if any. */
      ssoOrgId: string | null;
      /** The one repository a GitHub Actions sign-in may act on (ADR 0038); absent for API tokens. */
      repoId?: string;
    }
  | { kind: "session"; userId: string; csrf: string; ssoOrgId: string | null };

export type Vars = {
  principal: Principal | null;
  /** This request's id for logs and the X-Request-Id header (Cloudflare's ray id when there is one). */
  requestId: string;
  /** The org the route acted on, once a handler resolved it (for the request log). */
  orgId?: string;
};
export type App = { Bindings: AppEnv; Variables: Vars };

/** `__Host-` cookies must be Secure, so plain-HTTP local development uses an unprefixed name. */
export function sessionCookieName(env: AppEnv): string {
  return env.API_URL.startsWith("https://") ? "__Host-lk_session" : "lk_session";
}

export function apiError(
  c: Context,
  status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500,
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
  if (bearer?.startsWith("lk_gha_")) {
    // A GitHub Actions sign-in (ADR 0038): signed by us, short-lived, and only while its approval stands.
    const key = secretsKey(c.env.SECRETS_KEY);
    const grant = key ? await readOidcToken(key, bearer) : null;
    if (grant && (await grantStands(db, grant)))
      principal = {
        kind: "token",
        tokenId: `gha:${grant.githubRepositoryId}`,
        userId: grant.userId,
        orgId: grant.orgId,
        scopes: ["ci"],
        ssoOrgId: null,
        repoId: grant.repoId,
      };
  } else if (bearer) {
    const t = await tokenPrincipal(db, bearer);
    if (t)
      principal = {
        kind: "token",
        tokenId: t.tokenId,
        userId: t.userId,
        orgId: t.orgId,
        scopes: t.scopes,
        ssoOrgId: t.ssoOrgId,
      };
  } else {
    const sid = getCookie(c, sessionCookieName(c.env));
    const s = sid ? await webSession(db, sid) : null;
    if (s) principal = { kind: "session", userId: s.user_id, csrf: s.csrf, ssoOrgId: s.sso_org_id };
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

/** A GitHub Actions sign-in reaches only its own repository (ADR 0038); everything else reaches any in its org. */
/**
 * Who an audit event names: the person, or for a GitHub Actions sign-in the repository's workflow
 * (`github-actions:<GitHub repository id>`), never the admin who approved it (ADR 0038).
 */
export function actorOf(p: Principal): string {
  return p.kind === "token" && p.tokenId.startsWith("gha:")
    ? `github-actions:${p.tokenId.slice(4)}`
    : p.userId;
}

export function tokenAllowsRepo(p: Principal, repoId: string): boolean {
  return p.kind === "session" || p.repoId === undefined || p.repoId === repoId;
}
