// Roles from the identity provider's groups (ADR 0039): an Enterprise org maps groups to admin or member, and each
// SSO sign-in through its own connection applies the mapping. Owners are never changed, an IdP can't grant owner,
// and groups the sign-in doesn't carry (a missing claim, Entra's overage marker) change nothing.
import { z } from "zod";
import type { Db } from "./db.ts";

export type MappedRole = "admin" | "member";

const MAX_GROUPS = 1000;
const MAX_GROUP_LENGTH = 256;

export const RoleConfigSchema = z
  .object({
    /** The ID token claim that lists the groups (OpenID Connect; WorkOS profiles carry `groups`). */
    claim: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[\w.:/-]+$/)
      .default("groups"),
    /** Whether the groups decide the role both ways: no admin group then means member. */
    authoritative: z.boolean().default(false),
    mappings: z
      .array(
        z.object({
          group: z.string().trim().min(1).max(MAX_GROUP_LENGTH),
          role: z.enum(["admin", "member"]),
        }),
      )
      .min(1)
      .max(100),
  })
  .refine((c) => new Set(c.mappings.map((m) => m.group)).size === c.mappings.length, {
    message: "each group can be mapped once",
    path: ["mappings"],
  });
export type RoleConfig = z.infer<typeof RoleConfigSchema>;

/**
 * The groups a verified sign-in carries in `claim`, or undefined when it doesn't say: the claim is missing or isn't
 * a list of strings, or Microsoft Entra sent its overage marker (`_claim_names.groups`) in place of the list.
 */
export function groupsFrom(payload: unknown, claim: string): string[] | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const p = payload as Record<string, unknown>;
  const names = p._claim_names;
  if (names && typeof names === "object" && claim in names) return undefined;
  const raw = typeof p[claim] === "string" ? [p[claim]] : p[claim];
  if (!Array.isArray(raw) || !raw.every((g) => typeof g === "string")) return undefined;
  return (raw as string[]).filter((g) => g.length > 0 && g.length <= MAX_GROUP_LENGTH).slice(0, MAX_GROUPS);
}

/**
 * The role `groups` decide for someone whose role is `current`, with the group that decided it, or null for no
 * change. The most privileged match wins; without one the role stays, unless the groups are authoritative (then
 * member). Not authoritative, a mapping only promotes. Owners and unknown groups change nothing.
 */
export function roleFromGroups(
  config: RoleConfig,
  groups: readonly string[] | undefined,
  current: "owner" | MappedRole,
): { role: MappedRole; group?: string } | null {
  if (current === "owner" || groups === undefined) return null;
  const held = new Set(groups);
  const match =
    config.mappings.find((m) => m.role === "admin" && held.has(m.group)) ??
    config.mappings.find((m) => m.role === "member" && held.has(m.group));
  const next: { role: MappedRole; group?: string } | null = match
    ? { role: match.role, group: match.group }
    : config.authoritative
      ? { role: "member" }
      : null;
  if (!next || next.role === current) return null;
  if (!config.authoritative && next.role === "member") return null;
  return next;
}

export async function roleConfig(db: Db, orgId: string): Promise<RoleConfig | null> {
  const row = await db.first<{ config_json: string }>(
    "SELECT config_json FROM sso_role_config WHERE org_id = ?",
    orgId,
  );
  if (!row) return null;
  const parsed = RoleConfigSchema.safeParse(JSON.parse(row.config_json));
  if (!parsed.success) {
    console.warn(`sso: org ${orgId} has an unreadable group role mapping; it isn't applied`);
    return null;
  }
  return parsed.data;
}

export async function saveRoleConfig(db: Db, orgId: string, config: RoleConfig, by: string): Promise<void> {
  await db.run(
    `INSERT INTO sso_role_config (org_id, config_json, updated_by, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (org_id) DO UPDATE SET config_json = excluded.config_json, updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
    orgId,
    JSON.stringify(config),
    by,
    new Date().toISOString(),
  );
}

export async function removeRoleConfig(db: Db, orgId: string): Promise<boolean> {
  return (await db.run("DELETE FROM sso_role_config WHERE org_id = ?", orgId)).changes > 0;
}
