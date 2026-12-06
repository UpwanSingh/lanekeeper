// Slack through the real Worker and room: install (OAuth v2 with a signed state), pick a channel, then a new high
// clash, a breaking pull request, and the landing queue's landings and removals each post one Block Kit message
// to a mock Slack API.
import type { LandingEntry, LandingQueue, ServerMessage } from "@lanekeeper/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppEnv } from "../src/auth.ts";
import { weeklyDigests } from "../src/digest.ts";
import { isoWeek } from "../src/report.ts";
import { api, type Cloud, type Session, startCloud } from "./harness.ts";
import { type MockServer, mockServer } from "./mock-server.ts";

let cloud: Cloud;
let slack: MockServer;
let owner: Session;
let token: string;
let repoId: string;

beforeAll(async () => {
  slack = await mockServer((r) => {
    if (r.path === "/oauth.v2.access")
      return { body: { ok: true, access_token: "xoxb-test", team: { id: "T1", name: "Acme" } } };
    if (r.path === "/conversations.list")
      return { body: { ok: true, channels: [{ id: "C1", name: "eng" }] } };
    if (r.path === "/chat.postMessage") return { body: { ok: true, ts: "1.0" } };
    return { status: 404, body: { ok: false, error: "unknown_method" } };
  });
  cloud = await startCloud({
    SLACK_API_URL: slack.url,
    SLACK_CLIENT_ID: "cid",
    SLACK_CLIENT_SECRET: "csecret",
    SECRETS_KEY: "test-secrets-key-0123456789abcdefghij",
  });
  owner = await cloud.signIn(7001, "sam");
  await owner.call("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
  token = (
    (await (await owner.call("POST", "/v1/tokens", { name: "t", scopes: ["sync", "ci"] })).json()) as {
      token: string;
    }
  ).token;
  repoId = (
    (await (
      await api(cloud, token, "POST", "/v1/orgs/acme/repos", {
        repoKey: "bb".repeat(16),
        displayName: "acme/app",
      })
    ).json()) as { repo: { id: string } }
  ).repo.id;
}, 120_000);
afterAll(async () => {
  await cloud?.close();
  await slack?.close();
});

async function room() {
  const ws = new WebSocket(`${cloud.url.replace(/^http/, "ws")}/v1/repos/${repoId}/room`, {
    headers: { Authorization: `Bearer ${token}` },
  } as never);
  const inbox: ServerMessage[] = [];
  ws.addEventListener("message", (e) => inbox.push(JSON.parse(String(e.data)) as ServerMessage));
  await new Promise((r) => ws.addEventListener("open", r));
  return { ws, inbox, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
};

const lane = (id: string, machineId: string, label: string) => ({
  id,
  machineId,
  label,
  branch: label,
  baseRef: "origin/main",
  baseCommit: "b",
  headCommit: "h",
  owner: {},
  agents: [],
  lastActivityAt: new Date().toISOString(),
  status: "active",
});

describe("Slack", () => {
  it("connects with OAuth, then alerts the chosen channel about a new high clash and a breaking pull request", async () => {
    const install = await fetch(`${cloud.url}/v1/orgs/acme/slack/install`, {
      headers: { Cookie: owner.cookie },
      redirect: "manual",
    });
    expect(install.status).toBe(302);
    const authorize = new URL(install.headers.get("location")!);
    expect(authorize.searchParams.get("scope")).toBe("chat:write,channels:read");
    const forged = await fetch(`${cloud.url}/v1/slack/oauth/callback?code=c&state=x.1.y`, {
      redirect: "manual",
    });
    expect(forged.status).toBe(400);
    const callback = `${cloud.url}/v1/slack/oauth/callback?code=c&state=${encodeURIComponent(authorize.searchParams.get("state")!)}`;
    // A valid state opened in another browser (no state cookie from the install) is refused before Slack is asked.
    const elsewhere = await fetch(callback, { redirect: "manual" });
    expect(elsewhere.status).toBe(400);
    expect(slack.requests.some((r) => r.path === "/oauth.v2.access")).toBe(false);
    const stateCookie = (install.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(stateCookie).toMatch(/^lk_slack_state=/);
    // The state and its cookie aren't enough on their own: the browser must be signed in as the admin who started.
    const anonymous = await fetch(callback, { headers: { Cookie: stateCookie }, redirect: "manual" });
    expect(anonymous.status).toBe(403);
    expect(slack.requests.some((r) => r.path === "/oauth.v2.access")).toBe(false);
    const install2 = await fetch(`${cloud.url}/v1/orgs/acme/slack/install`, {
      headers: { Cookie: owner.cookie },
      redirect: "manual",
    });
    const state2 = new URL(install2.headers.get("location")!).searchParams.get("state")!;
    const stateCookie2 = (install2.headers.get("set-cookie") ?? "").split(";")[0]!;
    const done = await fetch(
      `${cloud.url}/v1/slack/oauth/callback?code=c&state=${encodeURIComponent(state2)}`,
      {
        headers: { Cookie: `${stateCookie2}; ${owner.cookie}` },
        redirect: "manual",
      },
    );
    expect(done.headers.get("location")).toBe("http://localhost:4321/acme/settings?slack=connected");
    expect(slack.requests.find((r) => r.path === "/oauth.v2.access")?.headers.authorization).toBe(
      `Basic ${btoa("cid:csecret")}`,
    );
    const channels = (await (await owner.call("GET", "/v1/orgs/acme/slack/channels")).json()) as {
      channels: { id: string }[];
    };
    expect(channels.channels).toEqual([{ id: "C1", name: "eng" }]);
    expect(
      (await owner.call("PATCH", "/v1/orgs/acme/slack", { channel: { id: "C1", name: "eng" } })).status,
    ).toBe(200);
    expect(await (await owner.call("GET", "/v1/orgs/acme/slack")).json()).toMatchObject({
      installed: true,
      team: "Acme",
      channel: { id: "C1" },
      settings: { highClashes: true, ciBreaks: true },
    });

    const a = await room();
    const b = await room();
    a.send({
      id: "a1",
      type: "hello",
      protocolVersion: 1,
      machineId: "mac-a",
      clientVersion: "0.1.0",
      lanes: [lane("A", "mac-a", "moscow")],
    });
    b.send({
      id: "b1",
      type: "hello",
      protocolVersion: 1,
      machineId: "mac-b",
      clientVersion: "0.1.0",
      lanes: [lane("B", "mac-b", "berlin")],
    });
    await until(
      () => a.inbox.some((m) => m.type === "room_state") && b.inbox.some((m) => m.type === "room_state"),
    );
    const changeSet = (laneId: string, parts: object) => ({
      laneId,
      baseCommit: "b",
      computedAt: new Date().toISOString(),
      files: [],
      symbolChanges: [],
      referencesAdded: [],
      special: [],
      ...parts,
    });
    a.send({
      id: "a2",
      type: "lane_update",
      lane: lane("A", "mac-a", "moscow"),
      changeSet: changeSet("A", {
        files: [{ path: "src/auth.ts", status: "M", hunks: [] }],
        symbolChanges: [
          {
            laneId: "A",
            symbolId: "ts:src/auth.ts#login",
            kind: "function",
            changeType: "signature_changed",
            exported: true,
            before: { signatureHash: "s0", bodyHash: "b0" },
            after: { signatureHash: "s1", bodyHash: "b1" },
            arityBefore: { min: 1, max: 1 },
            arityAfter: { min: 2, max: 2 },
          },
        ],
      }),
    });
    b.send({
      id: "b2",
      type: "lane_update",
      lane: lane("B", "mac-b", "berlin"),
      changeSet: changeSet("B", {
        files: [{ path: "src/report.ts", status: "A", hunks: [] }],
        referencesAdded: [
          {
            laneId: "B",
            fromSymbolId: null,
            file: "src/report.ts",
            line: 4,
            targetName: "login",
            resolved: "ts:src/auth.ts#login",
            confidence: 0.95,
            usage: "call",
            argCount: 1,
          },
        ],
      }),
    });
    await until(() => slack.requests.some((r) => r.path === "/chat.postMessage"));
    const post = slack.requests.find((r) => r.path === "/chat.postMessage")!;
    expect(post.headers.authorization).toBe("Bearer xoxb-test");
    const message = JSON.parse(post.body) as { channel: string; text: string; blocks: unknown[] };
    expect(message.channel).toBe("C1");
    expect(message.text).toMatch(/^Breaks in acme\/app: login's signature is changing in lane moscow/);
    expect(
      JSON.stringify(message.blocks)
        .replace(/clash=[0-9a-f]+/, "clash=<id>")
        .replace(/repos\/[0-9A-Za-z]+/, "repos/<id>"),
    ).toMatchSnapshot();
    // The same clash isn't announced twice.
    b.send({
      id: "b3",
      type: "lane_update",
      lane: { ...lane("B", "mac-b", "berlin"), label: "berlin" },
      changeSet: changeSet("B", {
        files: [{ path: "src/report.ts", status: "A", hunks: [] }],
        referencesAdded: [
          {
            laneId: "B",
            fromSymbolId: null,
            file: "src/report.ts",
            line: 5,
            targetName: "login",
            resolved: "ts:src/auth.ts#login",
            confidence: 0.95,
            usage: "call",
            argCount: 1,
          },
        ],
      }),
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(slack.requests.filter((r) => r.path === "/chat.postMessage")).toHaveLength(1);
    a.ws.close();
    b.ws.close();

    // A pull request turning to "breaks" posts once.
    const report = (verdict: string) => ({
      prNumber: 7,
      headSha: "c".repeat(40),
      verdict,
      report: { summary: "#7 + #8 fail together" },
    });
    await api(cloud, token, "POST", `/v1/repos/${repoId}/ci-report`, report("breaks"));
    await api(cloud, token, "POST", `/v1/repos/${repoId}/ci-report`, report("breaks"));
    await until(() => slack.requests.filter((r) => r.path === "/chat.postMessage").length === 2);
    await new Promise((r) => setTimeout(r, 300));
    const posts = slack.requests.filter((r) => r.path === "/chat.postMessage");
    expect(posts).toHaveLength(2);
    expect(JSON.parse(posts[1]!.body).text).toMatch(/^Pull request #7 in acme\/app breaks/);
  });

  it("announces what the landing queue lands or takes out itself, once each, and not a person's removal", async () => {
    const posts = () => slack.requests.filter((r) => r.path === "/chat.postMessage");
    const before = posts().length;
    const path = `/v1/repos/${repoId}/queue`;
    const at = "2026-12-01T10:00:00.000Z";
    const e = (pr: number, over: Partial<LandingEntry> = {}): LandingEntry => ({
      pr,
      headSha: "d".repeat(40),
      state: "queued",
      via: "label",
      tier: "contained",
      enqueuedAt: at,
      updatedAt: at,
      attempts: 0,
      ...over,
    });
    let q = (await (await api(cloud, token, "GET", path)).json()) as LandingQueue;
    const put = async (entries: LandingEntry[]) => {
      const res = await api(cloud, token, "PUT", path, { ...q, entries });
      expect(res.status).toBe(200);
      q = (await res.json()) as LandingQueue;
    };
    const landed = e(20, { state: "landed", attempts: 1 });
    const failed = e(21, {
      state: "removed",
      attempts: 1,
      removedBecause: "failed_together",
      failure: { step: "test", exitCode: 1, with: [20] },
      runUrl: "https://github.com/acme/app/actions/runs/5",
    });
    await put([e(20), e(21), e(22)]);
    await put([e(20, { state: "testing", attempts: 1 }), e(21), e(22)]);
    await put([e(20, { state: "merging", attempts: 1 }), e(21), e(22)]);
    await put([e(21), e(22), landed]);
    await put([e(21, { state: "testing", attempts: 1 }), e(22), landed]);
    await put([e(22), landed, failed]);
    // Taken out by a person: the channel isn't told.
    await put([landed, failed, e(22, { state: "removed", removedBecause: "dequeued" })]);
    // One that needs a human joins waiting for an approval: the channel gets a link to the approve step.
    await put([
      e(23, { state: "waiting_approval", tier: "needs_human" }),
      landed,
      failed,
      e(22, { state: "removed", removedBecause: "dequeued" }),
    ]);
    await until(() => posts().length === before + 3);
    await new Promise((r) => setTimeout(r, 300));
    const sent = posts()
      .slice(before)
      .map((p) => JSON.parse(p.body) as { text: string; blocks: unknown[] });
    expect(sent.map((m) => m.text).sort()).toEqual([
      "#20 landed on main in acme/app",
      "#21 left the landing queue for main in acme/app: tests failed after #20 landed (exit 1)",
      "#23 waits for an approval to land on main in acme/app: its blast radius needs a human",
    ]);
    expect(JSON.stringify(sent)).toContain("/landing?pr=23&action=approve");
    expect(JSON.stringify(sent)).toContain("/landing");
  });

  it("posts the weekly digest on Mondays, once a week, linking that week's report", async () => {
    const env = (await cloud.env()) as unknown as AppEnv;
    // The Monday after today, so the digest's week is the one these tests just filled.
    const monday = new Date();
    monday.setUTCHours(3, 17, 0, 0);
    do monday.setUTCDate(monday.getUTCDate() + 1);
    while (monday.getUTCDay() !== 1);
    const { week } = isoWeek(undefined, monday);
    const posts = () => slack.requests.filter((r) => r.path === "/chat.postMessage");
    const before = posts().length;

    expect(await weeklyDigests(env, new Date(monday.getTime() - 86_400_000))).toBe(0); // a Sunday: nothing
    expect(await weeklyDigests(env, monday)).toBe(1);
    const digest = JSON.parse(posts().at(-1)!.body) as { channel: string; text: string; blocks: unknown[] };
    expect(digest.channel).toBe("C1");
    expect(digest.text).toMatch(
      /^Lanekeeper, week of \d+ \w+: \d+ clash(es)? caught \(\d+ high\), 1 pull request landed/,
    );
    expect(JSON.stringify(digest.blocks)).toContain(`${env.APP_URL}/acme/report?week=${week}`);
    // The daily run firing again that Monday (or a retry) doesn't post it twice.
    expect(await weeklyDigests(env, monday)).toBe(0);
    expect(posts().length).toBe(before + 1);
  });
});
