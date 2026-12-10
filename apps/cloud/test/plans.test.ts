// What each plan unlocks (PLAN.md §22), route by route: Free gets neither tier, Team (and the trial) gets Team
// features, Enterprise gets everything. A refusal is 403 plan_required naming the plan. Also what a downgrade does:
// the org policy stops reaching machines (kept for an upgrade), usage uploads are dropped, retention returns to 90.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { retentionFor } from "../src/audit.ts";
import type { Database } from "../src/auth.ts";
import { type Db, d1 } from "../src/db.ts";
import { api, type Cloud, type Session, startCloud } from "./harness.ts";

let cloud: Cloud;
let db: Db;
let owner: Session;
const repos: Record<string, string> = {};
const ciTokens: Record<string, string> = {};
const syncTokens: Record<string, string> = {};
const ORGS = ["p-team", "p-free", "p-ent"] as const;

beforeAll(async () => {
  cloud = await startCloud({
    SECRETS_KEY: "test-secrets-key-0123456789abcdefghij",
    SLACK_CLIENT_ID: "cid",
    SLACK_CLIENT_SECRET: "cs",
  });
  db = d1((await cloud.env()).DB as unknown as Database);
  owner = await cloud.signIn(9301, "plans-owner");
  // The first org has the trial; later ones start on Free (one trial per person).
  for (const slug of ORGS) {
    expect((await owner.call("POST", "/v1/orgs", { slug, name: slug })).status).toBe(201);
    const mint = async (scopes: string[]) =>
      (
        (await (await owner.call("POST", "/v1/tokens", { name: slug, scopes, org: slug })).json()) as {
          token: string;
        }
      ).token;
    ciTokens[slug] = await mint(["ci"]);
    syncTokens[slug] = await mint(["sync"]);
    const linked = (await (
      await api(cloud, syncTokens[slug], "POST", `/v1/orgs/${slug}/repos`, {
        repoKey: { "p-team": "a1", "p-free": "b2", "p-ent": "c3" }[slug].repeat(16),
        displayName: `${slug}/app`,
      })
    ).json()) as { repo: { id: string } };
    repos[slug] = linked.repo.id;
  }
  await cloud.setPlan("p-team", "team");
  await cloud.setPlan("p-ent", "enterprise");
}, 120_000);
afterAll(() => cloud?.close());

type Call = { method: string; path: (slug: string) => string; body?: unknown; token?: "ci" };
const TEAM: Call[] = [
  { method: "GET", path: (o) => `/v1/orgs/${o}/slack` },
  { method: "GET", path: (o) => `/v1/orgs/${o}/slack/install` },
  { method: "GET", path: (o) => `/v1/orgs/${o}/slack/channels` },
  { method: "PATCH", path: (o) => `/v1/orgs/${o}/slack`, body: {} },
  { method: "GET", path: (o) => `/v1/repos/${repos[o]}/ci-reports` },
  {
    method: "POST",
    path: (o) => `/v1/repos/${repos[o]}/ci-report`,
    body: { prNumber: 1, headSha: "a".repeat(40), verdict: "safe", report: {} },
    token: "ci",
  },
  { method: "GET", path: (o) => `/v1/orgs/${o}/report` },
  { method: "GET", path: (o) => `/v1/repos/${repos[o]}/history?days=30` },
];
const ENTERPRISE: Call[] = [
  { method: "GET", path: (o) => `/v1/orgs/${o}/usage` },
  { method: "PUT", path: (o) => `/v1/orgs/${o}/budgets`, body: { repoId: null, monthlyUsd: 100 } },
  { method: "PUT", path: (o) => `/v1/orgs/${o}/policy`, body: { yaml: "version: 1\nrules: []\n" } },
  { method: "POST", path: (o) => `/v1/orgs/${o}/policy/test`, body: { file: "src/a.ts" } },
  { method: "GET", path: (o) => `/v1/orgs/${o}/domains` },
  { method: "POST", path: (o) => `/v1/orgs/${o}/domains`, body: { domain: "plans.example" } },
  { method: "POST", path: (o) => `/v1/orgs/${o}/domains/plans.example/verify` },
  { method: "GET", path: (o) => `/v1/orgs/${o}/scim` },
  { method: "POST", path: (o) => `/v1/orgs/${o}/scim/token` },
  { method: "GET", path: (o) => `/v1/orgs/${o}/audit` },
  { method: "GET", path: (o) => `/v1/orgs/${o}/audit/verify` },
  { method: "GET", path: (o) => `/v1/orgs/${o}/audit/export` },
  { method: "PUT", path: (o) => `/v1/orgs/${o}/audit/settings`, body: { retentionDays: 400 } },
  { method: "GET", path: (o) => `/v1/orgs/${o}/sso` },
  {
    method: "PUT",
    path: (o) => `/v1/orgs/${o}/sso`,
    body: { issuer: "https://10.0.0.1", clientId: "c", clientSecret: "s", allowedDomains: ["plans.example"] },
  },
  {
    method: "PUT",
    path: (o) => `/v1/orgs/${o}/sso/roles`,
    body: { mappings: [{ group: "eng-leads", role: "admin" }] },
  },
];

/** The plan a route refused with, or null when the plan let it through (whatever it answered then). */
async function refusedFor(call: Call, slug: string): Promise<string | null> {
  const path = call.path(slug);
  const res =
    call.token === "ci"
      ? await api(cloud, ciTokens[slug]!, call.method, path, call.body)
      : await fetch(`${cloud.url}${path}`, {
          method: call.method,
          redirect: "manual",
          headers: {
            Cookie: owner.cookie,
            "X-CSRF-Token": owner.csrf,
            ...(call.body ? { "Content-Type": "application/json" } : {}),
          },
          ...(call.body ? { body: JSON.stringify(call.body) } : {}),
        });
  if (res.status !== 403) return null;
  const body = (await res.json()) as { error?: { code?: string; plan?: string; message?: string } };
  if (body.error?.code !== "plan_required") return null;
  expect(body.error.message, path).toMatch(/(Team|Enterprise) plan/);
  return body.error.plan ?? "unnamed";
}

describe("plan gating", () => {
  it("refuses Free the Team features, and Team the Enterprise ones, naming the plan", async () => {
    // Free: the trial org's successors start without one.
    for (const call of TEAM) expect(await refusedFor(call, "p-free"), call.path("p-free")).toBe("team");
    for (const call of ENTERPRISE)
      expect(await refusedFor(call, "p-free"), call.path("p-free")).toBe("enterprise");
    for (const call of TEAM) expect(await refusedFor(call, "p-team"), call.path("p-team")).toBeNull();
    for (const call of ENTERPRISE)
      expect(await refusedFor(call, "p-team"), call.path("p-team")).toBe("enterprise");
    for (const call of [...TEAM, ...ENTERPRISE])
      expect(await refusedFor(call, "p-ent"), call.path("p-ent")).toBeNull();
  });

  it("stops sending the org policy to machines below Enterprise, and keeps it for an upgrade", async () => {
    const yaml = "version: 1\nrules:\n  - id: no-env\n    match: { paths: ['**/.env'] }\n    effect: deny\n";
    expect((await owner.call("PUT", "/v1/orgs/p-ent/policy", { yaml })).status).toBe(200);
    const read = async () =>
      (
        (await (await api(cloud, syncTokens["p-ent"]!, "GET", "/v1/orgs/p-ent/policy")).json()) as {
          yaml: string | null;
        }
      ).yaml;
    expect(await read()).toBe(yaml);
    // A downgrade: machines get no policy (an answer, not an error, so they drop the org's rules and carry on).
    await cloud.setPlan("p-ent", "team");
    const res = await api(cloud, syncTokens["p-ent"]!, "GET", "/v1/orgs/p-ent/policy");
    expect(res.status).toBe(200);
    expect(await read()).toBeNull();
    await cloud.setPlan("p-ent", "enterprise");
    expect(await read()).toBe(yaml);
  });

  it("drops usage uploads below Enterprise instead of storing them", async () => {
    const upload = {
      machineId: "m1",
      days: [
        {
          day: new Date().toISOString().slice(0, 10),
          model: "claude-sonnet-5-5",
          agent: "claude-code",
          inputTokens: 10,
          outputTokens: 1,
          cacheRead: 0,
          cacheWrite: 0,
          costUsd: 0.5,
        },
      ],
    };
    const send = (slug: string) =>
      api(cloud, syncTokens[slug]!, "POST", `/v1/repos/${repos[slug]}/usage`, upload);
    expect(await (await send("p-team")).json()).toEqual({ ok: true, rows: 0 });
    expect(await (await send("p-ent")).json()).toEqual({ ok: true, rows: 1 });
    const stored = async (slug: string) =>
      Number(
        (
          await db.first<{ n: number }>(
            "SELECT COUNT(*) AS n FROM usage_daily WHERE repo_id = ?",
            repos[slug],
          )
        )?.n,
      );
    expect(await stored("p-team")).toBe(0);
    expect(await stored("p-ent")).toBe(1);
  });

  it("won't finish a Slack install started on Team once the plan has lapsed", async () => {
    const install = await fetch(`${cloud.url}/v1/orgs/p-team/slack/install`, {
      headers: { Cookie: owner.cookie },
      redirect: "manual",
    });
    expect(install.status).toBe(302);
    const state = new URL(install.headers.get("location")!).searchParams.get("state")!;
    const stateCookie = (install.headers.get("set-cookie") ?? "").split(";")[0]!;
    await db.run(
      "UPDATE subscriptions SET status = 'canceled' WHERE org_id = (SELECT id FROM orgs WHERE slug = 'p-team')",
    );
    try {
      const callback = await fetch(
        `${cloud.url}/v1/slack/oauth/callback?code=c&state=${encodeURIComponent(state)}`,
        { headers: { Cookie: `${owner.cookie}; ${stateCookie}` }, redirect: "manual" },
      );
      expect(callback.status).toBe(403);
      expect(((await callback.json()) as { error: { code: string; plan: string } }).error).toMatchObject({
        code: "plan_required",
        plan: "team",
      });
      expect(
        await db.first(
          "SELECT 1 FROM slack_installs WHERE org_id = (SELECT id FROM orgs WHERE slug = 'p-team')",
        ),
      ).toBeNull();
    } finally {
      await cloud.setPlan("p-team", "team");
    }
  });

  it("keeps the owner's retention on Enterprise, and at most 90 days below it", () => {
    expect(retentionFor("enterprise", null)).toBe(365);
    expect(retentionFor("enterprise", 730)).toBe(730);
    expect(retentionFor("team", null)).toBe(90);
    expect(retentionFor("team", 730)).toBe(90); // a longer choice waits for Enterprise
    expect(retentionFor("free", 30)).toBe(30); // a shorter one still applies
  });
});
