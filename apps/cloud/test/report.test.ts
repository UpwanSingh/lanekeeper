import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isoWeek } from "../src/report.ts";
import { type Cloud, type Session, startCloud } from "./harness.ts";

describe("ISO weeks for the weekly report", () => {
  it("defaults to the last full week, Monday to Monday", () => {
    expect(isoWeek(undefined, new Date("2026-12-02T12:00:00Z"))).toEqual({
      week: "2026-W48",
      from: "2026-11-23",
      to: "2026-11-30",
    });
    // Across a year boundary: Saturday 2 January 2027 is still in 2026's last week, so the last full one is W52.
    expect(isoWeek(undefined, new Date("2027-01-02T00:00:00Z"))).toMatchObject({
      week: "2026-W52",
      from: "2026-12-21",
    });
  });

  it("reads a named week, including week 1 and a 53rd week", () => {
    expect(isoWeek("2027-W01", new Date())).toEqual({
      week: "2027-W01",
      from: "2027-01-04",
      to: "2027-01-11",
    });
    expect(isoWeek("2026-W53", new Date())).toEqual({
      week: "2026-W53",
      from: "2026-12-28",
      to: "2027-01-04",
    });
    expect(isoWeek("2026-W01", new Date())).toMatchObject({ from: "2025-12-29" });
  });
});

let cloud: Cloud;
let owner: Session;
let repoId: string;
beforeAll(async () => {
  cloud = await startCloud();
  owner = await cloud.signIn(9001, "rita");
  await owner.call("POST", "/v1/orgs", { slug: "weekly", name: "Weekly" });
  repoId = (
    (await (
      await owner.call("POST", "/v1/orgs/weekly/repos", {
        repoKey: "ef".repeat(16),
        displayName: "weekly/app",
      })
    ).json()) as { repo: { id: string } }
  ).repo.id;
  const db = (await cloud.env()).DB;
  const run = (sql: string, ...params: unknown[]) =>
    db
      .prepare(sql)
      .bind(...params)
      .run();
  const clash = (id: string, severity: string, opened: string, resolved: string | null) =>
    run(
      `INSERT INTO clash_history (id, repo_id, rule, severity, lanes_json, symbols_json, summary, opened_at, resolved_at, state)
       VALUES (?, ?, 'R2', ?, '[]', '[]', 's', ?, ?, ?)`,
      id,
      repoId,
      severity,
      opened,
      resolved,
      resolved ? "resolved" : "open",
    );
  await clash("c1", "high", "2026-11-24T10:00:00Z", "2026-11-25T10:00:00Z");
  await clash("c2", "high", "2026-11-26T10:00:00Z", null);
  await clash("c3", "warn", "2026-11-29T23:59:00Z", null);
  await clash("c4", "high", "2026-11-30T00:00:00Z", null); // the next week
  const event = (id: string, state: string, because: string | null, at: string) =>
    run(
      `INSERT INTO landing_events (id, repo_id, base_ref, pr_number, head_sha, state, removed_because, attempts, at)
       VALUES (?, ?, 'main', 1, ?, ?, ?, 1, ?)`,
      id,
      repoId,
      "a".repeat(40),
      state,
      because,
      at,
    );
  await event("e1", "landed", null, "2026-11-24T12:00:00Z");
  await event("e2", "landed", null, "2026-11-27T12:00:00Z");
  await event("e3", "removed", "failed_together", "2026-11-28T12:00:00Z");
  const report = (id: string, verdict: string, at: string) =>
    run(
      "INSERT INTO ci_reports (id, repo_id, pr_number, head_sha, verdict, json, created_at) VALUES (?, ?, ?, ?, ?, '{}', ?)",
      id,
      repoId,
      Number(id.slice(1)),
      "b".repeat(40),
      verdict,
      at,
    );
  await report("r1", "safe", "2026-11-25T00:00:00Z");
  await report("r2", "breaks", "2026-11-26T00:00:00Z");
}, 120_000);
afterAll(() => cloud?.close());

describe("weekly team report API", () => {
  it("counts the week's clashes, landings and checks, with the hours-saved formula and its inputs", async () => {
    const res = await owner.call("GET", "/v1/orgs/weekly/report?week=2026-W48");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      week: "2026-W48",
      from: "2026-11-23",
      to: "2026-11-30",
      clashes: { caught: 3, high: 2, resolved: 1 },
      landing: {
        landed: 2,
        removed: 1,
        removedBecause: { failed_together: 1, conflicts: 0, dequeued: 0, closed: 0, rejected: 0 },
      },
      checks: { prsChecked: 2, breaks: 1 },
      hoursSaved: {
        hours: 1.3,
        formula: "high clashes × 30 min + landings × 10 min",
        inputs: { highClashes: 2, minutesPerHighClash: 30, landed: 2, minutesPerLanding: 10 },
      },
      repos: [{ repoId, displayName: "weekly/app", caught: 3, landed: 2 }],
    });
  });

  it("is for the org's members only, and refuses a week that isn't one", async () => {
    const outsider = await cloud.signIn(9002, "olaf");
    expect((await outsider.call("GET", "/v1/orgs/weekly/report")).status).toBe(404);
    expect((await owner.call("GET", "/v1/orgs/weekly/report?week=2026-W60")).status).toBe(400);
    expect((await owner.call("GET", "/v1/orgs/weekly/report")).status).toBe(200);
  });
});
