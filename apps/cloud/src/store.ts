// Queries for the cloud API. Every function takes a Db, so both hosts share them.
import type { Clash } from "@lanekeeper/protocol";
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

// ---- web sessions (dashboard): a random id in an HttpOnly cookie, stored hashed, 30-day rolling

export const SESSION_DAYS = 30;

export async function createWebSession(db: Db, userId: string): Promise<{ id: string; csrf: string }> {
  const id = newSecret(40);
  const csrf = newSecret(32);
  await db.run(
    "INSERT INTO web_sessions (id_hash, user_id, csrf, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    await sha256Hex(id),
    userId,
    csrf,
    iso(),
    iso(Date.now() + SESSION_DAYS * 86_400_000),
  );
  return { id, csrf };
}

export async function webSession(db: Db, id: string): Promise<{ user_id: string; csrf: string } | null> {
  const hash = await sha256Hex(id);
  const row = await db.first<{ user_id: string; csrf: string; expires_at: string }>(
    "SELECT user_id, csrf, expires_at FROM web_sessions WHERE id_hash = ?",
    hash,
  );
  if (!row || row.expires_at <= iso()) return null;
  await db.run(
    "UPDATE web_sessions SET expires_at = ? WHERE id_hash = ?",
    iso(Date.now() + SESSION_DAYS * 86_400_000),
    hash,
  );
  return row;
}

export async function deleteWebSession(db: Db, id: string): Promise<void> {
  await db.run("DELETE FROM web_sessions WHERE id_hash = ?", await sha256Hex(id));
}

// ---- API tokens: shown once, stored as SHA-256

export async function createApiToken(
  db: Db,
  opts: { userId: string; orgId?: string | null; name: string; scopes: Scope[] },
): Promise<{ id: string; token: string }> {
  const token = newApiToken();
  const id = newId();
  await db.run(
    "INSERT INTO api_tokens (id, user_id, org_id, name, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    id,
    opts.userId,
    opts.orgId ?? null,
    opts.name,
    await sha256Hex(token),
    opts.scopes.join(" "),
    iso(),
  );
  return { id, token };
}

export interface TokenPrincipal {
  tokenId: string;
  userId: string;
  orgId: string | null;
  scopes: Scope[];
}

export async function tokenPrincipal(db: Db, token: string): Promise<TokenPrincipal | null> {
  if (!/^lk_live_[0-9A-Za-z]{32}$/.test(token)) return null;
  const row = await db.first<{ id: string; user_id: string; org_id: string | null; scopes: string }>(
    "SELECT id, user_id, org_id, scopes FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL",
    await sha256Hex(token),
  );
  if (!row) return null;
  await db.run("UPDATE api_tokens SET last_used_at = ? WHERE id = ?", iso(), row.id);
  return {
    tokenId: row.id,
    userId: row.user_id,
    orgId: row.org_id,
    scopes: row.scopes.split(" ") as Scope[],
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
): Promise<boolean> {
  const r = await db.run(
    "UPDATE device_codes SET status = ?, user_id = ? WHERE user_code = ? AND status = 'pending' AND expires_at > ?",
    approve ? "approved" : "denied",
    userId,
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
  | { status: "approved"; userId: string; clientName: string };

/** Polls a device code; an approved code is consumed by the first successful poll. */
export async function pollDevice(db: Db, deviceCode: string): Promise<DevicePoll> {
  const hash = await sha256Hex(deviceCode);
  const row = await db.first<{
    status: string;
    user_id: string | null;
    client_name: string;
    expires_at: string;
    last_polled_at: string | null;
  }>(
    "SELECT status, user_id, client_name, expires_at, last_polled_at FROM device_codes WHERE device_code_hash = ?",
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
  return { status: "approved", userId: row.user_id!, clientName: row.client_name };
}

// ---- orgs, memberships, repos

export async function createOrg(db: Db, owner: string, slug: string, name: string): Promise<Org> {
  const org: Org = { id: newId(), slug, name, plan: "free", created_at: iso() };
  await db.batch([
    {
      sql: "INSERT INTO orgs (id, slug, name, plan, created_at) VALUES (?, ?, ?, ?, ?)",
      params: [org.id, slug, name, org.plan, org.created_at],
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
