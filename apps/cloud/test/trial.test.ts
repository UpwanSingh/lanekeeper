// The Team trial's last days: the API's summary of what Lanekeeper did since the trial began, and the Slack reminder
// the daily run posts 3 days and 1 day before it ends (once each), or how to start when nothing has synced.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppEnv } from "../src/auth.ts";
import { d1 } from "../src/db.ts";
import { trialReminders, trialSummary } from "../src/trial.ts";
import { type Cloud, type Session, startCloud } from "./harness.ts";
import { type MockServer, mockServer } from "./mock-server.ts";

const DAY = 86_400_000;
let cloud: Cloud;
let slack: MockServer;
let busy: Session;
let quiet: Session;

/** Connects Slack for `slug` through OAuth, as an owner would, and picks channel C1. */
async function connectSlack(owner: Session, slug: string) {
  const install = await fetch(`${cloud.url}/v1/orgs/${slug}/slack/install`, {
    headers: { Cookie: owner.cookie },
    redirect: "manual",
  });
  const state = new URL(install.headers.get("location")!).searchParams.get("state")!;
  const stateCookie = (install.headers.get("set-cookie") ?? "").split(";")[0]!;
  await fetch(`${cloud.url}/v1/slack/oauth/callback?code=c&state=${encodeURIComponent(state)}`, {
    headers: { Cookie: `${stateCookie}; ${owner.cookie}` },
    redirect: "manual",
  });
  expect(
    (await owner.call("PATCH", `/v1/orgs/${slug}/slack`, { channel: { id: "C1", name: "eng" } })).status,
  ).toBe(200);
}

const trialOf = async (owner: Session, slug: string) =>
  (
    (await (await owner.call("GET", `/v1/orgs/${slug}/trial`)).json()) as {
      trial: {
        endsAt: string;
        daysLeft: number;
        since: string;
        report: { clashes: { caught: number; high: number }; landing: { landed: number } };
      } | null;
    }
  ).trial;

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
  busy = await cloud.signIn(9101, "tara");
  quiet = await cloud.signIn(9102, "quinn");
  await busy.call("POST", "/v1/orgs", { slug: "busy", name: "Busy" });
  await quiet.call("POST", "/v1/orgs", { slug: "quiet", name: "Quiet" });
  const repoId = (
    (await (
      await busy.call("POST", "/v1/orgs/busy/repos", { repoKey: "cd".repeat(16), displayName: "busy/app" })
    ).json()) as { repo: { id: string } }
  ).repo.id;
  const db = (await cloud.env()).DB;
  const now = new Date().toISOString();
  for (const [id, severity] of [
    ["t1", "high"],
    ["t2", "high"],
    ["t3", "warn"],
  ])
    await db
      .prepare(
        `INSERT INTO clash_history (id, repo_id, rule, severity, lanes_json, symbols_json, summary, opened_at, resolved_at, state)
         VALUES (?, ?, 'R2', ?, '[]', '[]', 's', ?, NULL, 'open')`,
      )
      .bind(id, repoId, severity, now)
      .run();
  await db
    .prepare(
      `INSERT INTO landing_events (id, repo_id, base_ref, pr_number, head_sha, state, removed_because, attempts, at)
       VALUES ('l1', ?, 'main', 4, ?, 'landed', NULL, 1, ?)`,
    )
    .bind(repoId, "a".repeat(40), now)
    .run();
  await connectSlack(busy, "busy");
  await connectSlack(quiet, "quiet");
}, 120_000);
afterAll(async () => {
  await cloud?.close();
  await slack?.close();
});

describe("the trial summary", () => {
  it("gives the days left and what Lanekeeper did since the trial began", async () => {
    const t = await trialOf(busy, "busy");
    expect(t).toMatchObject({
      daysLeft: 14,
      since: new Date().toISOString().slice(0, 10),
      report: { clashes: { caught: 3, high: 2 }, landing: { landed: 1 } },
    });
    expect(Date.parse(t!.endsAt) - Date.now()).toBeGreaterThan(13 * DAY);
  });

  it("is for members only", async () => {
    expect((await quiet.call("GET", "/v1/orgs/busy/trial")).status).toBe(404);
  });

  it("is null once the org pays, and on a self-hosted server", async () => {
    const env = (await cloud.env()) as unknown as AppEnv;
    const db = d1(env.DB);
    const quietId = (await db.first<{ id: string }>("SELECT id FROM orgs WHERE slug = 'quiet'"))!.id;
    expect(await trialSummary({ SELF_HOSTED: "1" }, db, quietId)).toBeNull();
    const extra = await cloud.signIn(9103, "uma");
    await extra.call("POST", "/v1/orgs", { slug: "paying", name: "Paying" });
    await cloud.setPlan("paying", "team");
    expect(await trialOf(extra, "paying")).toBeNull();
  });
});

describe("trial reminders", () => {
  it("posts at 3 days left and on the last day, once each, with the team's numbers and a subscribe button", async () => {
    const env = (await cloud.env()) as unknown as AppEnv;
    const endsAt = Date.parse((await trialOf(busy, "busy"))!.endsAt);
    const posts = () =>
      slack.requests
        .filter((r) => r.path === "/chat.postMessage")
        .map((r) => JSON.parse(r.body) as { channel: string; text: string; blocks: unknown[] });
    const busyPosts = () => posts().filter((p) => p.text.includes("caught"));

    expect(await trialReminders(env, new Date(endsAt - 5 * DAY))).toBe(0); // too early
    expect(await trialReminders(env, new Date(endsAt - 2.5 * DAY))).toBe(2); // both orgs
    expect(await trialReminders(env, new Date(endsAt - 1.5 * DAY))).toBe(0); // the 3-day post went out already
    const first = busyPosts().at(-1)!;
    expect(first.channel).toBe("C1");
    expect(first.text).toMatch(
      /^Your Lanekeeper Team trial ends in 3 days \(\d+ \w+\)\. So far: 3 clashes caught \(2 high\), 1 pull request landed, about 1\.2 hours saved\.$/,
    );
    const blocks = JSON.stringify(first.blocks);
    expect(blocks).toContain(`${env.APP_URL}/busy/settings#billing`);
    expect(blocks).toContain("Local tools keep working.");

    const quietPost = posts().find((p) => p.text.includes("no repository has synced yet"))!;
    expect(quietPost.text).toMatch(/^Your Lanekeeper Team trial ends in 3 days/);
    expect(JSON.stringify(quietPost.blocks)).toContain(`${env.APP_URL}/quiet/repos`);
    expect(JSON.stringify(quietPost.blocks)).not.toContain("settings#billing");

    expect(await trialReminders(env, new Date(endsAt - 0.5 * DAY))).toBe(2);
    expect(busyPosts().at(-1)!.text).toMatch(/^Your Lanekeeper Team trial ends within a day/);
    expect(await trialReminders(env, new Date(endsAt - 0.25 * DAY))).toBe(0);
    expect(await trialReminders(env, new Date(endsAt + DAY))).toBe(0); // ended: nothing
  });
});
