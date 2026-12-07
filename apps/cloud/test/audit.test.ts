// The organization's audit log (PLAN.md §24) through the Worker: what gets recorded, the hash chain that
// verification walks (and catches an edited row in), JSONL/CSV export with SIEM field names, and who may see it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Cloud, type Session, startCloud } from "./harness.ts";

let cloud: Cloud;
let owner: Session;
let member: Session;

beforeAll(async () => {
  cloud = await startCloud();
  owner = await cloud.signIn(9101, "ada");
  member = await cloud.signIn(9102, "bo");
  await owner.call("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
  await cloud.setPlan("acme", "enterprise"); // its Enterprise features are what this tests
}, 120_000);
afterAll(() => cloud?.close());

type Events = { events: { seq: number; type: string; actor: string; data: Record<string, unknown> }[] };

describe("audit log", () => {
  it("records membership, tokens, repositories and budgets as a verifiable chain", async () => {
    const invite = (await (
      await owner.call("POST", "/v1/orgs/acme/invites", { githubLogin: "bo", role: "member" })
    ).json()) as { url: string };
    await member.call("POST", "/v1/invites/accept", { token: invite.url.split("/invite/")[1] });
    const token = (await (
      await owner.call("POST", "/v1/tokens", { name: "ci", scopes: ["ci", "sync"], org: "acme" })
    ).json()) as { id: string; token: string };
    const repo = (await (
      await fetch(`${cloud.url}/v1/orgs/acme/repos`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ repoKey: "c3".repeat(16), displayName: "acme/app" }),
      })
    ).json()) as { repo: { id: string } };
    // Linking the same repository again (every machine's `lk sync on`) isn't a new event.
    await fetch(`${cloud.url}/v1/orgs/acme/repos`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ repoKey: "c3".repeat(16), displayName: "acme/app" }),
    });
    await fetch(`${cloud.url}/v1/repos/${repo.repo.id}/ci-report`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prNumber: 7, headSha: "a".repeat(40), verdict: "breaks", report: {} }),
    });
    await owner.call("PUT", "/v1/orgs/acme/budgets", { repoId: null, monthlyUsd: 100 });
    await owner.call("DELETE", `/v1/tokens/${token.id}`);

    const { events } = (await (await owner.call("GET", "/v1/orgs/acme/audit")).json()) as Events;
    expect(events.map((e) => e.type)).toEqual([
      "member.invite",
      "member.join",
      "token.create",
      "repo.link",
      "ci.verdict",
      "budget.update",
      "token.revoke",
    ]);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(events[1]!.data).toEqual({ login: "bo" });
    expect(events[2]!.data).toMatchObject({ name: "ci", scopes: ["ci", "sync"] });
    expect(events[4]!.data).toMatchObject({ prNumber: 7, verdict: "breaks" });
    expect(await (await owner.call("GET", "/v1/orgs/acme/audit/verify")).json()).toEqual({
      ok: true,
      count: 7,
      anchorSeq: 0,
      lastSeq: 7,
    });
    // Filter by type and page with `after`.
    const tokens = (await (
      await owner.call("GET", "/v1/orgs/acme/audit?type=token.create")
    ).json()) as Events;
    expect(tokens.events.map((e) => e.seq)).toEqual([3]);
    const later = (await (await owner.call("GET", "/v1/orgs/acme/audit?after=5")).json()) as Events;
    expect(later.events.map((e) => e.seq)).toEqual([6, 7]);
  });

  it("exports JSONL and CSV with SIEM-friendly field names", async () => {
    const jsonl = await owner.call("GET", "/v1/orgs/acme/audit/export?format=jsonl");
    expect(jsonl.headers.get("content-disposition")).toMatch(
      /lanekeeper-audit-acme-\d{4}-\d{2}-\d{2}\.jsonl/,
    );
    const lines = (await jsonl.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(Object.keys(lines[0]!).sort()).toEqual([
      "actor_id",
      "details",
      "event_type",
      "hash",
      "prev_hash",
      "sequence",
      "timestamp",
    ]);
    const csv = await (await owner.call("GET", "/v1/orgs/acme/audit/export?format=csv")).text();
    expect(csv.split("\n")[0]).toBe("sequence,timestamp,event_type,actor_id,details,prev_hash,hash");
    expect(csv.split("\n")[1]).toMatch(/^1,.*,member\.invite,/);
  });

  it("is for owners and admins only, and retention is an owner's call", async () => {
    expect((await member.call("GET", "/v1/orgs/acme/audit")).status).toBe(403);
    expect((await member.call("GET", "/v1/orgs/acme/audit/verify")).status).toBe(403);
    expect((await member.call("GET", "/v1/orgs/acme/audit/export")).status).toBe(403);
    expect((await member.call("PUT", "/v1/orgs/acme/audit/settings", { retentionDays: 400 })).status).toBe(
      403,
    );
    expect((await owner.call("PUT", "/v1/orgs/acme/audit/settings", { retentionDays: 10 })).status).toBe(400);
    expect((await owner.call("PUT", "/v1/orgs/acme/audit/settings", { retentionDays: 400 })).status).toBe(
      200,
    );
    const { events, retentionDays } = (await (
      await owner.call("GET", "/v1/orgs/acme/audit")
    ).json()) as Events & {
      retentionDays: number;
    };
    expect(retentionDays).toBe(400);
    expect(events.at(-1)).toMatchObject({ type: "audit.retention", data: { retentionDays: 400 } });
  });

  it("catches an event edited in the database", async () => {
    const env = await cloud.env();
    await env.DB.prepare("UPDATE audit_events SET data_json = ? WHERE seq = 3")
      .bind('{"name":"innocent"}')
      .run();
    expect(await (await owner.call("GET", "/v1/orgs/acme/audit/verify")).json()).toMatchObject({
      ok: false,
      brokenAt: 3,
      reason: "event 3 was changed after it was recorded",
    });
    await env.DB.prepare("DELETE FROM audit_events WHERE seq = 5").run();
    // Removing a row is caught as well (the edited row 3 is still reported first).
    await env.DB.prepare("UPDATE audit_events SET data_json = ? WHERE seq = 3")
      .bind('{"name":"ci","scopes":["ci","sync"],"tokenId":"x"}')
      .run();
    const verdict = (await (await owner.call("GET", "/v1/orgs/acme/audit/verify")).json()) as { ok: boolean };
    expect(verdict.ok).toBe(false);
  });
});
