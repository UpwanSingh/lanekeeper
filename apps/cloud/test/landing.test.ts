import type { LandingEntry, LandingQueue } from "@lanekeeper/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newlyFinal, newlyWaiting, refuseWrite } from "../src/landing.ts";
import { api, type Cloud, type Session, startCloud } from "./harness.ts";

const T0 = "2026-12-01T10:00:00.000Z";
const T1 = "2026-12-01T10:05:00.000Z";
const sha = (c: string) => c.repeat(40);
const entry = (pr: number, over: Partial<LandingEntry> = {}): LandingEntry => ({
  pr,
  headSha: sha("a"),
  state: "queued",
  via: "label",
  tier: "contained",
  enqueuedAt: T0,
  updatedAt: T0,
  attempts: 0,
  ...over,
});
const queue = (entries: LandingEntry[], version = 1): LandingQueue => ({
  repoId: "r1",
  baseRef: "main",
  version,
  updatedAt: T0,
  entries,
});

describe("which queue writes the team service accepts", () => {
  it("accepts moves the state machine allows and refuses the rest", () => {
    const stored = queue([entry(1), entry(2)]);
    expect(refuseWrite(stored, queue([entry(1, { state: "testing" }), entry(2)]))).toBeNull();
    expect(refuseWrite(stored, queue([entry(1, { state: "landed" }), entry(2)]))).toMatch(
      /#1 can't move from queued to landed/,
    );
  });

  it("lets new pull requests join only as queued or waiting for approval", () => {
    const stored = queue([entry(1)]);
    expect(
      refuseWrite(stored, queue([entry(1), entry(3, { state: "waiting_approval", tier: "needs_human" })])),
    ).toBeNull();
    expect(refuseWrite(stored, queue([entry(1), entry(3, { state: "testing" })]))).toMatch(
      /#3 joins as queued/,
    );
  });

  it("never lets a live pull request vanish without being removed, but lets old final ones drop off", () => {
    const stored = queue([entry(1), entry(2, { state: "landed", updatedAt: T1 })]);
    expect(refuseWrite(stored, queue([]))).toMatch(/#1 left the queue without being removed/);
    expect(refuseWrite(stored, queue([entry(1)]))).toBeNull();
  });

  it("never rewrites a pull request that already landed or was removed", () => {
    const stored = queue([entry(2, { state: "landed" })]);
    expect(refuseWrite(stored, queue([entry(2, { state: "landed", attempts: 3 })]))).toMatch(
      /#2 already left/,
    );
  });

  it("treats a pull request that comes back as a new entry", () => {
    const stored = queue([entry(2, { state: "removed", removedBecause: "dequeued" })]);
    const back = entry(2, { enqueuedAt: T1, updatedAt: T1 });
    expect(
      refuseWrite(stored, queue([entry(2, { state: "removed", removedBecause: "dequeued" }), back])),
    ).toBeNull();
  });

  it("refuses a queue for another repository or base branch", () => {
    expect(refuseWrite(queue([]), { ...queue([]), baseRef: "dev" })).toMatch(/base branch/);
    expect(refuseWrite(queue([]), { ...queue([]), repoId: "r2" })).toMatch(/repository/);
  });

  it("finds the entries a write landed or removed", () => {
    const stored = queue([entry(1, { state: "merging" }), entry(2, { state: "landed" })]);
    const next = queue([entry(1, { state: "landed" }), entry(2, { state: "landed" })]);
    expect(newlyFinal(stored, next).map((e) => e.pr)).toEqual([1]);
  });

  it("finds the entries that started waiting for an approval in this write, joining or moved there", () => {
    const stored = queue([entry(1), entry(2, { state: "waiting_approval", tier: "needs_human" })]);
    const next = queue([
      entry(1, { state: "waiting_approval", tier: "needs_human" }),
      entry(2, { state: "waiting_approval", tier: "needs_human" }),
      entry(3, { state: "waiting_approval", tier: "needs_human" }),
    ]);
    expect(newlyWaiting(stored, next).map((e) => e.pr)).toEqual([1, 3]);
    // The same pull request back in the queue later is a new entry.
    const again = queue([entry(2, { state: "waiting_approval", tier: "needs_human", enqueuedAt: T1 })]);
    expect(newlyWaiting(stored, again).map((e) => e.pr)).toEqual([2]);
  });
});

let cloud: Cloud;
let owner: Session;
let member: Session;
let ci: string;
let repoId: string;
beforeAll(async () => {
  cloud = await startCloud();
  owner = await cloud.signIn(7001, "olive");
  await owner.call("POST", "/v1/orgs", { slug: "land", name: "Land" });
  ci = (
    (await (await owner.call("POST", "/v1/tokens", { name: "ci", scopes: ["ci"], org: "land" })).json()) as {
      token: string;
    }
  ).token;
  repoId = (
    (await (
      await owner.call("POST", "/v1/orgs/land/repos", { repoKey: "cd".repeat(16), displayName: "land/app" })
    ).json()) as { repo: { id: string } }
  ).repo.id;
  const { url } = (await (
    await owner.call("POST", "/v1/orgs/land/invites", { githubLogin: "mel", role: "member" })
  ).json()) as { url: string };
  member = await cloud.signIn(7002, "mel");
  const accepted = await member.call("POST", "/v1/invites/accept", { token: url.split("/invite/")[1] });
  if (!accepted.ok) throw new Error(`invite ${accepted.status}`);
}, 120_000);
afterAll(() => cloud?.close());

const read = async (who: Session | string, base = "main") => {
  const path = `/v1/repos/${repoId}/queue?base=${base}`;
  const res = typeof who === "string" ? await api(cloud, who, "GET", path) : await who.call("GET", path);
  expect(res.status).toBe(200);
  return (await res.json()) as LandingQueue;
};
const put = (q: LandingQueue) => api(cloud, ci, "PUT", `/v1/repos/${repoId}/queue`, q);
const report = (pr: number, tier?: "contained" | "needs_human") =>
  api(cloud, ci, "POST", `/v1/repos/${repoId}/ci-report`, {
    prNumber: pr,
    headSha: sha("b"),
    verdict: "safe",
    report: {},
    ...(tier
      ? {
          triage: {
            subject: { kind: "pr", id: String(pr) },
            baseCommit: sha("c"),
            computedAt: T0,
            tier,
            reasons:
              tier === "needs_human"
                ? [{ code: "breaking_api_change_with_users_elsewhere", symbolId: "ts:src/a.ts#f" }]
                : [{ code: "no_api_change" }],
            apiChanges: [],
            special: [],
            clashes: { high: 0, warn: 0 },
            policyTags: [],
          },
        }
      : {}),
  });

describe("landing queue API", () => {
  it("starts empty at version 0, and the Action writes it with the version it read", async () => {
    const empty = await read(ci);
    expect(empty).toMatchObject({ repoId, baseRef: "main", version: 0, entries: [] });
    const first = await put({ ...empty, entries: [entry(1)] });
    expect(first.status).toBe(200);
    const saved = (await first.json()) as LandingQueue;
    expect(saved.version).toBe(1);
    expect((await read(owner)).entries.map((e) => e.pr)).toEqual([1]);
    // A second run that read version 0 too is refused with the current queue, so it reads again.
    const stale = await put({ ...empty, entries: [entry(2)] });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: { code: string }; queue: LandingQueue }).queue.version).toBe(1);
  });

  it("refuses moves the state machine doesn't allow, and records what landed", async () => {
    const q = await read(ci);
    const bad = await put({ ...q, entries: [entry(1, { state: "landed" })] });
    expect(bad.status).toBe(409);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("bad_move");
    let cur = (await (await put({ ...q, entries: [entry(1, { state: "testing" })] })).json()) as LandingQueue;
    cur = (await (await put({ ...cur, entries: [entry(1, { state: "merging" })] })).json()) as LandingQueue;
    expect((await put({ ...cur, entries: [entry(1, { state: "landed", attempts: 1 })] })).status).toBe(200);
    const events = (await (
      await owner.call("GET", `/v1/repos/${repoId}/queue/events?since=2026-01-01T00:00:00.000Z`)
    ).json()) as {
      events: { pr: number; state: string; attempts: number }[];
    };
    expect(events.events).toEqual([expect.objectContaining({ pr: 1, state: "landed", attempts: 1 })]);
    await cloud.setPlan("land", "enterprise"); // reading the audit log is Enterprise
    const audit = (await (await owner.call("GET", "/v1/orgs/land/audit")).json()) as {
      events: { type: string }[];
    };
    expect(audit.events.map((e) => e.type)).toContain("queue.landed");
  });

  it("keeps the Action's token to the Action's routes and the queue to members", async () => {
    const q = await read(ci);
    // A session can read the queue but writes it only through the dashboard's routes.
    expect((await owner.call("PUT", `/v1/repos/${repoId}/queue`, q)).status).toBe(403);
    const outsider = await cloud.signIn(7003, "otto");
    expect((await outsider.call("GET", `/v1/repos/${repoId}/queue`)).status).toBe(404);
    // A queue whose entries break the contract is refused before anything is compared.
    expect((await put({ ...q, entries: [entry(9, { via: "auto", tier: "needs_human" })] })).status).toBe(400);
  });

  it("lets any member add a pull request from the dashboard, waiting for approval when it needs a human", async () => {
    expect((await member.call("POST", `/v1/repos/${repoId}/queue/5/land?base=main`)).status).toBe(404);
    expect((await report(5, "needs_human")).status).toBe(201);
    expect((await report(6, "contained")).status).toBe(201);
    expect((await member.call("POST", `/v1/repos/${repoId}/queue/5/land?base=main`)).status).toBe(200);
    expect((await member.call("POST", `/v1/repos/${repoId}/queue/6/land?base=main`)).status).toBe(200);
    expect((await member.call("POST", `/v1/repos/${repoId}/queue/6/land?base=main`)).status).toBe(409);
    const q = await read(member);
    expect(q.entries.filter((e) => e.pr >= 5).map((e) => [e.pr, e.state, e.via, e.headSha])).toEqual([
      [5, "waiting_approval", "dashboard", sha("b")],
      [6, "queued", "dashboard", sha("b")],
    ]);
  });

  it("lets only an owner or admin approve, and records who", async () => {
    expect((await member.call("POST", `/v1/repos/${repoId}/queue/5/approve?base=main`)).status).toBe(403);
    expect((await owner.call("POST", `/v1/repos/${repoId}/queue/6/approve?base=main`)).status).toBe(409);
    expect((await owner.call("POST", `/v1/repos/${repoId}/queue/5/approve?base=main`)).status).toBe(200);
    const five = (await read(owner)).entries.find((e) => e.pr === 5);
    expect(five).toMatchObject({ state: "queued", approvedBy: "olive" });
  });

  it("lets any member take a pull request out", async () => {
    expect((await member.call("POST", `/v1/repos/${repoId}/queue/6/remove?base=main`)).status).toBe(200);
    expect((await member.call("POST", `/v1/repos/${repoId}/queue/6/remove?base=main`)).status).toBe(404);
    const six = (await read(owner)).entries.find((e) => e.pr === 6);
    expect(six).toMatchObject({ state: "removed", removedBecause: "dequeued" });
  });

  it("refuses dashboard moves from an API token and without the CSRF header", async () => {
    expect((await api(cloud, ci, "POST", `/v1/repos/${repoId}/queue/5/remove?base=main`)).status).toBe(403);
    const res = await fetch(`${cloud.url}/v1/repos/${repoId}/queue/5/remove?base=main`, {
      method: "POST",
      headers: { Cookie: owner.cookie },
    });
    expect(res.status).toBe(403);
  });

  it("shows the most recently written queue when the dashboard names no base branch", async () => {
    const q = (await (await owner.call("GET", `/v1/repos/${repoId}/queue`)).json()) as LandingQueue;
    expect(q.baseRef).toBe("main");
    expect(q.entries.length).toBeGreaterThan(0);
  });
});
