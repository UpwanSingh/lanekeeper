// Team cost (PLAN.md §25): daemons upload daily usage per model and agent; the API rolls it up per repository,
// developer, model, day and agent, keeps org and repository budgets, and alerts Slack at 80% and 100% of a budget.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, type Cloud, type Session, startCloud } from "./harness.ts";
import { type MockServer, mockServer } from "./mock-server.ts";

let cloud: Cloud;
let slack: MockServer;
let owner: Session;
let member: Session;
let ownerToken: string;
let memberToken: string;
let appId: string;
let webId: string;

const month = new Date().toISOString().slice(0, 7);
const day = (d: number) => `${month}-${String(d).padStart(2, "0")}`;
const row = (d: number, model: string, costUsd: number, agent = "claude-code") => ({
  day: day(d),
  model,
  agent,
  inputTokens: 1000,
  outputTokens: 500,
  cacheRead: 0,
  cacheWrite: 0,
  costUsd,
});
const mint = async (s: Session) =>
  (
    (await (await s.call("POST", "/v1/tokens", { name: "sync", scopes: ["sync", "read"] })).json()) as {
      token: string;
    }
  ).token;
const upload = (token: string, repoId: string, machineId: string, days: unknown[]) =>
  api(cloud, token, "POST", `/v1/repos/${repoId}/usage`, { machineId, days });
const report = async (s: Session, by: string) =>
  (await s.call("GET", `/v1/orgs/acme/usage?month=${month}&by=${by}`)).json() as Promise<{
    rows: { key: string; label: string; costUsd: number; inputTokens: number }[];
    total: { costUsd: number };
    budgets: { repoId: string | null; monthlyUsd: number; spentUsd: number }[];
  }>;

beforeAll(async () => {
  slack = await mockServer((r) => {
    if (r.path === "/oauth.v2.access")
      return { body: { ok: true, access_token: "xoxb-test", team: { id: "T1", name: "Acme" } } };
    if (r.path === "/chat.postMessage") return { body: { ok: true, ts: "1.0" } };
    return { status: 404, body: { ok: false, error: "unknown_method" } };
  });
  cloud = await startCloud({
    SLACK_API_URL: slack.url,
    SLACK_CLIENT_ID: "cid",
    SLACK_CLIENT_SECRET: "csecret",
    SECRETS_KEY: "test-secrets-key-0123456789abcdefghij",
  });
  owner = await cloud.signIn(8001, "olu");
  member = await cloud.signIn(8002, "mei");
  await owner.call("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
  await cloud.setPlan("acme", "enterprise"); // its Enterprise features are what this tests
  const invite = (await (
    await owner.call("POST", "/v1/orgs/acme/invites", { githubLogin: "mei", role: "member" })
  ).json()) as { url: string };
  await member.call("POST", "/v1/invites/accept", { token: invite.url.split("/invite/")[1] });
  ownerToken = await mint(owner);
  memberToken = await mint(member);
  const link = async (key: string, name: string) =>
    (
      (await (
        await api(cloud, ownerToken, "POST", "/v1/orgs/acme/repos", { repoKey: key, displayName: name })
      ).json()) as { repo: { id: string } }
    ).repo.id;
  appId = await link("a1".repeat(16), "acme/app");
  webId = await link("b2".repeat(16), "acme/web");
  // Slack connected to #eng.
  const install = await fetch(`${cloud.url}/v1/orgs/acme/slack/install`, {
    headers: { Cookie: owner.cookie },
    redirect: "manual",
  });
  const state = new URL(install.headers.get("location")!).searchParams.get("state")!;
  await fetch(`${cloud.url}/v1/slack/oauth/callback?code=c&state=${encodeURIComponent(state)}`, {
    // The browser that finishes the install sends its session along with the state cookie.
    headers: { Cookie: `${(install.headers.get("set-cookie") ?? "").split(";")[0]!}; ${owner.cookie}` },
    redirect: "manual",
  });
  await owner.call("PATCH", "/v1/orgs/acme/slack", { channel: { id: "C1", name: "eng" } });
}, 120_000);
afterAll(async () => {
  await cloud?.close();
  await slack?.close();
});

describe("team cost", () => {
  it("stores each machine's daily usage, replacing its own rows on re-upload", async () => {
    expect((await upload(ownerToken, appId, "mac-o", [row(1, "claude-opus-5-5", 4)])).status).toBe(200);
    // The same machine, day, model and agent again: replaced, not added.
    await upload(ownerToken, appId, "mac-o", [row(1, "claude-opus-5-5", 6), row(2, "claude-sonnet-5-5", 1)]);
    await upload(memberToken, webId, "mac-m", [row(2, "gpt-5", 3, "codex")]);
    // Another user naming the owner's machine only writes the member's own rows.
    await upload(memberToken, appId, "mac-o", [row(1, "claude-opus-5-5", 100)]);
    const byRepo = await report(owner, "repo");
    expect(byRepo.rows.map((r) => [r.label, r.costUsd])).toEqual([
      ["acme/app", 107],
      ["acme/web", 3],
    ]);
    expect(byRepo.total.costUsd).toBe(110);
    const byModel = await report(owner, "model");
    expect(byModel.rows.find((r) => r.key === "claude-opus-5-5")?.costUsd).toBe(106);
    expect((await report(owner, "agent")).rows.map((r) => r.key).sort()).toEqual(["claude-code", "codex"]);
    expect((await report(owner, "day")).rows.map((r) => r.key)).toEqual([day(1), day(2)]);
    expect((await report(owner, "user")).rows.map((r) => [r.label, r.costUsd])).toEqual([
      ["mei", 103],
      ["olu", 7],
    ]);
  });

  it("validates uploads and keeps per-developer cost to owners and admins", async () => {
    expect((await upload(ownerToken, appId, "mac-o", [{ ...row(3, "m", 1), day: "yesterday" }])).status).toBe(
      400,
    );
    expect((await upload(ownerToken, appId, "mac-o", [{ ...row(3, "m", 1), costUsd: -1 }])).status).toBe(400);
    expect((await upload(ownerToken, "nope", "mac-o", [row(3, "m", 1)])).status).toBe(404);
    expect((await member.call("GET", `/v1/orgs/acme/usage?month=${month}&by=user`)).status).toBe(403);
    expect((await member.call("GET", `/v1/orgs/acme/usage?month=${month}&by=repo`)).status).toBe(200);
  });

  it("keeps budgets and alerts Slack once at 80% and once at 100% of a month's budget", async () => {
    expect(
      (await member.call("PUT", "/v1/orgs/acme/budgets", { repoId: null, monthlyUsd: 150 })).status,
    ).toBe(403);
    expect((await owner.call("PUT", "/v1/orgs/acme/budgets", { repoId: null, monthlyUsd: 150 })).status).toBe(
      200,
    );
    expect((await owner.call("PUT", "/v1/orgs/acme/budgets", { repoId: webId, monthlyUsd: 10 })).status).toBe(
      200,
    );
    const alerts = () =>
      slack.requests
        .filter((r) => r.path === "/chat.postMessage")
        .map((r) => (JSON.parse(r.body) as { text: string }).text);
    // 110 of 150 so far: under 80%.
    expect((await report(owner, "repo")).budgets).toEqual([
      { repoId: null, repoName: null, monthlyUsd: 150, spentUsd: 110 },
      { repoId: webId, repoName: "acme/web", monthlyUsd: 10, spentUsd: 3 },
    ]);
    await upload(ownerToken, appId, "mac-o", [row(1, "claude-opus-5-5", 6), row(3, "claude-opus-5-5", 14)]);
    expect(alerts()).toEqual([
      expect.stringMatching(/Acme has used \$124\.00 of its \$150\.00 .* budget \(83%\)/),
    ]);
    // Uploading again at the same level doesn't repeat the alert; crossing 100% sends one more.
    await upload(ownerToken, appId, "mac-o", [row(3, "claude-opus-5-5", 14)]);
    await upload(memberToken, webId, "mac-m", [row(2, "gpt-5", 30, "codex")]);
    expect(alerts()).toHaveLength(3);
    expect(alerts()[1]).toMatch(/acme\/web has used \$30\.00 of its \$10\.00 .* budget \(300%\)/);
    expect(alerts()[2]).toMatch(/Acme has used \$151\.00 of its \$150\.00 .* budget \(101%\)/);
    // Removing a budget.
    expect(
      (await owner.call("PUT", "/v1/orgs/acme/budgets", { repoId: webId, monthlyUsd: null })).status,
    ).toBe(200);
    expect((await report(owner, "repo")).budgets.map((b) => b.repoId)).toEqual([null]);
  });
});
