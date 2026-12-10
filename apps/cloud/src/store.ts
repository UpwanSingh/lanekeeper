// Queries for the cloud API. Every function takes a Db, so both hosts share them.
import type { Clash } from "@lanekeeper/protocol";
import { type Billing, newOrgBilling, type Plan, type SubStatus } from "./billing/state.ts";
import { newApiToken, newId, newSecret, newUserCode, sha256Hex } from "./crypto.ts";
import type { Db } from "./db.ts";

export type Role = "owner" | "admin" | "member";
export type Scope = "sync" | "ci" | "read" | "admin";

export interface User {
  id: string;
  github_id: number;
  login: string;
  name: string | null;
  email: string | null;
  avatar_url: string | null;
}

export interface Org {
  id: string;
  slug: string;
  name: string;
  plan: string;
  created_at: string;
}

export interface Repo {
  id: string;
  org_id: string;
  repo_key: string;
  display_name: string;
  created_at: string;
}

const iso = (ms = Date.now()) => new Date(ms).toISOString();

// ---- users

export async function upsertGitHubUser(
  db: Db,
  gh: { id: number; login: string; name?: string | null; email?: string | null; avatar_url?: string | null },
): Promise<User> {
  const existing = await db.first<User>("SELECT * FROM users WHERE github_id = ?", gh.id);
  if (existing) {
    await db.run(
      "UPDATE users SET login = ?, name = ?, email = ?, avatar_url = ? WHERE id = ?",
      gh.login,
      gh.name ?? null,
      gh.email ?? null,
      gh.avatar_url ?? null,
      existing.id,
    );
    return {
      ...existing,
      login: gh.login,
      name: gh.name ?? null,
      email: gh.email ?? null,
      avatar_url: gh.avatar_url ?? null,
    };
  }
  const user: User = {
    id: newId(),
    github_id: gh.id,
    login: gh.login,
    name: gh.name ?? null,
    email: gh.email ?? null,
    avatar_url: gh.avatar_url ?? null,
  };
  await db.run(
    "INSERT INTO users (id, github_id, login, name, email, avatar_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    user.id,
    user.github_id,
    user.login,
    user.name,
    user.email,
    user.avatar_url,
    iso(),
  );
  return user;
}

export function getUser(db: Db, id: string): Promise<User | null> {
  return db.first<User>("SELECT * FROM users WHERE id = ?", id);
}

// ---- web sessions (dashboard): a random id in an HttpOnly cookie, stored hashed. A session lasts 30 days from its
// last use and never more than 90 days from sign-in; its expiry moves forward at most once a day, so using the
// dashboard isn't a database write per request.

export const SESSION_DAYS = 30;
export const SESSION_MAX_DAYS = 90;
const DAY_MS = 86_400_000;

/** A browser session; `ssoOrgId` is the org it signed in to through SSO (null for GitHub sign-in). */
export async function createWebSession(
  db: Db,
  userId: string,
  ssoOrgId: string | null = null,
): Promise<{ id: string; csrf: string }> {
  const id = newSecret(40);
  const csrf = newSecret(32);
  await db.run(
    "INSERT INTO web_sessions (id_hash, user_id, csrf, created_at, expires_at, sso_org_id) VALUES (?, ?, ?, ?, ?, ?)",
    await sha256Hex(id),
    userId,
    csrf,
    iso(),
    iso(Date.now() + SESSION_DAYS * 86_400_000),
    ssoOrgId,
  );
  return { id, csrf };
}

export async function webSession(
  db: Db,
  id: string,
): Promise<{ user_id: string; csrf: string; sso_org_id: string | null } | null> {
  const hash = await sha256Hex(id);
  const row = await db.first<{
    user_id: string;
    csrf: string;
    created_at: string;
    expires_at: string;
    sso_org_id: string | null;
  }>("SELECT user_id, csrf, created_at, expires_at, sso_org_id FROM web_sessions WHERE id_hash = ?", hash);
  const now = Date.now();
  if (!row) return null;
  const end = Date.parse(row.created_at) + SESSION_MAX_DAYS * DAY_MS;
  if (row.expires_at <= iso(now) || end <= now) return null;
  const next = Math.min(now + SESSION_DAYS * DAY_MS, end);
  if (next - Date.parse(row.expires_at) >= DAY_MS)
    await db.run("UPDATE web_sessions SET expires_at = ? WHERE id_hash = ?", iso(next), hash);
  return { user_id: row.user_id, csrf: row.csrf, sso_org_id: row.sso_org_id };
}

export async function deleteWebSession(db: Db, id: string): Promise<void> {
  await db.run("DELETE FROM web_sessions WHERE id_hash = ?", await sha256Hex(id));
}

// ---- API tokens: shown once, stored as SHA-256

export async function createApiToken(
  db: Db,
  opts: {
    userId: string;
    orgId?: string | null;
    name: string;
    scopes: Scope[];
    /** The org whose SSO the minting session signed in through (null when it didn't). */
    ssoOrgId?: string | null;
  },
): Promise<{ id: string; token: string }> {
  const token = newApiToken();
  const id = newId();
  await db.run(
    "INSERT INTO api_tokens (id, user_id, org_id, name, token_hash, scopes, created_at, sso_org_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    id,
    opts.userId,
    opts.orgId ?? null,
    opts.name,
    await sha256Hex(token),
    opts.scopes.join(" "),
    iso(),
    opts.ssoOrgId ?? null,
  );
  return { id, token };
}

export interface TokenPrincipal {
  tokenId: string;
  userId: string;
  orgId: string | null;
  scopes: Scope[];
  ssoOrgId: string | null;
}

/** How stale a token's `last_used_at` may get before a use records it again (a write an hour, not per request). */
export const LAST_USED_EVERY_MS = 3_600_000;

/** Whether a `last_used_at` is old enough to record a new use. */
export const lastUsedStale = (lastUsedAt: string | null, now = Date.now()) =>
  !lastUsedAt || Date.parse(lastUsedAt) <= now - LAST_USED_EVERY_MS;

export async function tokenPrincipal(db: Db, token: string): Promise<TokenPrincipal | null> {
  if (!/^lk_live_[0-9A-Za-z]{32}$/.test(token)) return null;
  const row = await db.first<{
    id: string;
    user_id: string;
    org_id: string | null;
    scopes: string;
    sso_org_id: string | null;
    last_used_at: string | null;
  }>(
    "SELECT id, user_id, org_id, scopes, sso_org_id, last_used_at FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL",
    await sha256Hex(token),
  );
  if (!row) return null;
  if (lastUsedStale(row.last_used_at))
    await db.run("UPDATE api_tokens SET last_used_at = ? WHERE id = ?", iso(), row.id);
  return {
    tokenId: row.id,
    userId: row.user_id,
    orgId: row.org_id,
    scopes: row.scopes.split(" ") as Scope[],
    ssoOrgId: row.sso_org_id,
  };
}

export async function listTokens(db: Db, userId: string) {
  return db.all<{
    id: string;
    name: string;
    scopes: string;
    org_id: string | null;
    created_at: string;
    last_used_at: string | null;
  }>(
    "SELECT id, name, scopes, org_id, created_at, last_used_at FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at",
    userId,
  );
}

export async function revokeToken(db: Db, userId: string, id: string): Promise<boolean> {
  const r = await db.run(
    "UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
    iso(),
    id,
    userId,
  );
  return r.changes > 0;
}

// ---- device flow (RFC 8628 style)

export const DEVICE_EXPIRES_S = 600;
export const DEVICE_INTERVAL_S = 5;

export async function startDevice(
  db: Db,
  clientName: string,
): Promise<{ deviceCode: string; userCode: string }> {
  await db.run("DELETE FROM device_codes WHERE expires_at <= ?", iso());
  const deviceCode = newSecret(40);
  for (let attempt = 0; ; attempt++) {
    const userCode = newUserCode();
    try {
      await db.run(
        "INSERT INTO device_codes (device_code_hash, user_code, status, client_name, expires_at) VALUES (?, ?, 'pending', ?, ?)",
        await sha256Hex(deviceCode),
        userCode,
        clientName,
        iso(Date.now() + DEVICE_EXPIRES_S * 1000),
      );
      return { deviceCode, userCode };
    } catch (err) {
      if (attempt >= 3) throw err; // a user-code collision three times in a row is not a collision
    }
  }
}

export async function approveDevice(
  db: Db,
  userCode: string,
  userId: string,
  approve: boolean,
  ssoOrgId: string | null,
): Promise<boolean> {
  const r = await db.run(
    "UPDATE device_codes SET status = ?, user_id = ?, sso_org_id = ? WHERE user_code = ? AND status = 'pending' AND expires_at > ?",
    approve ? "approved" : "denied",
    userId,
    ssoOrgId,
    userCode
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .replace(/^(.{4})(.{4})$/, "$1-$2"),
    iso(),
  );
  return r.changes > 0;
}

export type DevicePoll =
  | { status: "pending" | "slow_down" | "denied" | "expired" }
  | { status: "approved"; userId: string; clientName: string; ssoOrgId: string | null };

/** Polls a device code; an approved code is consumed by the first successful poll. */
export async function pollDevice(db: Db, deviceCode: string): Promise<DevicePoll> {
  const hash = await sha256Hex(deviceCode);
  const row = await db.first<{
    status: string;
    user_id: string | null;
    client_name: string;
    expires_at: string;
    last_polled_at: string | null;
    sso_org_id: string | null;
  }>(
    "SELECT status, user_id, client_name, expires_at, last_polled_at, sso_org_id FROM device_codes WHERE device_code_hash = ?",
    hash,
  );
  if (!row || row.expires_at <= iso() || row.status === "consumed") return { status: "expired" };
  if (row.status === "denied") return { status: "denied" };
  const tooSoon =
    row.last_polled_at && Date.parse(row.last_polled_at) > Date.now() - (DEVICE_INTERVAL_S - 1) * 1000;
  await db.run("UPDATE device_codes SET last_polled_at = ? WHERE device_code_hash = ?", iso(), hash);
  if (row.status === "pending") return { status: tooSoon ? "slow_down" : "pending" };
  const consumed = await db.run(
    "UPDATE device_codes SET status = 'consumed' WHERE device_code_hash = ? AND status = 'approved'",
    hash,
  );
  if (consumed.changes === 0) return { status: "expired" };
  return { status: "approved", userId: row.user_id!, clientName: row.client_name, ssoOrgId: row.sso_org_id };
}

// ---- orgs, memberships, repos

/** Most orgs one person may own; each is a room namespace and a quota share, so sign-ups can't mint them freely. */
export const MAX_OWNED_ORGS = 5;

/** How many orgs a person owns, and whether they've had their Team trial (they created an org before). */
export async function orgAllowance(db: Db, userId: string): Promise<{ owned: number; hadTrial: boolean }> {
  const row = await db.first<{ owned: number; created: number }>(
    `SELECT (SELECT COUNT(*) FROM memberships WHERE user_id = ? AND role = 'owner') AS owned,
            (SELECT COUNT(*) FROM orgs WHERE created_by = ?) AS created`,
    userId,
    userId,
  );
  return { owned: Number(row?.owned ?? 0), hadTrial: Number(row?.created ?? 0) > 0 };
}

/**
 * Creates an org owned by `owner`. A person's first org starts with 14 days of Team (PLAN.md §22); later ones start
 * on Free (trial already used), so new orgs can't be a way to renew the trial.
 */
export async function createOrg(
  db: Db,
  owner: string,
  slug: string,
  name: string,
  opts: { trial: boolean } = { trial: true },
): Promise<Org> {
  const org: Org = { id: newId(), slug, name, plan: "free", created_at: iso() };
  const trialEndsAt = opts.trial ? newOrgBilling(org.created_at).trialEndsAt : org.created_at;
  await db.batch([
    {
      sql: "INSERT INTO orgs (id, slug, name, plan, created_at, trial_ends_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
      params: [org.id, slug, name, org.plan, org.created_at, trialEndsAt, owner],
    },
    {
      sql: "INSERT INTO memberships (org_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)",
      params: [org.id, owner, org.created_at],
    },
  ]);
  return org;
}

export function orgBySlug(db: Db, slug: string): Promise<Org | null> {
  return db.first<Org>("SELECT id, slug, name, plan, created_at FROM orgs WHERE slug = ?", slug);
}

export function userOrgs(db: Db, userId: string) {
  return db.all<Org & { role: Role }>(
    "SELECT o.id, o.slug, o.name, o.plan, o.created_at, m.role FROM orgs o JOIN memberships m ON m.org_id = o.id WHERE m.user_id = ? ORDER BY o.slug",
    userId,
  );
}

export async function roleIn(db: Db, orgId: string, userId: string): Promise<Role | null> {
  const row = await db.first<{ role: Role }>(
    "SELECT role FROM memberships WHERE org_id = ? AND user_id = ?",
    orgId,
    userId,
  );
  return row?.role ?? null;
}

export function members(db: Db, orgId: string) {
  return db.all<{ id: string; login: string; name: string | null; avatar_url: string | null; role: Role }>(
    "SELECT u.id, u.login, u.name, u.avatar_url, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? ORDER BY u.login",
    orgId,
  );
}

/** Links a repository to an org; linking the same key again returns the existing repo. */
export async function linkRepo(db: Db, orgId: string, repoKey: string, displayName: string): Promise<Repo> {
  const existing = await db.first<Repo>(
    "SELECT * FROM repos WHERE org_id = ? AND repo_key = ?",
    orgId,
    repoKey,
  );
  if (existing) return existing;
  const repo: Repo = {
    id: newId(),
    org_id: orgId,
    repo_key: repoKey,
    display_name: displayName,
    created_at: iso(),
  };
  await db.run(
    "INSERT INTO repos (id, org_id, repo_key, display_name, created_at) VALUES (?, ?, ?, ?, ?)",
    repo.id,
    orgId,
    repoKey,
    displayName,
    repo.created_at,
  );
  return repo;
}

export function repoById(db: Db, id: string): Promise<Repo | null> {
  return db.first<Repo>("SELECT * FROM repos WHERE id = ?", id);
}

export function orgRepos(db: Db, orgId: string): Promise<Repo[]> {
  return db.all<Repo>("SELECT * FROM repos WHERE org_id = ? ORDER BY display_name", orgId);
}

// ---- room side effects: clash history and billing seats

export async function recordClashes(
  db: Db,
  repoId: string,
  opened: Clash[],
  resolvedIds: string[],
  at: string,
): Promise<void> {
  await db.batch([
    ...opened.map((c) => ({
      sql: `INSERT INTO clash_history (id, repo_id, rule, severity, lanes_json, symbols_json, summary, opened_at, state)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (repo_id, id) DO UPDATE SET severity = excluded.severity, summary = excluded.summary,
              state = excluded.state, resolved_at = NULL`,
      params: [
        c.id,
        repoId,
        c.rule,
        c.severity,
        JSON.stringify(c.lanes),
        JSON.stringify(c.symbols),
        c.summary,
        c.firstSeenAt,
        c.state,
      ],
    })),
    ...resolvedIds.map((id) => ({
      sql: "UPDATE clash_history SET resolved_at = ?, state = 'resolved' WHERE repo_id = ? AND id = ?",
      params: [at, repoId, id],
    })),
  ]);
}

export async function markActiveDev(db: Db, orgId: string, userId: string, at: string): Promise<void> {
  await db.run(
    "INSERT OR IGNORE INTO active_devs (org_id, month, user_id) VALUES (?, ?, ?)",
    orgId,
    at.slice(0, 7),
    userId,
  );
}

export function clashHistory(
  db: Db,
  repoId: string,
  opts: { state?: string; since?: string; limit: number },
) {
  return db.all<{
    id: string;
    rule: string;
    severity: string;
    lanes_json: string;
    summary: string;
    opened_at: string;
    resolved_at: string | null;
    state: string;
  }>(
    `SELECT id, rule, severity, lanes_json, summary, opened_at, resolved_at, state FROM clash_history
     WHERE repo_id = ? AND (? IS NULL OR state = ?) AND (? IS NULL OR opened_at >= ?)
     ORDER BY opened_at DESC LIMIT ?`,
    repoId,
    opts.state ?? null,
    opts.state ?? null,
    opts.since ?? null,
    opts.since ?? null,
    opts.limit,
  );
}

// ---- billing state (orgs.trial_ends_at / grace_until + subscriptions)

export async function getBilling(db: Db, orgId: string): Promise<Billing> {
  const org = await db.first<{
    trial_ends_at: string | null;
    grace_until: string | null;
    created_at: string;
  }>("SELECT trial_ends_at, grace_until, created_at FROM orgs WHERE id = ?", orgId);
  const sub = await db.first<{
    status: SubStatus;
    plan: Plan;
    seats: number;
    current_period_end: string | null;
    last_event_at: string;
  }>(
    "SELECT status, plan, seats, current_period_end, last_event_at FROM subscriptions WHERE org_id = ?",
    orgId,
  );
  if (!sub)
    return {
      ...newOrgBilling(org?.created_at ?? iso()),
      trialEndsAt: org?.trial_ends_at ?? null,
      graceUntil: org?.grace_until ?? null,
    };
  return {
    plan: sub.plan,
    status: sub.status,
    trialEndsAt: org?.trial_ends_at ?? null,
    graceUntil: org?.grace_until ?? null,
    currentPeriodEnd: sub.current_period_end,
    seats: sub.seats,
    lastEventAt: sub.last_event_at,
  };
}

export async function saveBilling(
  db: Db,
  orgId: string,
  b: Billing,
  provider: {
    name: string;
    customerId?: string | null;
    subscriptionId?: string | null;
    priceId?: string | null | undefined;
  },
): Promise<void> {
  await db.batch([
    {
      sql: "UPDATE orgs SET trial_ends_at = ?, grace_until = ?, plan = ? WHERE id = ?",
      params: [b.trialEndsAt, b.graceUntil, b.plan, orgId],
    },
    {
      sql: `INSERT INTO subscriptions (org_id, provider, provider_customer_id, provider_sub_id, price_id, status, plan, seats, current_period_end, updated_at, last_event_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (org_id) DO UPDATE SET provider_customer_id = COALESCE(excluded.provider_customer_id, provider_customer_id),
              provider_sub_id = COALESCE(excluded.provider_sub_id, provider_sub_id), price_id = COALESCE(excluded.price_id, price_id), status = excluded.status, plan = excluded.plan,
              seats = excluded.seats, current_period_end = excluded.current_period_end, updated_at = excluded.updated_at,
              last_event_at = excluded.last_event_at`,
      params: [
        orgId,
        provider.name,
        provider.customerId ?? null,
        provider.subscriptionId ?? null,
        provider.priceId ?? null,
        b.status ?? "canceled",
        b.plan,
        b.seats,
        b.currentPeriodEnd,
        iso(),
        b.lastEventAt ?? iso(),
      ],
    },
  ]);
}

export function subscriptionFor(db: Db, orgId: string) {
  return db.first<{ provider_customer_id: string | null; provider_sub_id: string | null }>(
    "SELECT provider_customer_id, provider_sub_id FROM subscriptions WHERE org_id = ?",
    orgId,
  );
}

/** Remembers a checkout this server opened for an org (its provider transaction id). */
export async function recordCheckout(db: Db, orgId: string, transactionId: string): Promise<void> {
  await db.run(
    "INSERT OR IGNORE INTO billing_checkouts (transaction_id, org_id, created_at) VALUES (?, ?, ?)",
    transactionId,
    orgId,
    iso(),
  );
}

/** The org a checkout was opened for, if this server opened it. */
export async function checkoutOrg(db: Db, transactionId: string): Promise<string | null> {
  const row = await db.first<{ org_id: string }>(
    "SELECT org_id FROM billing_checkouts WHERE transaction_id = ?",
    transactionId,
  );
  return row?.org_id ?? null;
}

/** The org a provider subscription is bound to, if any. */
export async function subscriptionOrg(db: Db, subscriptionId: string): Promise<string | null> {
  const row = await db.first<{ org_id: string }>(
    "SELECT org_id FROM subscriptions WHERE provider_sub_id = ?",
    subscriptionId,
  );
  return row?.org_id ?? null;
}

/** True the first time an event id is seen (webhook idempotency). */
export async function firstDelivery(db: Db, provider: string, eventId: string): Promise<boolean> {
  const r = await db.run(
    "INSERT OR IGNORE INTO webhook_events (provider, event_id, received_at) VALUES (?, ?, ?)",
    provider,
    eventId,
    iso(),
  );
  return r.changes > 0;
}

/** Undoes firstDelivery when the event couldn't be applied, so the provider's retry is processed. */
export async function forgetDelivery(db: Db, provider: string, eventId: string): Promise<void> {
  await db.run("DELETE FROM webhook_events WHERE provider = ? AND event_id = ?", provider, eventId);
}

export async function activeDevCount(db: Db, orgId: string, month: string): Promise<number> {
  const row = await db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM active_devs WHERE org_id = ? AND month = ?",
    orgId,
    month,
  );
  return Number(row?.n ?? 0);
}

// ---- invites

export const INVITE_DAYS = 14;

export async function createInvite(
  db: Db,
  orgId: string,
  githubLogin: string,
  role: "admin" | "member",
  by: string,
) {
  const token = newSecret(32);
  const id = newId();
  await db.run(
    "INSERT INTO invites (id, org_id, github_login, role, token_hash, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    id,
    orgId,
    githubLogin.toLowerCase(),
    role,
    await sha256Hex(token),
    by,
    iso(Date.now() + INVITE_DAYS * 86_400_000),
  );
  return { id, token };
}

export function listInvites(db: Db, orgId: string) {
  return db.all<{ id: string; github_login: string; role: string; expires_at: string }>(
    "SELECT id, github_login, role, expires_at FROM invites WHERE org_id = ? AND expires_at > ? ORDER BY github_login",
    orgId,
    iso(),
  );
}

/** Withdraws a pending invite; false when the org has no such invite. */
export async function revokeInvite(db: Db, orgId: string, id: string): Promise<boolean> {
  const r = await db.run("DELETE FROM invites WHERE org_id = ? AND id = ?", orgId, id);
  return r.changes > 0;
}

/**
 * Accepts an invite for the signed-in user. The invite names a GitHub login, so only a GitHub account (a positive
 * GitHub id; SSO and SCIM users have negative ones) with that login can accept it. It also lapses once the person
 * who sent it is no longer an owner or admin of the org.
 */
export async function acceptInvite(
  db: Db,
  token: string,
  user: { id: string; login: string; github_id: number },
) {
  const hash = await sha256Hex(token);
  const inv = await db.first<{
    id: string;
    org_id: string;
    github_login: string;
    role: Role;
    expires_at: string;
    created_by: string;
  }>("SELECT id, org_id, github_login, role, expires_at, created_by FROM invites WHERE token_hash = ?", hash);
  if (!inv || inv.expires_at <= iso() || user.github_id <= 0 || inv.github_login !== user.login.toLowerCase())
    return null;
  const inviter = await roleIn(db, inv.org_id, inv.created_by);
  if (inviter !== "owner" && inviter !== "admin") return null;
  await db.batch([
    {
      sql: "INSERT OR IGNORE INTO memberships (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
      params: [inv.org_id, user.id, inv.role, iso()],
    },
    { sql: "DELETE FROM invites WHERE id = ?", params: [inv.id] },
  ]);
  return inv.org_id;
}

export async function removeMember(
  db: Db,
  orgId: string,
  userId: string,
): Promise<"removed" | "last_owner" | "not_found"> {
  const role = await roleIn(db, orgId, userId);
  if (!role) return "not_found";
  if (role === "owner") {
    const owners = await db.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM memberships WHERE org_id = ? AND role = 'owner'",
      orgId,
    );
    if (Number(owners?.n) <= 1) return "last_owner";
  }
  await db.run("DELETE FROM memberships WHERE org_id = ? AND user_id = ?", orgId, userId);
  return "removed";
}

// ---- deleting an org or an account, and a person's export (privacy policy §6–7)

/** Tables keyed by a repository, then by an org; deleted explicitly so nothing depends on foreign-key settings. */
const REPO_TABLES = [
  "clash_history",
  "ci_reports",
  "landing_queues",
  "landing_events",
  "usage_daily",
  "budgets",
];
const ORG_TABLES = [
  "usage_daily",
  "budgets",
  "repos",
  "memberships",
  "invites",
  "active_devs",
  "subscriptions",
  "billing_checkouts",
  "slack_installs",
  "notifications",
  "sso_connections",
  "sso_identities",
  "scim_tokens",
  "scim_users",
  "org_domains",
  "org_policies",
  "audit_events",
  "audit_state",
  "api_tokens",
  "repo_surfaces",
  "org_producers",
  "org_consumers",
  "oidc_trust",
  "oidc_requests",
  "sso_role_config",
];

/**
 * Deletes an org and everything stored for it in the database, in one transaction: its repositories' history,
 * queues and reports, members, invites, billing rows, integrations, policy, audit log, and the tokens and sessions
 * scoped to it. Returns the repository ids, whose rooms and archives the caller purges.
 */
export async function deleteOrgData(db: Db, orgId: string): Promise<string[]> {
  const repos = (await db.all<{ id: string }>("SELECT id FROM repos WHERE org_id = ?", orgId)).map(
    (r) => r.id,
  );
  const statements: { sql: string; params: unknown[] }[] = [];
  for (const table of REPO_TABLES)
    statements.push({
      sql: `DELETE FROM ${table} WHERE repo_id IN (SELECT id FROM repos WHERE org_id = ?)`,
      params: [orgId],
    });
  for (const table of ORG_TABLES)
    statements.push({ sql: `DELETE FROM ${table} WHERE org_id = ?`, params: [orgId] });
  // Sign-ins through this org's SSO end with it.
  for (const table of ["web_sessions", "api_tokens", "device_codes"])
    statements.push({ sql: `DELETE FROM ${table} WHERE sso_org_id = ?`, params: [orgId] });
  statements.push({ sql: "DELETE FROM orgs WHERE id = ?", params: [orgId] });
  await db.batch(statements);
  return repos;
}

/** Orgs where `userId` is the only owner: with other members (blocking) or alone (deleted with the account). */
export async function soleOwnedOrgs(
  db: Db,
  userId: string,
): Promise<{ id: string; slug: string; others: number }[]> {
  const rows = await db.all<{ id: string; slug: string; owners: number; members: number }>(
    `SELECT o.id, o.slug,
       (SELECT COUNT(*) FROM memberships x WHERE x.org_id = o.id AND x.role = 'owner') AS owners,
       (SELECT COUNT(*) FROM memberships x WHERE x.org_id = o.id) AS members
     FROM orgs o JOIN memberships m ON m.org_id = o.id
     WHERE m.user_id = ? AND m.role = 'owner'`,
    userId,
  );
  return rows
    .filter((r) => Number(r.owners) === 1)
    .map((r) => ({ id: r.id, slug: r.slug, others: Number(r.members) - 1 }));
}

/** Deletes a person's account: memberships, tokens, sessions, sign-in links, usage rows, then the user. */
export async function deleteUserData(db: Db, userId: string): Promise<void> {
  const tables = [
    "memberships",
    "api_tokens",
    "web_sessions",
    "device_codes",
    "sso_identities",
    "scim_users",
    "active_devs",
    "usage_daily",
  ];
  await db.batch([
    ...tables.map((table) => ({ sql: `DELETE FROM ${table} WHERE user_id = ?`, params: [userId] })),
    // GitHub Actions approvals they granted end with them (ADR 0038): another admin approves again.
    { sql: "DELETE FROM oidc_trust WHERE approved_by = ?", params: [userId] },
    { sql: "DELETE FROM users WHERE id = ?", params: [userId] },
  ]);
}

/** Everything the service holds about a person, for `GET /v1/me/export` (no secrets or hashes). */
export async function userExport(db: Db, userId: string) {
  const [user, memberships, tokens, sessions, identities] = await Promise.all([
    db.first<Record<string, unknown>>(
      "SELECT id, github_id, login, name, email, avatar_url, created_at FROM users WHERE id = ?",
      userId,
    ),
    db.all<Record<string, unknown>>(
      "SELECT o.slug AS org, o.name AS org_name, m.role, m.created_at AS joined_at FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = ? ORDER BY m.created_at",
      userId,
    ),
    db.all<Record<string, unknown>>(
      "SELECT t.name, t.scopes, o.slug AS org, t.created_at, t.last_used_at, t.revoked_at FROM api_tokens t LEFT JOIN orgs o ON o.id = t.org_id WHERE t.user_id = ? ORDER BY t.created_at",
      userId,
    ),
    db.all<Record<string, unknown>>(
      "SELECT created_at, expires_at FROM web_sessions WHERE user_id = ? ORDER BY created_at",
      userId,
    ),
    db.all<Record<string, unknown>>(
      "SELECT o.slug AS org, i.issuer, i.subject, i.created_at FROM sso_identities i JOIN orgs o ON o.id = i.org_id WHERE i.user_id = ?",
      userId,
    ),
  ]);
  return { user, memberships, tokens, sessions, ssoIdentities: identities };
}

/** Changes a member's role; the org always keeps at least one owner. */
export async function setMemberRole(
  db: Db,
  orgId: string,
  userId: string,
  role: Role,
): Promise<"changed" | "last_owner" | "not_found"> {
  const current = await roleIn(db, orgId, userId);
  if (!current) return "not_found";
  if (current === "owner" && role !== "owner") {
    const owners = await db.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM memberships WHERE org_id = ? AND role = 'owner'",
      orgId,
    );
    if (Number(owners?.n) <= 1) return "last_owner";
  }
  await db.run("UPDATE memberships SET role = ? WHERE org_id = ? AND user_id = ?", role, orgId, userId);
  return "changed";
}

// ---- CI reports (from the GitHub Action with a ci token)

/** Pull requests whose latest report a repository keeps (the dashboard lists the latest report per PR). */
export const MAX_CI_PRS = 100;

/**
 * Stores a report as its pull request's latest, dropping the PR's earlier reports and the reports of PRs beyond the
 * repository's MAX_CI_PRS most recent, so a `ci` token can't grow the table without bound.
 */
export async function addCiReport(
  db: Db,
  r: { repoId: string; prNumber: number; headSha: string; verdict: string; json: string },
): Promise<void> {
  const id = newId();
  await db.batch([
    {
      sql: "INSERT INTO ci_reports (id, repo_id, pr_number, head_sha, verdict, json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      params: [id, r.repoId, r.prNumber, r.headSha, r.verdict, r.json, iso()],
    },
    {
      sql: "DELETE FROM ci_reports WHERE repo_id = ? AND pr_number = ? AND id != ?",
      params: [r.repoId, r.prNumber, id],
    },
    {
      sql: `DELETE FROM ci_reports WHERE repo_id = ? AND id NOT IN
              (SELECT id FROM ci_reports WHERE repo_id = ? ORDER BY created_at DESC, id LIMIT ?)`,
      params: [r.repoId, r.repoId, MAX_CI_PRS],
    },
  ]);
}

/** The latest report per pull request. */
export function latestCiReports(db: Db, repoId: string) {
  return db.all<{ pr_number: number; head_sha: string; verdict: string; json: string; created_at: string }>(
    `SELECT pr_number, head_sha, verdict, json, created_at FROM ci_reports r
     WHERE repo_id = ? AND created_at = (SELECT MAX(created_at) FROM ci_reports WHERE repo_id = r.repo_id AND pr_number = r.pr_number)
     ORDER BY pr_number DESC LIMIT 100`,
    repoId,
  );
}

// ---- history stats for the dashboard, and how long history is kept

/** Most clash rows whose symbols one history request counts. */
const HISTORY_TOP_ROWS = 5000;

/** Days of clash history, CI reports and usage an org keeps: the plan's promise (Enterprise 365, otherwise 90). */
export const historyDays = (plan: Plan) => (plan === "enterprise" ? 365 : 90);

/** Removes an org's clash history, CI reports, usage rows and landing events older than `days` (the daily job). */
export async function pruneHistory(db: Db, orgId: string, days: number, now = Date.now()): Promise<void> {
  const cutoff = iso(now - days * DAY_MS);
  await db.batch([
    {
      sql: "DELETE FROM clash_history WHERE repo_id IN (SELECT id FROM repos WHERE org_id = ?) AND opened_at < ?",
      params: [orgId, cutoff],
    },
    {
      sql: "DELETE FROM ci_reports WHERE repo_id IN (SELECT id FROM repos WHERE org_id = ?) AND created_at < ?",
      params: [orgId, cutoff],
    },
    { sql: "DELETE FROM usage_daily WHERE org_id = ? AND day < ?", params: [orgId, cutoff.slice(0, 10)] },
    {
      sql: "DELETE FROM landing_events WHERE repo_id IN (SELECT id FROM repos WHERE org_id = ?) AND at < ?",
      params: [orgId, cutoff],
    },
  ]);
}

export async function historyStats(db: Db, repoId: string, sinceDays: number) {
  const since = iso(Date.now() - sinceDays * 86_400_000);
  const [perDay, mttr, top] = await Promise.all([
    db.all<{ day: string; severity: string; n: number }>(
      `SELECT substr(opened_at, 1, 10) AS day, severity, COUNT(*) AS n FROM clash_history
       WHERE repo_id = ? AND opened_at >= ? GROUP BY day, severity ORDER BY day`,
      repoId,
      since,
    ),
    db.first<{ minutes: number | null }>(
      `SELECT AVG((julianday(resolved_at) - julianday(opened_at)) * 1440) AS minutes FROM clash_history
       WHERE repo_id = ? AND resolved_at IS NOT NULL AND opened_at >= ?`,
      repoId,
      since,
    ),
    // The top symbols come from the most recent clashes only, so a busy year can't make one request parse them all.
    db.all<{ symbols_json: string }>(
      "SELECT symbols_json FROM clash_history WHERE repo_id = ? AND opened_at >= ? ORDER BY opened_at DESC LIMIT ?",
      repoId,
      since,
      HISTORY_TOP_ROWS,
    ),
  ]);
  const counts = new Map<string, number>();
  for (const r of top)
    for (const s of JSON.parse(r.symbols_json) as string[]) counts.set(s, (counts.get(s) ?? 0) + 1);
  return {
    perDay: perDay.map((r) => ({ day: r.day, severity: r.severity, count: Number(r.n) })),
    meanMinutesToResolve:
      mttr?.minutes === null || mttr?.minutes === undefined ? null : Math.round(Number(mttr.minutes)),
    topSymbols: [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([symbol, count]) => ({ symbol, count })),
  };
}

/** Paid subscriptions whose seat count may need updating. */
export function activeSubscriptions(db: Db) {
  return db.all<{ org_id: string; provider_sub_id: string; price_id: string; seats: number }>(
    "SELECT org_id, provider_sub_id, price_id, seats FROM subscriptions WHERE status IN ('active', 'past_due') AND provider_sub_id IS NOT NULL AND price_id IS NOT NULL",
  );
}

export async function setSeats(db: Db, orgId: string, seats: number): Promise<void> {
  await db.run("UPDATE subscriptions SET seats = ?, updated_at = ? WHERE org_id = ?", seats, iso(), orgId);
}

// ---- single sign-on (OIDC)

export interface SsoConnection {
  org_id: string;
  issuer: string;
  client_id: string;
  client_secret_enc: string;
  /** Comma-separated. */
  allowed_domains: string;
  enforced: number;
  /** "oidc" (direct OpenID Connect) or "workos" (SAML and others through WorkOS). */
  kind: "oidc" | "workos";
  /** The WorkOS organization, for a WorkOS connection. */
  provider_org: string | null;
}

export function ssoConnection(db: Db, orgId: string): Promise<SsoConnection | null> {
  return db.first<SsoConnection>(
    "SELECT org_id, issuer, client_id, client_secret_enc, allowed_domains, enforced, kind, provider_org FROM sso_connections WHERE org_id = ?",
    orgId,
  );
}

export async function saveSsoConnection(
  db: Db,
  c: {
    orgId: string;
    issuer: string;
    clientId: string;
    clientSecretEnc: string;
    allowedDomains: readonly string[];
    enforced: boolean;
    by: string;
    kind?: "oidc" | "workos";
    providerOrg?: string | null;
  },
): Promise<void> {
  const first = !(await db.first("SELECT 1 FROM sso_connections WHERE org_id = ?", c.orgId));
  await db.batch([
    {
      sql: `INSERT INTO sso_connections (org_id, issuer, client_id, client_secret_enc, allowed_domains, enforced, created_by, created_at, kind, provider_org)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (org_id) DO UPDATE SET issuer = excluded.issuer, client_id = excluded.client_id,
              client_secret_enc = excluded.client_secret_enc, allowed_domains = excluded.allowed_domains,
              enforced = excluded.enforced, kind = excluded.kind, provider_org = excluded.provider_org`,
      params: [
        c.orgId,
        c.issuer,
        c.clientId,
        c.clientSecretEnc,
        c.allowedDomains.join(","),
        c.enforced ? 1 : 0,
        c.by,
        iso(),
        c.kind ?? "oidc",
        c.providerOrg ?? null,
      ],
    },
    // The org's first connection adopts the people its directory provisioned before SSO existed. Changing the
    // issuer later binds nobody: those people stay bound to the issuer they were provisioned under.
    ...(first
      ? [
          {
            sql: "UPDATE scim_users SET sso_issuer = ? WHERE org_id = ? AND sso_issuer IS NULL",
            params: [c.issuer, c.orgId],
          },
        ]
      : []),
  ]);
}

/**
 * The user an IdP subject is in this org, created (and added as a member) on first sign-in. Identities are keyed by
 * (org, issuer, subject) and never matched to an existing account by email: without domain verification, the org's
 * IdP could assert anyone's address. SSO users have no GitHub account: `users.github_id` is NOT NULL, so they get
 * a random negative id (GitHub ids are positive) and their email as `login`, which can't equal a GitHub login, so
 * a GitHub-addressed invite never matches them.
 */
export async function ssoUser(
  db: Db,
  orgId: string,
  issuer: string,
  claims: { sub: string; email?: string | undefined; name?: string | undefined },
  /**
   * A user already provisioned for this person (SCIM), to attach this identity to instead of a new user. The caller
   * passes it only when the person was provisioned under this issuer (scim_users.sso_issuer).
   */
  linkTo?: string,
): Promise<User> {
  const find = () =>
    db.first<User>(
      `SELECT u.* FROM sso_identities i JOIN users u ON u.id = i.user_id
       WHERE i.org_id = ? AND i.issuer = ? AND i.subject = ?`,
      orgId,
      issuer,
      claims.sub,
    );
  const known = await find();
  const login = claims.email?.includes("@")
    ? claims.email.toLowerCase()
    : `${claims.sub}@${new URL(issuer).host}`;
  if (known) {
    await db.run(
      "UPDATE users SET login = ?, name = ?, email = ? WHERE id = ?",
      login,
      claims.name ?? null,
      claims.email ?? null,
      known.id,
    );
    return { ...known, login, name: claims.name ?? null, email: claims.email ?? null };
  }
  if (linkTo) {
    const provisioned = await db.first<User>("SELECT * FROM users WHERE id = ?", linkTo);
    if (provisioned) {
      await db.run(
        "INSERT OR IGNORE INTO sso_identities (org_id, issuer, subject, user_id, created_at) VALUES (?, ?, ?, ?, ?)",
        orgId,
        issuer,
        claims.sub,
        linkTo,
        iso(),
      );
      return (await find()) ?? provisioned;
    }
  }
  const random = crypto.getRandomValues(new Uint32Array(2));
  const user: User = {
    id: newId(),
    github_id: -((random[0]! & 0xfffff) * 2 ** 32 + random[1]! + 1),
    login,
    name: claims.name ?? null,
    email: claims.email ?? null,
    avatar_url: null,
  };
  const now = iso();
  try {
    await db.batch([
      {
        sql: "INSERT INTO users (id, github_id, login, name, email, avatar_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        params: [user.id, user.github_id, user.login, user.name, user.email, null, now],
      },
      {
        sql: "INSERT INTO sso_identities (org_id, issuer, subject, user_id, created_at) VALUES (?, ?, ?, ?, ?)",
        params: [orgId, issuer, claims.sub, user.id, now],
      },
      {
        sql: "INSERT OR IGNORE INTO memberships (org_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)",
        params: [orgId, user.id, now],
      },
    ]);
  } catch (err) {
    // Two first sign-ins for the same subject at once: the batch is one transaction, so the loser left nothing
    // behind; use the winner's user.
    const winner = await find();
    if (winner) return winner;
    throw err;
  }
  return user;
}
