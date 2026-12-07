// Lifetimes and bounds from the pre-launch security audit (ADR 0024), through the real Worker and its D1: sessions
// end 90 days after sign-in and aren't a write per request, token use is recorded at most hourly, a person owns at
// most five orgs and gets one trial, the daily job works in bounded batches and prunes history by plan, audit
// verification and export are paged, CI reports are capped per repository, and a weak SECRETS_KEY turns SSO off.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendAuditMany, auditDaily, DAILY_BUDGET } from "../src/audit.ts";
import type { Database } from "../src/auth.ts";
import { type Db, d1 } from "../src/db.ts";
import { api, type Cloud, startCloud } from "./harness.ts";

let cloud: Cloud;
let db: Db;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

beforeAll(async () => {
  cloud = await startCloud();
  db = d1((await cloud.env()).DB as unknown as Database);
}, 120_000);
afterAll(() => cloud?.close());

const orgIdOf = async (slug: string) =>
  (await db.first<{ id: string }>("SELECT id FROM orgs WHERE slug = ?", slug))!.id;

describe("sessions and tokens (AUTHZ-5, CONFIG-4)", () => {
  it("gives the session cookie the session's longest life, so an active user isn't signed out at day 30", async () => {
    const res = await fetch(`${cloud.url}/v1/auth/dev-login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ githubId: 7301, login: "cookie-check" }),
    });
    expect(res.headers.get("set-cookie")).toMatch(/Max-Age=7776000/);
  });

  it("moves a session's expiry at most once a day, and ends it 90 days after sign-in however often it's used", async () => {
    const s = await cloud.signIn(7101, "sess");
    const row = () =>
      db.first<{ expires_at: string; id_hash: string }>(
        "SELECT expires_at, id_hash FROM web_sessions WHERE user_id = ?",
        s.userId,
      );
    const meStatus = async () => (await s.call("GET", "/v1/me")).status;
    const first = (await row())!;
    expect(await meStatus()).toBe(200);
    expect(await meStatus()).toBe(200);
    // Used twice: no write, the expiry is where sign-in put it.
    expect((await row())!.expires_at).toBe(first.expires_at);
    // Two days later (expiry two days closer): the next use moves it forward again.
    await db.run(
      "UPDATE web_sessions SET expires_at = ? WHERE id_hash = ?",
      iso(Date.now() + 28 * DAY),
      first.id_hash,
    );
    expect(await meStatus()).toBe(200);
    expect(Date.parse((await row())!.expires_at)).toBeGreaterThan(Date.now() + 29.9 * DAY);
    // Close to the absolute end, the expiry never passes 90 days from sign-in...
    const signedIn = Date.now() - 80 * DAY;
    await db.run(
      "UPDATE web_sessions SET created_at = ?, expires_at = ? WHERE id_hash = ?",
      iso(signedIn),
      iso(Date.now() + 2 * DAY),
      first.id_hash,
    );
    expect(await meStatus()).toBe(200);
    expect(Date.parse((await row())!.expires_at)).toBeLessThanOrEqual(signedIn + 90 * DAY);
    // ...and past it the session is over, even with an expiry still in the future.
    await db.run(
      "UPDATE web_sessions SET created_at = ?, expires_at = ? WHERE id_hash = ?",
      iso(Date.now() - 91 * DAY),
      iso(Date.now() + 10 * DAY),
      first.id_hash,
    );
    expect(await meStatus()).toBe(401);
  });

  it("records a token's last use at most once an hour", async () => {
    const s = await cloud.signIn(7102, "tok");
    const { id, token } = (await (
      await s.call("POST", "/v1/tokens", { name: "t", scopes: ["read"] })
    ).json()) as {
      id: string;
      token: string;
    };
    const lastUsed = async () =>
      (await db.first<{ last_used_at: string | null }>(
        "SELECT last_used_at FROM api_tokens WHERE id = ?",
        id,
      ))!.last_used_at;
    expect(await lastUsed()).toBeNull();
    expect((await api(cloud, token, "GET", "/v1/me")).status).toBe(200);
    const first = await lastUsed();
    expect(first).not.toBeNull();
    await new Promise((r) => setTimeout(r, 5));
    expect((await api(cloud, token, "GET", "/v1/me")).status).toBe(200);
    expect(await lastUsed()).toBe(first);
    const hourAgo = iso(Date.now() - 61 * 60_000);
    await db.run("UPDATE api_tokens SET last_used_at = ? WHERE id = ?", hourAgo, id);
    expect((await api(cloud, token, "GET", "/v1/me")).status).toBe(200);
    expect(Date.parse((await lastUsed())!)).toBeGreaterThan(Date.parse(hourAgo));
  });
});

describe("orgs per person (AV-7)", () => {
  it("gives a person one Team trial and at most five owned orgs", async () => {
    const s = await cloud.signIn(7201, "many");
    const create = (slug: string) => s.call("POST", "/v1/orgs", { slug, name: slug });
    const plan = async (slug: string) =>
      (
        (await (await s.call("GET", `/v1/orgs/${slug}/billing`)).json()) as {
          billing: { effectivePlan: string };
        }
      ).billing.effectivePlan;
    expect((await create("many-1")).status).toBe(201);
    expect(await plan("many-1")).toBe("team");
    expect((await create("many-2")).status).toBe(201);
    // The second org is on Free: a new org doesn't renew the trial.
    expect(await plan("many-2")).toBe("free");
    for (const n of [3, 4, 5]) expect((await create(`many-${n}`)).status).toBe(201);
    const sixth = await create("many-6");
    expect(sixth.status).toBe(403);
    expect(await sixth.json()).toMatchObject({ error: { code: "org_limit" } });
  });
});

describe("history, reports and the daily job (AV-8)", () => {
  it("keeps only the latest CI report per pull request", async () => {
    const s = await cloud.signIn(7301, "ci");
    await s.call("POST", "/v1/orgs", { slug: "ci-org", name: "CI" });
    const t = (
      (await (await s.call("POST", "/v1/tokens", { name: "t", scopes: ["sync", "ci"] })).json()) as {
        token: string;
      }
    ).token;
    const repo = (
      (await (
        await api(cloud, t, "POST", "/v1/orgs/ci-org/repos", {
          repoKey: "cd".repeat(16),
          displayName: "ci/app",
        })
      ).json()) as { repo: { id: string } }
    ).repo.id;
    const report = (pr: number, sha: string) =>
      api(cloud, t, "POST", `/v1/repos/${repo}/ci-report`, {
        prNumber: pr,
        headSha: sha.repeat(40),
        verdict: "safe",
        report: {},
      });
    for (const sha of ["a", "b", "c"]) expect((await report(1, sha)).status).toBe(201);
    expect((await report(2, "d")).status).toBe(201);
    const rows = await db.all<{ pr_number: number; head_sha: string }>(
      "SELECT pr_number, head_sha FROM ci_reports WHERE repo_id = ? ORDER BY pr_number",
      repo,
    );
    expect(rows).toEqual([
      { pr_number: 1, head_sha: "c".repeat(40) },
      { pr_number: 2, head_sha: "d".repeat(40) },
    ]);
  });

  it("prunes clash history, CI reports and usage past the plan's 90 days", async () => {
    const orgId = await orgIdOf("ci-org");
    const repo = (await db.first<{ id: string }>("SELECT id FROM repos WHERE org_id = ?", orgId))!.id;
    const old = iso(Date.now() - 100 * DAY);
    const recent = iso(Date.now() - 10 * DAY);
    for (const [id, at] of [
      ["c-old", old],
      ["c-new", recent],
    ] as const)
      await db.run(
        `INSERT INTO clash_history (id, repo_id, rule, severity, lanes_json, symbols_json, summary, opened_at, state)
         VALUES (?, ?, 'R1', 'warn', '[]', '[]', 's', ?, 'resolved')`,
        id,
        repo,
        at,
      );
    await db.run(
      "INSERT INTO ci_reports (id, repo_id, pr_number, head_sha, verdict, json, created_at) VALUES ('r-old', ?, 99, ?, 'safe', '{}', ?)",
      repo,
      "e".repeat(40),
      old,
    );
    const s = await db.first<{ user_id: string }>("SELECT user_id FROM memberships WHERE org_id = ?", orgId);
    for (const day of [old.slice(0, 10), recent.slice(0, 10)])
      await db.run(
        `INSERT INTO usage_daily (repo_id, org_id, user_id, machine_id, day, model, agent, input_tokens, output_tokens,
           cache_read, cache_write, cost_usd, updated_at) VALUES (?, ?, ?, 'm1', ?, 'x', 'claude-code', 1, 1, 0, 0, 0.1, ?)`,
        repo,
        orgId,
        s!.user_id,
        day,
        recent,
      );
    while ((await auditDaily(db, undefined)).remaining);
    expect(
      (await db.all<{ id: string }>("SELECT id FROM clash_history WHERE repo_id = ?", repo)).map((r) => r.id),
    ).toEqual(["c-new"]);
    expect(await db.first("SELECT 1 FROM ci_reports WHERE id = 'r-old'")).toBeNull();
    expect(
      (await db.all<{ day: string }>("SELECT day FROM usage_daily WHERE org_id = ?", orgId)).map(
        (r) => r.day,
      ),
    ).toEqual([recent.slice(0, 10)]);
  });

  it("works through the orgs in batches that stay under the subrequest budget, then is done for the day", async () => {
    // A counting wrapper: every query and archive write is one subrequest on Workers.
    let calls = 0;
    const counted: Db = {
      first: (...a) => (calls++, db.first(...a)),
      all: (...a) => (calls++, db.all(...a)),
      run: (...a) => (calls++, db.run(...a)),
      batch: (...a) => (calls++, db.batch(...a)),
    };
    const archived: string[] = [];
    const archive = { put: async (key: string) => (calls++, archived.push(key)) };
    // Every org has an event from three days ago to archive.
    const orgs = await db.all<{ id: string }>("SELECT id FROM orgs");
    expect(orgs.length).toBeGreaterThan(5);
    for (const o of orgs) await appendAuditMany(db, o.id, [{ type: "budget.update", actor: "system" }]);
    const tomorrow = new Date(Date.now() + 3 * DAY);
    let runs = 0;
    for (let more = true; more; runs++) {
      calls = 0;
      more = (await auditDaily(counted, archive, tomorrow)).remaining;
      expect(calls).toBeLessThanOrEqual(DAILY_BUDGET);
      expect(runs).toBeLessThan(50);
    }
    expect(runs).toBeGreaterThan(1);
    expect(new Set(archived.map((k) => k.split("/")[1])).size).toBe(orgs.length);
    const pending = await db.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM orgs o LEFT JOIN audit_state s ON s.org_id = o.id WHERE s.daily_done_on IS NULL OR s.daily_done_on < ?",
      tomorrow.toISOString().slice(0, 10),
    );
    expect(Number(pending?.n)).toBe(0);
    // Done for that day: another run finds nothing to do.
    calls = 0;
    expect(await auditDaily(counted, archive, tomorrow)).toEqual({ done: 0, remaining: false });
    expect(calls).toBe(1);
  });

  it("verifies the audit chain a page at a time", async () => {
    const s = await cloud.signIn(7401, "verifier");
    await s.call("POST", "/v1/orgs", { slug: "chain", name: "Chain" });
    await cloud.setPlan("chain", "enterprise"); // the audit log is Enterprise
    const orgId = await orgIdOf("chain");
    await appendAuditMany(
      db,
      orgId,
      Array.from({ length: 1001 }, (_, i) => ({
        type: "budget.update" as const,
        actor: "system",
        data: { i },
      })),
    );
    const verify = async (q = "") => (await s.call("GET", `/v1/orgs/chain/audit/verify${q}`)).json();
    const first = (await verify()) as { ok: boolean; count: number; next: { after: number; hash: string } };
    expect(first).toMatchObject({ ok: true, count: 1000, lastSeq: 1000, next: { after: 1000 } });
    const q = `?after=${first.next.after}&hash=${first.next.hash}`;
    expect(await verify(q)).toEqual({ ok: true, count: 1, anchorSeq: 0, lastSeq: 1001 });
    // A tampered event on the second page is still caught.
    await db.run("UPDATE audit_events SET data_json = '{}' WHERE org_id = ? AND seq = 1001", orgId);
    expect(await verify(q)).toMatchObject({ ok: false, brokenAt: 1001 });
    expect((await s.call("GET", "/v1/orgs/chain/audit/verify?after=3")).status).toBe(400);
  });

  it("exports at most 20,000 events per file, and the rest after it", async () => {
    const s = await cloud.signIn(7402, "exporter");
    await s.call("POST", "/v1/orgs", { slug: "big", name: "Big" });
    await cloud.setPlan("big", "enterprise"); // the audit export is Enterprise
    const orgId = await orgIdOf("big");
    // Rows only (export doesn't verify): 20,001 events in one statement.
    await db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20001)
       INSERT INTO audit_events (org_id, seq, at, type, actor, data_json, prev_hash, hash)
       SELECT ?, i, '2026-11-01T00:00:00.000Z', 'budget.update', 'system', '{}', 'p', 'h' FROM n`,
      orgId,
    );
    const first = await s.call("GET", "/v1/orgs/big/audit/export?format=jsonl");
    expect(first.headers.get("x-next-after")).toBe("20000");
    expect((await first.text()).trim().split("\n")).toHaveLength(20_000);
    const rest = await s.call("GET", "/v1/orgs/big/audit/export?format=jsonl&after=20000");
    expect(rest.headers.get("x-next-after")).toBeNull();
    expect(
      (await rest.text())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l).sequence),
    ).toEqual([20001]);
  });
});

describe("a weak SECRETS_KEY (CONFIG-5)", () => {
  let weak: Cloud;
  beforeAll(async () => {
    weak = await startCloud({ SECRETS_KEY: "changeme", SLACK_CLIENT_ID: "cid", SLACK_CLIENT_SECRET: "cs" });
  }, 120_000);
  afterAll(() => weak?.close());

  it("leaves SSO and Slack off, as if no key were set", async () => {
    expect(await (await fetch(`${weak.url}/v1/auth/config`)).json()).toMatchObject({ sso: false });
    const o = await weak.signIn(7501, "weak");
    await o.call("POST", "/v1/orgs", { slug: "weak", name: "Weak" });
    await weak.setPlan("weak", "enterprise"); // SSO is Enterprise: the plan mustn't be what turns it off
    expect(await (await o.call("GET", "/v1/orgs/weak/sso")).json()).toMatchObject({ available: false });
    expect(await (await o.call("GET", "/v1/orgs/weak/slack")).json()).toMatchObject({ available: false });
    const put = await o.call("PUT", "/v1/orgs/weak/sso", {
      issuer: "https://idp.example",
      clientId: "c",
      clientSecret: "s",
      allowedDomains: ["weak.example"],
    });
    expect(put.status).toBe(500);
  });
});
