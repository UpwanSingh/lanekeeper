// Deleting an org or an account, and a person's export (privacy policy §6–7), through the real Worker and its D1:
// confirmation, who may, refusals while a subscription bills or others depend on the account, what goes, and that
// deleting doesn't renew the Team trial.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/auth.ts";
import { type Db, d1 } from "../src/db.ts";
import { api, type Cloud, startCloud } from "./harness.ts";

let cloud: Cloud;
let db: Db;

beforeAll(async () => {
  cloud = await startCloud({ SECRETS_KEY: "test-secrets-key-0123456789abcdefghij" });
  db = d1((await cloud.env()).DB as unknown as Database);
}, 120_000);
afterAll(() => cloud?.close());

const orgId = async (slug: string) =>
  (await db.first<{ id: string }>("SELECT id FROM orgs WHERE slug = ?", slug))?.id;
const count = async (sql: string, ...params: unknown[]) =>
  Number((await db.first<{ n: number }>(sql, ...params))?.n ?? 0);
const billing = async (s: { call: (m: string, p: string) => Promise<Response> }, slug: string) =>
  ((await (await s.call("GET", `/v1/orgs/${slug}/billing`)).json()) as { billing: { effectivePlan: string } })
    .billing;

describe("deleting an organization", () => {
  it("needs an owner and the org's name, waits for a live subscription to end, then removes everything", async () => {
    const owner = await cloud.signIn(9101, "del-owner");
    expect((await owner.call("POST", "/v1/orgs", { slug: "gone", name: "Gone" })).status).toBe(201);
    expect((await billing(owner, "gone")).effectivePlan).toBe("team"); // the first org's trial
    const id = (await orgId("gone"))!;
    const token = (
      (await (
        await owner.call("POST", "/v1/tokens", { name: "t", scopes: ["sync", "ci"], org: "gone" })
      ).json()) as {
        token: string;
      }
    ).token;
    const repo = (await (
      await api(cloud, token, "POST", "/v1/orgs/gone/repos", {
        repoKey: "dd".repeat(16),
        displayName: "gone/app",
      })
    ).json()) as { repo: { id: string } };

    const member = await cloud.signIn(9102, "del-member");
    await db.run(
      "INSERT INTO memberships (org_id, user_id, role, created_at) VALUES (?, ?, 'admin', ?)",
      id,
      member.userId,
      new Date().toISOString(),
    );
    expect((await member.call("DELETE", "/v1/orgs/gone", { confirm: "gone" })).status).toBe(403);
    expect((await owner.call("DELETE", "/v1/orgs/gone", { confirm: "Gone" })).status).toBe(400);

    await db.run(
      "INSERT INTO subscriptions (org_id, provider, provider_sub_id, status, plan, seats, updated_at, last_event_at) VALUES (?, 'paddle', 'sub_del', 'active', 'team', 2, ?, ?)",
      id,
      new Date().toISOString(),
      new Date().toISOString(),
    );
    const billed = await owner.call("DELETE", "/v1/orgs/gone", { confirm: "gone" });
    expect(billed.status).toBe(409);
    expect(await billed.text()).toMatch(/Cancel the subscription in Manage billing/);
    await db.run("UPDATE subscriptions SET status = 'canceled' WHERE org_id = ?", id);

    expect((await owner.call("DELETE", "/v1/orgs/gone", { confirm: "gone" })).status).toBe(200);
    expect((await owner.call("GET", "/v1/orgs/gone")).status).toBe(404);
    expect(await count("SELECT COUNT(*) AS n FROM repos WHERE id = ?", repo.repo.id)).toBe(0);
    for (const table of ["memberships", "subscriptions", "audit_events", "api_tokens"])
      expect(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE org_id = ?`, id), table).toBe(0);
    // Its token is gone with it.
    expect((await api(cloud, token, "GET", "/v1/orgs")).status).toBe(401);

    // The next org doesn't get a second trial.
    expect((await owner.call("POST", "/v1/orgs", { slug: "again", name: "Again" })).status).toBe(201);
    expect((await billing(owner, "again")).effectivePlan).toBe("free");
  });
});

describe("deleting an account", () => {
  it("exports the person's data, refuses while they solely own a shared org, then deletes them and their solo orgs", async () => {
    const person = await cloud.signIn(9201, "leaver");
    await person.call("POST", "/v1/orgs", { slug: "leaver-team", name: "Team" });
    const other = await cloud.signIn(9202, "stayer");
    await db.run(
      "INSERT INTO memberships (org_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)",
      (await orgId("leaver-team"))!,
      other.userId,
      new Date().toISOString(),
    );
    await person.call("POST", "/v1/tokens", { name: "laptop", scopes: ["sync"] });

    const exported = await person.call("GET", "/v1/me/export");
    expect(exported.headers.get("content-disposition")).toMatch(/attachment/);
    const data = (await exported.json()) as {
      user: { login: string };
      memberships: { org: string; role: string }[];
      tokens: Record<string, unknown>[];
    };
    expect(data.user.login).toBe("leaver");
    expect(data.memberships).toEqual([expect.objectContaining({ org: "leaver-team", role: "owner" })]);
    expect(data.tokens.map((t) => t.name)).toEqual(["laptop"]);
    // No secrets: token hashes and session ids stay out.
    expect(JSON.stringify(data)).not.toMatch(/hash|csrf/);

    expect((await person.call("DELETE", "/v1/me", { confirm: "someone" })).status).toBe(400);
    const shared = await person.call("DELETE", "/v1/me", { confirm: "leaver" });
    expect(shared.status).toBe(409);
    expect(await shared.text()).toMatch(/only owner of leaver-team/);

    await db.run("DELETE FROM memberships WHERE user_id = ?", other.userId);
    const done = await person.call("DELETE", "/v1/me", { confirm: "leaver" });
    expect(done.status).toBe(200);
    expect(done.headers.get("set-cookie")).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);
    expect((await person.call("GET", "/v1/me")).status).toBe(401);
    expect(await orgId("leaver-team")).toBeUndefined();
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE id = ?", person.userId)).toBe(0);

    // Signing up again with the same GitHub account: no second trial.
    const back = await cloud.signIn(9201, "leaver");
    await back.call("POST", "/v1/orgs", { slug: "leaver-two", name: "Two" });
    expect((await billing(back, "leaver-two")).effectivePlan).toBe("free");
  });
});
