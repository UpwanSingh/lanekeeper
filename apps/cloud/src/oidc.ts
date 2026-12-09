// The GitHub Action signs in with its run's OIDC token instead of a stored API token (ADR 0038). GitHub signs the token
// and names the repository by numeric ids; an org trusts a repository by those ids once an owner or admin approved
// it. The exchange returns a short-lived token, signed with SECRETS_KEY and checked against the approval on every
// use, so removing the approval takes effect at once and nothing is stored per run.
import { z } from "zod";
import { hmac, safeEqual } from "./crypto.ts";
import type { Db } from "./db.ts";
import { idpFetch, SsoError, verifySignedJwt } from "./sso.ts";

/** GitHub's issuer for Actions tokens; a self-host or a test may name another. */
export const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";
/** The audience the Action asks for; GitHub's default (the owner's URL) is refused. */
export const OIDC_AUDIENCE = "lanekeeper";
/** How long an exchanged token works. */
export const OIDC_TOKEN_TTL_S = 3600;
/** The events the Action runs on; Dependabot's `dynamic` and anything else are refused. */
const EVENTS = new Set([
  "push",
  "pull_request",
  "pull_request_target",
  "merge_group",
  "workflow_dispatch",
  "schedule",
]);
const SKEW_S = 60;

const Numeric = z.string().regex(/^\d{1,20}$/);
const Claims = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  exp: z.number(),
  nbf: z.number().optional(),
  iat: z.number().optional(),
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  repository_id: Numeric,
  repository_owner_id: Numeric,
  event_name: z.string(),
  workflow: z.string().max(300).optional(),
});
export type GithubClaims = z.infer<typeof Claims>;

/** The issuer's `jwks_uri` (its discovery document), kept for an hour. */
const jwksUris = new Map<string, { uri: string; at: number }>();

async function jwksUri(issuer: string, f: typeof fetch): Promise<string> {
  const hit = jwksUris.get(issuer);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.uri;
  const doc = z
    .object({ issuer: z.string(), jwks_uri: z.string().url() })
    .safeParse(
      await idpFetch(
        f,
        `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
        { headers: { Accept: "application/json" } },
        "GitHub's OIDC discovery document",
      ),
    );
  if (!doc.success || doc.data.issuer !== issuer)
    throw new SsoError("GitHub's OIDC discovery document is invalid.");
  jwksUris.set(issuer, { uri: doc.data.jwks_uri, at: Date.now() });
  return doc.data.jwks_uri;
}

/** A run's OIDC token, verified: signature, issuer, audience, time and event. Throws SsoError otherwise. */
export async function verifyGithubToken(
  token: string,
  opts: { issuer?: string; now?: number; fetch?: typeof fetch } = {},
): Promise<GithubClaims> {
  const issuer = opts.issuer ?? GITHUB_ISSUER;
  const f = opts.fetch ?? fetch;
  const parsed = Claims.safeParse(await verifySignedJwt(token, await jwksUri(issuer, f), f));
  if (!parsed.success) throw new SsoError("The token is missing the claims GitHub Actions tokens carry.");
  const c = parsed.data;
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  if (c.iss !== issuer) throw new SsoError("The token comes from another issuer.");
  if (!(Array.isArray(c.aud) ? c.aud : [c.aud]).includes(OIDC_AUDIENCE))
    throw new SsoError(`The token's audience isn't "${OIDC_AUDIENCE}".`);
  if (c.exp <= now - SKEW_S) throw new SsoError("The token has expired.");
  if (c.nbf !== undefined && c.nbf > now + SKEW_S) throw new SsoError("The token isn't valid yet.");
  if (!EVENTS.has(c.event_name)) throw new SsoError(`Runs triggered by ${c.event_name} can't sign in.`);
  return c;
}

/** What an exchanged token carries: the org, the Lanekeeper repository, the GitHub repository and its approver. */
export interface OidcGrant {
  orgId: string;
  repoId: string;
  githubRepositoryId: string;
  userId: string;
  /** The approval's `created_at`: a removed and re-granted approval doesn't revive tokens minted before. */
  approvedAt: string;
  exp: number;
}

const PREFIX = "lk_gha_";
const b64url = (s: string) => btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const unb64url = (s: string) => atob(s.replaceAll("-", "+").replaceAll("_", "/"));

export async function mintOidcToken(key: string, g: OidcGrant): Promise<string> {
  const body = b64url(
    JSON.stringify({
      o: g.orgId,
      r: g.repoId,
      g: g.githubRepositoryId,
      u: g.userId,
      a: g.approvedAt,
      e: g.exp,
    }),
  );
  return `${PREFIX}${body}.${await hmac(key, "oidc-token", body)}`;
}

/** The grant inside an exchanged token when its signature holds and it hasn't expired; null otherwise. */
export async function readOidcToken(
  key: string,
  token: string,
  now = Date.now() / 1000,
): Promise<OidcGrant | null> {
  if (!token.startsWith(PREFIX) || token.length > 600) return null;
  const [body, mac] = token.slice(PREFIX.length).split(".");
  if (!body || !mac || !safeEqual(mac, await hmac(key, "oidc-token", body))) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(unb64url(body));
  } catch {
    return null;
  }
  const p = z
    .object({ o: z.string(), r: z.string(), g: Numeric, u: z.string(), a: z.string(), e: z.number() })
    .safeParse(raw);
  if (!p.success || p.data.e <= now) return null;
  return {
    orgId: p.data.o,
    repoId: p.data.r,
    githubRepositoryId: p.data.g,
    userId: p.data.u,
    approvedAt: p.data.a,
    exp: p.data.e,
  };
}

/**
 * Whether the grant's approval still stands: the same approval (removing it, or granting it again, ends every token
 * minted from it), by someone who is still an owner or admin of the org.
 */
export async function grantStands(db: Db, g: OidcGrant): Promise<boolean> {
  return !!(await db.first(
    `SELECT 1 FROM oidc_trust t JOIN memberships m ON m.org_id = t.org_id AND m.user_id = t.approved_by
     WHERE t.org_id = ? AND t.github_repository_id = ? AND t.repo_id = ? AND t.approved_by = ? AND t.created_at = ?
       AND m.role IN ('owner', 'admin')`,
    g.orgId,
    g.githubRepositoryId,
    g.repoId,
    g.userId,
    g.approvedAt,
  ));
}

export async function trustFor(db: Db, orgId: string, githubRepositoryId: string) {
  return db.first<{ repo_id: string; github_owner_id: string; approved_by: string; created_at: string }>(
    "SELECT repo_id, github_owner_id, approved_by, created_at FROM oidc_trust WHERE org_id = ? AND github_repository_id = ?",
    orgId,
    githubRepositoryId,
  );
}

/** Records (or refreshes) a pending request from a repository the org hasn't approved. */
export async function recordRequest(db: Db, orgId: string, repoId: string, c: GithubClaims): Promise<void> {
  await db.run(
    `INSERT INTO oidc_requests (org_id, repo_id, github_repository_id, github_owner_id, repository, workflow, last_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (org_id, github_repository_id) DO UPDATE SET repo_id = excluded.repo_id,
       github_owner_id = excluded.github_owner_id, repository = excluded.repository, workflow = excluded.workflow,
       last_at = excluded.last_at`,
    orgId,
    repoId,
    c.repository_id,
    c.repository_owner_id,
    c.repository,
    c.workflow ?? null,
    new Date().toISOString(),
  );
}

/** The org's approved repositories and pending requests (last 30 days), for Settings. */
export async function oidcState(db: Db, orgId: string) {
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const [approved, pending] = await Promise.all([
    db.all<{ github_repository_id: string; repository: string; repo_id: string; created_at: string }>(
      "SELECT github_repository_id, repository, repo_id, created_at FROM oidc_trust WHERE org_id = ? ORDER BY repository",
      orgId,
    ),
    db.all<{
      github_repository_id: string;
      github_owner_id: string;
      repository: string;
      repo_id: string;
      workflow: string | null;
      last_at: string;
    }>(
      `SELECT r.github_repository_id, r.github_owner_id, r.repository, r.repo_id, r.workflow, r.last_at FROM oidc_requests r
       WHERE r.org_id = ? AND r.last_at >= ?
         AND NOT EXISTS (SELECT 1 FROM oidc_trust t WHERE t.org_id = r.org_id AND t.github_repository_id = r.github_repository_id)
       ORDER BY r.last_at DESC`,
      orgId,
      since,
    ),
  ]);
  return { approved, pending };
}

/** Approves a pending request as `userId`; false when there's no such request. */
export async function approveRequest(
  db: Db,
  orgId: string,
  githubRepositoryId: string,
  userId: string,
): Promise<boolean> {
  const r = await db.first<{ repo_id: string; github_owner_id: string; repository: string }>(
    "SELECT repo_id, github_owner_id, repository FROM oidc_requests WHERE org_id = ? AND github_repository_id = ?",
    orgId,
    githubRepositoryId,
  );
  if (!r) return false;
  await db.batch([
    {
      sql: `INSERT INTO oidc_trust (org_id, repo_id, github_repository_id, github_owner_id, repository, approved_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (org_id, github_repository_id) DO UPDATE SET repo_id = excluded.repo_id,
              github_owner_id = excluded.github_owner_id, approved_by = excluded.approved_by,
              created_at = excluded.created_at`,
      params: [
        orgId,
        r.repo_id,
        githubRepositoryId,
        r.github_owner_id,
        r.repository,
        userId,
        new Date().toISOString(),
      ],
    },
    {
      sql: "DELETE FROM oidc_requests WHERE org_id = ? AND github_repository_id = ?",
      params: [orgId, githubRepositoryId],
    },
  ]);
  return true;
}

/** Removes an approval or dismisses a request; true when there was either. */
/** Ends an approval that no longer holds, keeping the repository's request so it shows to approve again. */
export async function dropTrust(db: Db, orgId: string, githubRepositoryId: string): Promise<void> {
  await db.run(
    "DELETE FROM oidc_trust WHERE org_id = ? AND github_repository_id = ?",
    orgId,
    githubRepositoryId,
  );
}

export async function removeOidc(db: Db, orgId: string, githubRepositoryId: string): Promise<boolean> {
  const a = await db.run(
    "DELETE FROM oidc_trust WHERE org_id = ? AND github_repository_id = ?",
    orgId,
    githubRepositoryId,
  );
  const b = await db.run(
    "DELETE FROM oidc_requests WHERE org_id = ? AND github_repository_id = ?",
    orgId,
    githubRepositoryId,
  );
  return a.changes + b.changes > 0;
}
