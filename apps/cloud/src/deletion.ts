// Deleting an org or an account (privacy policy §6–7): the database rows in one transaction, then each repository's
// room storage and the org's audit archive. The Team trial a person had is remembered by a keyed hash, so deleting
// can't renew it.
import type { AppEnv } from "./auth.ts";
import { hmacHex, secretsKey } from "./crypto.ts";
import type { Db } from "./db.ts";
import { deleteOrgData, deleteUserData, soleOwnedOrgs } from "./store.ts";

// Without a SECRETS_KEY (local development) the hash is keyed by a fixed string: WebCrypto refuses an empty key.
const trialHash = (env: AppEnv, githubId: number) =>
  hmacHex(secretsKey(env.SECRETS_KEY) ?? "lanekeeper-no-secrets-key", `trial:${githubId}`);

/** Whether this GitHub account had a Team trial in an org or account that has since been deleted. */
export async function trialClaimed(env: AppEnv, db: Db, githubId: number): Promise<boolean> {
  return !!(await db.first(
    "SELECT 1 FROM trial_claims WHERE github_hash = ?",
    await trialHash(env, githubId),
  ));
}

async function claimTrial(env: AppEnv, db: Db, userId: string): Promise<void> {
  const user = await db.first<{ github_id: number }>("SELECT github_id FROM users WHERE id = ?", userId);
  if (!user) return;
  await db.run(
    "INSERT OR IGNORE INTO trial_claims (github_hash, claimed_at) VALUES (?, ?)",
    await trialHash(env, user.github_id),
    new Date().toISOString(),
  );
}

/** A subscription that is still billing (or can resume): the org can't be deleted until it has ended. */
export async function liveSubscription(db: Db, orgId: string): Promise<boolean> {
  return !!(await db.first(
    "SELECT 1 FROM subscriptions WHERE org_id = ? AND status IN ('active', 'past_due', 'paused')",
    orgId,
  ));
}

/** Deletes an org: its rows, then its rooms and audit archive (a failure there is logged and the rest goes on). */
export async function deleteOrg(env: AppEnv, db: Db, orgId: string): Promise<void> {
  const org = await db.first<{ created_by: string | null }>(
    "SELECT created_by FROM orgs WHERE id = ?",
    orgId,
  );
  if (org?.created_by) await claimTrial(env, db, org.created_by);
  const repos = await deleteOrgData(db, orgId);
  for (const repoId of repos)
    try {
      await env.ROOM.getByName(repoId).purge();
    } catch (err) {
      console.error(
        `delete org ${orgId}: room ${repoId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  const archive = env.AUDIT_ARCHIVE;
  if (archive?.list && archive.delete)
    try {
      let cursor: string | undefined;
      do {
        const page = await archive.list({ prefix: `audit/${orgId}/`, ...(cursor ? { cursor } : {}) });
        if (page.objects.length) await archive.delete(page.objects.map((o) => o.key));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    } catch (err) {
      console.error(
        `delete org ${orgId}: audit archive: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  console.log(JSON.stringify({ type: "org.deleted", org: orgId, repos: repos.length }));
}

/**
 * Deletes an account. Refused while the person is the only owner of an org with other members (they hand it over
 * or delete it first); orgs they are alone in go with the account, unless one still has a live subscription.
 */
export async function deleteAccount(
  env: AppEnv,
  db: Db,
  userId: string,
): Promise<{ ok: true } | { ok: false; reason: "sole_owner" | "subscription_active"; orgs: string[] }> {
  const sole = await soleOwnedOrgs(db, userId);
  const shared = sole.filter((o) => o.others > 0);
  if (shared.length) return { ok: false, reason: "sole_owner", orgs: shared.map((o) => o.slug) };
  const paying: string[] = [];
  for (const o of sole) if (await liveSubscription(db, o.id)) paying.push(o.slug);
  if (paying.length) return { ok: false, reason: "subscription_active", orgs: paying };
  if (await db.first("SELECT 1 FROM orgs WHERE created_by = ?", userId)) await claimTrial(env, db, userId);
  for (const o of sole) await deleteOrg(env, db, o.id);
  await deleteUserData(db, userId);
  console.log(JSON.stringify({ type: "account.deleted", user: userId, orgs: sole.length }));
  return { ok: true };
}
