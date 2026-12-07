// SCIM 2.0 directory sync (RFC 7643/7644; PLAN.md §26; ADR 0018): the org's identity provider (Okta, Entra ID, …)
// provisions people as members and deprovisions them, with a per-org bearer token. Base URL: `<API_URL>/v1/scim/v2`.
// Written to what Okta and Entra actually send: Okta deactivates with a path-less `replace` of `{active:false}`,
// Entra with `Replace` on path `active` and often the string "False"; ops are matched case-insensitively.
import { Hono } from "hono";
import { z } from "zod";
import { appendAudit } from "./audit.ts";
import type { App } from "./auth.ts";
import { newId, newSecret, sha256Hex } from "./crypto.ts";
import { type Db, d1 } from "./db.ts";
import { orgPlanAllows } from "./plans.ts";
import { lastUsedStale, removeMember } from "./store.ts";

const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const LIST = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const ERROR = "urn:ietf:params:scim:api:messages:2.0:Error";
const TOKEN_RE = /^lk_scim_[0-9A-Za-z]{40}$/;

type Scim = { Bindings: App["Bindings"]; Variables: App["Variables"] & { scimOrg: string } };

/** A new SCIM token for an org (replacing any earlier one); returned once, stored hashed. */
export async function createScimToken(db: Db, orgId: string, by: string): Promise<string> {
  const token = `lk_scim_${newSecret(40)}`;
  await db.run(
    `INSERT INTO scim_tokens (org_id, token_hash, created_by, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (org_id) DO UPDATE SET token_hash = excluded.token_hash, created_by = excluded.created_by,
       created_at = excluded.created_at, last_used_at = NULL`,
    orgId,
    await sha256Hex(token),
    by,
    new Date().toISOString(),
  );
  return token;
}

const Name = z.looseObject({
  givenName: z.string().max(200).optional(),
  familyName: z.string().max(200).optional(),
});
const Email = z.looseObject({
  value: z.string().max(320),
  primary: z.boolean().optional(),
  type: z.string().optional(),
});
/** Booleans as IdPs send them: Entra writes "True"/"False" strings. */
const Bool = z.union([
  z.boolean(),
  z.enum(["True", "False", "true", "false"]).transform((v) => v.toLowerCase() === "true"),
]);

const UserBody = z.looseObject({
  userName: z.string().trim().min(1).max(320),
  externalId: z.string().max(200).optional(),
  active: Bool.default(true),
  displayName: z.string().max(200).optional(),
  name: Name.optional(),
  emails: z.array(Email).max(20).optional(),
});
type UserBody = z.infer<typeof UserBody>;

const PatchBody = z.looseObject({
  schemas: z.array(z.string()).optional(),
  Operations: z
    .array(z.looseObject({ op: z.string(), path: z.string().optional(), value: z.unknown().optional() }))
    .min(1)
    .max(100),
});

interface Row {
  id: string;
  user_id: string;
  user_name: string;
  external_id: string | null;
  active: number;
  resource_json: string;
  created_at: string;
  updated_at: string;
}

/**
 * What is kept of a user resource: the attributes Lanekeeper uses. Never `password` (Okta always sends a placeholder),
 * groups or anything else an IdP adds.
 */
function kept(u: UserBody): UserBody {
  return {
    userName: u.userName,
    active: u.active,
    ...(u.externalId ? { externalId: u.externalId } : {}),
    ...(u.displayName ? { displayName: u.displayName } : {}),
    ...(u.name ? { name: { givenName: u.name.givenName, familyName: u.name.familyName } } : {}),
    ...(u.emails
      ? { emails: u.emails.map((e) => ({ value: e.value, primary: e.primary, type: e.type })) }
      : {}),
  };
}

const primaryEmail = (u: UserBody) =>
  (u.emails?.find((e) => e.primary) ?? u.emails?.[0])?.value ??
  (u.userName.includes("@") ? u.userName : null);

function resource(env: App["Bindings"], r: Row) {
  const stored = JSON.parse(r.resource_json) as Partial<UserBody>;
  return {
    schemas: [USER_SCHEMA],
    id: r.id,
    userName: stored.userName ?? r.user_name,
    ...(r.external_id ? { externalId: r.external_id } : {}),
    active: r.active === 1,
    ...(stored.displayName ? { displayName: stored.displayName } : {}),
    ...(stored.name ? { name: stored.name } : {}),
    ...(stored.emails ? { emails: stored.emails } : {}),
    meta: {
      resourceType: "User",
      created: r.created_at,
      lastModified: r.updated_at,
      location: `${env.API_URL}/v1/scim/v2/Users/${r.id}`,
    },
  };
}

const scimJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/scim+json" } });
const scimError = (status: number, detail: string, scimType?: string) =>
  scimJson({ schemas: [ERROR], status: String(status), detail, ...(scimType ? { scimType } : {}) }, status);

/** Gives (or takes away) the person's membership; deprovisioning never removes the org's last owner. */
async function applyActive(db: Db, orgId: string, userId: string, active: boolean): Promise<void> {
  if (active) {
    await db.run(
      "INSERT OR IGNORE INTO memberships (org_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)",
      orgId,
      userId,
      new Date().toISOString(),
    );
    return;
  }
  const r = await removeMember(db, orgId, userId);
  if (r === "last_owner")
    console.warn(`scim: kept org ${orgId}'s last owner ${userId} although deprovisioned`);
}

async function save(db: Db, orgId: string, row: Row, body: UserBody): Promise<Row> {
  const next: Row = {
    ...row,
    user_name: body.userName.toLowerCase(),
    external_id: body.externalId ?? null,
    active: body.active ? 1 : 0,
    resource_json: JSON.stringify(kept(body)),
    updated_at: new Date().toISOString(),
  };
  await db.run(
    "UPDATE scim_users SET user_name = ?, external_id = ?, active = ?, resource_json = ?, updated_at = ? WHERE org_id = ? AND id = ?",
    next.user_name,
    next.external_id,
    next.active,
    next.resource_json,
    next.updated_at,
    orgId,
    row.id,
  );
  const name =
    body.displayName ?? ([body.name?.givenName, body.name?.familyName].filter(Boolean).join(" ") || null);
  await db.run("UPDATE users SET name = ?, email = ? WHERE id = ?", name, primaryEmail(body), row.user_id);
  if ((row.active === 1) !== body.active) await applyActive(db, orgId, row.user_id, body.active);
  return next;
}

/** Applies PATCH operations to a stored body (Okta's and Entra's shapes, ops in any case). */
export function applyPatch(body: UserBody, ops: z.infer<typeof PatchBody>["Operations"]): UserBody | string {
  const next: Record<string, unknown> = structuredClone(body);
  const set = (path: string, value: unknown) => {
    const p = path.trim();
    if (p.toLowerCase() === "name.givenname" || p.toLowerCase() === "name.familyname") {
      const key = p.toLowerCase() === "name.givenname" ? "givenName" : "familyName";
      next.name = { ...(next.name as object | undefined), [key]: value };
    } else if (/^emails(\[.*\])?(\.value)?$/i.test(p)) {
      const v = typeof value === "string" ? [{ value, primary: true, type: "work" }] : value;
      next.emails = v;
    } else
      next[p.charAt(0).toLowerCase() === p.charAt(0) ? p : p.charAt(0).toLowerCase() + p.slice(1)] = value;
  };
  for (const op of ops) {
    const kind = op.op.toLowerCase();
    if (kind === "remove") {
      if (op.path) delete next[op.path];
      continue;
    }
    if (kind !== "replace" && kind !== "add") return `unsupported op "${op.op}"`;
    if (op.path) set(op.path, op.value);
    else if (op.value && typeof op.value === "object")
      for (const [k, v] of Object.entries(op.value as Record<string, unknown>)) set(k, v);
    else return "a replace without a path needs an object value";
  }
  const parsed = UserBody.safeParse(next);
  return parsed.success
    ? parsed.data
    : parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
}

/** `userName eq "x"` or `externalId eq "x"` (attribute and operator in any case; the value quoted or not). */
function parseFilter(filter: string): { column: "user_name" | "external_id"; value: string } | null {
  const m = /^\s*(userName|externalId)\s+eq\s+(?:"((?:[^"\\]|\\.)*)"|(\S+))\s*$/i.exec(filter);
  if (!m) return null;
  const value = (m[2] ?? m[3] ?? "").replace(/\\(.)/g, "$1");
  return m[1]!.toLowerCase() === "username"
    ? { column: "user_name", value: value.toLowerCase() }
    : { column: "external_id", value };
}

export const scim = new Hono<Scim>();

scim.use("*", async (c, next) => {
  const token = /^Bearer (\S+)$/.exec(c.req.header("Authorization") ?? "")?.[1];
  if (!token || !TOKEN_RE.test(token))
    return scimError(401, "Send the organization's SCIM token as a bearer token.");
  const db = d1(c.env.DB);
  const row = await db.first<{ org_id: string; last_used_at: string | null }>(
    "SELECT org_id, last_used_at FROM scim_tokens WHERE token_hash = ?",
    await sha256Hex(token),
  );
  if (!row) return scimError(401, "This SCIM token isn't valid (it may have been replaced).");
  // SCIM is Enterprise: after a downgrade the identity provider is refused, and members stay as they are.
  if (!(await orgPlanAllows(c.env, db, row.org_id, "enterprise")))
    return scimError(403, "SCIM needs the Enterprise plan.");
  c.set("scimOrg", row.org_id);
  c.set("orgId", row.org_id);
  if (lastUsedStale(row.last_used_at))
    await db.run(
      "UPDATE scim_tokens SET last_used_at = ? WHERE org_id = ?",
      new Date().toISOString(),
      row.org_id,
    );
  await next();
});

scim.get("/ServiceProviderConfig", (c) =>
  scimJson({
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [
      { type: "oauthbearertoken", name: "Bearer token", description: "The organization's SCIM token" },
    ],
    meta: {
      resourceType: "ServiceProviderConfig",
      location: `${c.env.API_URL}/v1/scim/v2/ServiceProviderConfig`,
    },
  }),
);

// Groups aren't mapped to anything yet (roles stay a Lanekeeper setting); an empty list keeps IdPs that probe happy.
scim.get("/Groups", () =>
  scimJson({ schemas: [LIST], totalResults: 0, startIndex: 1, itemsPerPage: 0, Resources: [] }),
);

scim.get("/Users", async (c) => {
  const db = d1(c.env.DB);
  const orgId = c.get("scimOrg");
  const startIndex = Math.max(1, Number.parseInt(c.req.query("startIndex") ?? "1", 10) || 1);
  const count = Math.min(200, Math.max(0, Number.parseInt(c.req.query("count") ?? "100", 10) || 0));
  const raw = c.req.query("filter");
  const filter = raw ? parseFilter(raw) : null;
  if (raw && !filter)
    return scimError(
      400,
      `Only userName eq "…" and externalId eq "…" filters are supported.`,
      "invalidFilter",
    );
  const where = filter ? `AND ${filter.column} = ?` : "";
  const params = filter ? [orgId, filter.value] : [orgId];
  const total = await db.first<{ n: number }>(
    `SELECT COUNT(*) AS n FROM scim_users WHERE org_id = ? ${where}`,
    ...params,
  );
  const rows = await db.all<Row>(
    `SELECT * FROM scim_users WHERE org_id = ? ${where} ORDER BY created_at, id LIMIT ? OFFSET ?`,
    ...params,
    count,
    startIndex - 1,
  );
  return scimJson({
    schemas: [LIST],
    totalResults: Number(total?.n ?? 0),
    startIndex,
    itemsPerPage: rows.length,
    Resources: rows.map((r) => resource(c.env, r)),
  });
});

scim.post("/Users", async (c) => {
  const parsed = UserBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success)
    return scimError(
      400,
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      "invalidValue",
    );
  const body = parsed.data;
  const db = d1(c.env.DB);
  const orgId = c.get("scimOrg");
  if (
    await db.first(
      "SELECT 1 FROM scim_users WHERE org_id = ? AND user_name = ?",
      orgId,
      body.userName.toLowerCase(),
    )
  )
    return scimError(409, "User already exists in this organization.", "uniqueness");
  const now = new Date().toISOString();
  const random = crypto.getRandomValues(new Uint32Array(2));
  const userId = newId();
  const row: Row = {
    id: newId(),
    user_id: userId,
    user_name: body.userName.toLowerCase(),
    external_id: body.externalId ?? null,
    active: body.active ? 1 : 0,
    resource_json: JSON.stringify(kept(body)),
    created_at: now,
    updated_at: now,
  };
  const name =
    body.displayName ?? ([body.name?.givenName, body.name?.familyName].filter(Boolean).join(" ") || null);
  // The person may first sign in only through the org's SSO connection as it is now (see scimUserByEmail).
  const conn = await db.first<{ issuer: string }>(
    "SELECT issuer FROM sso_connections WHERE org_id = ?",
    orgId,
  );
  await db.batch([
    {
      // Like SSO users: no GitHub account, so a negative synthetic github_id, and the user name as the login.
      sql: "INSERT INTO users (id, github_id, login, name, email, avatar_url, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)",
      params: [
        userId,
        -((random[0]! & 0xfffff) * 2 ** 32 + random[1]! + 1),
        row.user_name,
        name,
        primaryEmail(body),
        now,
      ],
    },
    {
      sql: `INSERT INTO scim_users (org_id, id, user_id, user_name, external_id, active, resource_json, created_at, updated_at, sso_issuer)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        orgId,
        row.id,
        userId,
        row.user_name,
        row.external_id,
        row.active,
        row.resource_json,
        now,
        now,
        conn?.issuer ?? null,
      ],
    },
  ]);
  if (body.active) await applyActive(db, orgId, userId, true);
  await appendAudit(db, orgId, "scim.provision", "scim", { userName: row.user_name, active: body.active });
  return scimJson(resource(c.env, row), 201);
});

async function find(c: { env: App["Bindings"]; get(k: "scimOrg"): string; req: { param(k: "id"): string } }) {
  return d1(c.env.DB).first<Row>(
    "SELECT * FROM scim_users WHERE org_id = ? AND id = ?",
    c.get("scimOrg"),
    c.req.param("id"),
  );
}

scim.get("/Users/:id", async (c) => {
  const row = await find(c);
  return row ? scimJson(resource(c.env, row)) : scimError(404, "No such user.");
});

scim.put("/Users/:id", async (c) => {
  const row = await find(c);
  if (!row) return scimError(404, "No such user.");
  const parsed = UserBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success)
    return scimError(400, parsed.error.issues.map((i) => i.message).join("; "), "invalidValue");
  const db = d1(c.env.DB);
  const next = await save(db, c.get("scimOrg"), row, parsed.data);
  if ((row.active === 1) !== parsed.data.active)
    await appendAudit(
      db,
      c.get("scimOrg"),
      parsed.data.active ? "scim.activate" : "scim.deactivate",
      "scim",
      { userName: next.user_name },
    );
  return scimJson(resource(c.env, next));
});

scim.patch("/Users/:id", async (c) => {
  const row = await find(c);
  if (!row) return scimError(404, "No such user.");
  const parsed = PatchBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return scimError(400, "Send a PatchOp with Operations.", "invalidSyntax");
  const body = applyPatch(JSON.parse(row.resource_json) as UserBody, parsed.data.Operations);
  if (typeof body === "string") return scimError(400, body, "invalidValue");
  const db = d1(c.env.DB);
  const next = await save(db, c.get("scimOrg"), row, body);
  if ((row.active === 1) !== body.active)
    await appendAudit(db, c.get("scimOrg"), body.active ? "scim.activate" : "scim.deactivate", "scim", {
      userName: next.user_name,
    });
  return scimJson(resource(c.env, next));
});

scim.delete("/Users/:id", async (c) => {
  const row = await find(c);
  if (!row) return scimError(404, "No such user.");
  const db = d1(c.env.DB);
  const orgId = c.get("scimOrg");
  await applyActive(db, orgId, row.user_id, false);
  await db.run("DELETE FROM scim_users WHERE org_id = ? AND id = ?", orgId, row.id);
  await appendAudit(db, orgId, "scim.delete", "scim", { userName: row.user_name });
  return new Response(null, { status: 204 });
});

/**
 * For SSO sign-in: the provisioned person with this email in the org, if any (so their first SSO sign-in reaches
 * the same Lanekeeper user, and a deactivated person can't come back through just-in-time membership). `ssoIssuer`
 * is the only issuer allowed to link a first sign-in to them: the org's connection when they were provisioned, or
 * its first connection if it had none yet (null until then).
 */
export async function scimUserByEmail(
  db: Db,
  orgId: string,
  email: string,
): Promise<{ userId: string; active: boolean; ssoIssuer: string | null } | null> {
  const row = await db.first<{ user_id: string; active: number; sso_issuer: string | null }>(
    "SELECT user_id, active, sso_issuer FROM scim_users WHERE org_id = ? AND user_name = ?",
    orgId,
    email.toLowerCase(),
  );
  return row ? { userId: row.user_id, active: row.active === 1, ssoIssuer: row.sso_issuer } : null;
}
