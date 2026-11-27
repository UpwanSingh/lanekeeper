import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, type Cloud, type Session, startCloud } from "./harness.ts";

let cloud: Cloud;
let owner: Session;
let repoId: string;
let syncToken: string;
beforeAll(async () => {
  cloud = await startCloud();
  owner = await cloud.signIn(5001, "olga");
  await owner.call("POST", "/v1/orgs", { slug: "team", name: "Team" });
  syncToken = (
    (await (await owner.call("POST", "/v1/tokens", { name: "s", scopes: ["sync"] })).json()) as {
      token: string;
    }
  ).token;
  repoId = (
    (await (
      await api(cloud, syncToken, "POST", "/v1/orgs/team/repos", {
        repoKey: "aa".repeat(16),
        displayName: "team/app",
      })
    ).json()) as { repo: { id: string } }
  ).repo.id;
}, 120_000);
afterAll(() => cloud?.close());

describe("team API", () => {
  it("says which sign-in methods exist", async () => {
    expect(await (await fetch(`${cloud.url}/v1/auth/config`)).json()).toEqual({
      github: false,
      devLogin: true,
      // SSO needs SECRETS_KEY, which this test's server doesn't set.
      sso: false,
    });
  });

  it("takes anonymous CLI usage events in the documented shape only", async () => {
    const send = (body: unknown) =>
      fetch(`${cloud.url}/v1/telemetry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const event = {
      v: 1,
      command: "status",
      durationMs: 120,
      exitCode: 0,
      version: "0.1.0",
      os: "linux",
      arch: "x64",
    };
    expect((await send(event)).status).toBe(204);
    // Anything beyond the schema (a path, arguments) is refused.
    expect((await send({ ...event, file: "src/auth.ts" })).status).toBe(400);
    expect((await send({ ...event, command: "claim src/auth.ts" })).status).toBe(400);
  });

  it("invites a member by GitHub login, and only that account can accept", async () => {
    const created = await owner.call("POST", "/v1/orgs/team/invites", { githubLogin: "Pat", role: "member" });
    expect(created.status).toBe(201);
    const { url } = (await created.json()) as { url: string };
    const token = url.split("/invite/")[1]!;
    const wrong = await cloud.signIn(5002, "mallory");
    expect((await wrong.call("POST", "/v1/invites/accept", { token })).status).toBe(404);
    const pat = await cloud.signIn(5003, "pat");
    expect((await pat.call("POST", "/v1/invites/accept", { token })).status).toBe(200);
    const members = (await (await owner.call("GET", "/v1/orgs/team/members")).json()) as {
      members: { login: string; role: string }[];
    };
    expect(members.members.map((m) => `${m.login}:${m.role}`)).toEqual(["olga:owner", "pat:member"]);
    // Members can't invite, list Slack channels (connecting Slack is owner/admin only), or leave as last owner.
    expect((await pat.call("POST", "/v1/orgs/team/invites", { githubLogin: "zed" })).status).toBe(403);
    expect((await pat.call("GET", "/v1/orgs/team/slack/channels")).status).toBe(403);
    expect((await owner.call("DELETE", `/v1/orgs/team/members/${owner.userId}`)).status).toBe(409);
    expect((await pat.call("DELETE", `/v1/orgs/team/members/${pat.userId}`)).status).toBe(200);
  });

  it("accepts CI reports with a ci token and lists the latest per pull request", async () => {
    const ci = (
      (await (
        await owner.call("POST", "/v1/tokens", { name: "ci", scopes: ["ci"], org: "team" })
      ).json()) as { token: string }
    ).token;
    const report = (verdict: string, sha: string) => ({
      prNumber: 12,
      headSha: sha.repeat(40),
      verdict,
      report: { clashes: [] },
    });
    expect(
      (await api(cloud, syncToken, "POST", `/v1/repos/${repoId}/ci-report`, report("safe", "a"))).status,
    ).toBe(403);
    expect(
      (await api(cloud, ci, "POST", `/v1/repos/${repoId}/ci-report`, report("breaks", "a"))).status,
    ).toBe(201);
    await new Promise((r) => setTimeout(r, 5));
    expect((await api(cloud, ci, "POST", `/v1/repos/${repoId}/ci-report`, report("safe", "b"))).status).toBe(
      201,
    );
    const list = (await (await owner.call("GET", `/v1/repos/${repoId}/ci-reports`)).json()) as {
      reports: { pr_number: number; verdict: string }[];
    };
    expect(list.reports).toEqual([expect.objectContaining({ pr_number: 12, verdict: "safe" })]);
  });

  it("serves history, the live overview and billing status (a new org is on a Team trial)", async () => {
    const history = (await (await owner.call("GET", `/v1/repos/${repoId}/history?days=30`)).json()) as {
      days: number;
      perDay: unknown[];
    };
    expect(history.days).toBe(30);
    const overview = (await (await owner.call("GET", "/v1/orgs/team/overview")).json()) as {
      repos: { display_name: string; live: { lanes: number } }[];
    };
    expect(overview.repos).toEqual([
      expect.objectContaining({
        display_name: "team/app",
        live: { lanes: 0, agents: 0, openHigh: 0, openWarn: 0 },
      }),
    ]);
    const billing = (await (await owner.call("GET", "/v1/orgs/team/billing")).json()) as {
      billing: { status: string; effectivePlan: string; trialEndsAt: string };
    };
    expect(billing.billing).toMatchObject({ status: "trialing", effectivePlan: "team" });
    expect(Date.parse(billing.billing.trialEndsAt) - Date.now()).toBeGreaterThan(13 * 86_400_000);
  });

  it("lets the dashboard origin call the API with its cookie", async () => {
    const res = await fetch(`${cloud.url}/v1/me`, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:4321", "Access-Control-Request-Method": "GET" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:4321");
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
  });
});
