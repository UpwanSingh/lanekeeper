// The organization's policy (PLAN.md §23) through the Worker: owners and admins save validated YAML, every member
// (and machines' sync tokens) can read it, the dashboard's test runs the daemon's evaluator, and changes are audited.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, type Cloud, type Session, startCloud } from "./harness.ts";

let cloud: Cloud;
let owner: Session;
let member: Session;

const POLICY = `version: 1
rules:
  - id: no-secrets
    match: { paths: ["**/.env*"] }
    agents: { kinds: ["claude-code", "cursor"] }
    effect: deny
    message: Agents may not edit secrets.
  - id: migrations-need-claim
    match: { paths: ["db/migrations/**"] }
    require: { claim: exclusive }
  - id: combined
    ci: { requireCombinedCheck: true }
`;

beforeAll(async () => {
  cloud = await startCloud();
  owner = await cloud.signIn(9201, "ola");
  member = await cloud.signIn(9202, "max");
  await owner.call("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
  await cloud.setPlan("acme", "enterprise"); // its Enterprise features are what this tests
  const invite = (await (
    await owner.call("POST", "/v1/orgs/acme/invites", { githubLogin: "max", role: "member" })
  ).json()) as { url: string };
  await member.call("POST", "/v1/invites/accept", { token: invite.url.split("/invite/")[1] });
}, 120_000);
afterAll(() => cloud?.close());

describe("organization policy", () => {
  it("starts empty, refuses invalid YAML or rules with the reason, and saves a valid policy", async () => {
    expect(await (await member.call("GET", "/v1/orgs/acme/policy")).json()).toEqual({
      yaml: null,
      updatedAt: null,
    });
    const badYaml = await owner.call("PUT", "/v1/orgs/acme/policy", { yaml: "rules: [" });
    expect(badYaml.status).toBe(400);
    expect(((await badYaml.json()) as { error: { message: string } }).error.message).toMatch(/invalid YAML/);
    const badRule = await owner.call("PUT", "/v1/orgs/acme/policy", {
      yaml: "rules: [{ id: x, match: {} }]",
    });
    expect(((await badRule.json()) as { error: { message: string } }).error.message).toMatch(
      /a rule needs an effect, require, limit, ci or budget/,
    );
    expect((await member.call("PUT", "/v1/orgs/acme/policy", { yaml: POLICY })).status).toBe(403);
    const saved = await owner.call("PUT", "/v1/orgs/acme/policy", { yaml: POLICY });
    expect(await saved.json()).toEqual({
      ok: true,
      rules: ["no-secrets", "migrations-need-claim", "combined"],
    });
  });

  it("is readable by members and by a machine's sync token", async () => {
    expect(((await (await member.call("GET", "/v1/orgs/acme/policy")).json()) as { yaml: string }).yaml).toBe(
      POLICY,
    );
    const token = (
      (await (await member.call("POST", "/v1/tokens", { name: "sync", scopes: ["sync"] })).json()) as {
        token: string;
      }
    ).token;
    const viaToken = await api(cloud, token, "GET", "/v1/orgs/acme/policy");
    expect(((await viaToken.json()) as { yaml: string }).yaml).toBe(POLICY);
  });

  it("tests an edit against the saved policy or a draft with the daemon's evaluator", async () => {
    const test = async (body: object) =>
      (await (await member.call("POST", "/v1/orgs/acme/policy/test", body)).json()) as {
        decisions: { ruleId: string; effect: string; message: string }[];
        ci: { requireCombinedCheck: boolean };
      };
    const env = await test({ file: "config/.env.local", agentKind: "cursor" });
    expect(env.decisions).toEqual([
      { ruleId: "no-secrets", effect: "deny", message: "Agents may not edit secrets." },
    ]);
    expect(env.ci.requireCombinedCheck).toBe(true);
    expect((await test({ file: "config/.env.local", agentKind: "human" })).decisions).toEqual([]);
    expect((await test({ file: "db/migrations/0002.sql" })).decisions.map((d) => d.ruleId)).toEqual([
      "migrations-need-claim",
    ]);
    const draft = await test({
      yaml: "rules: [{ id: docs, match: { paths: ['docs/**'] }, effect: warn }]",
      file: "docs/a.md",
    });
    expect(draft.decisions.map((d) => [d.ruleId, d.effect])).toEqual([["docs", "warn"]]);
  });

  it("records saving and removing it in the audit log", async () => {
    expect((await owner.call("DELETE", "/v1/orgs/acme/policy")).status).toBe(200);
    expect(await (await member.call("GET", "/v1/orgs/acme/policy")).json()).toMatchObject({ yaml: null });
    const { events } = (await (await owner.call("GET", "/v1/orgs/acme/audit?type=policy.update")).json()) as {
      events: { data: { rules: string[] } }[];
    };
    expect(events.map((e) => e.data.rules)).toEqual([["no-secrets", "migrations-need-claim", "combined"]]);
    const removed = (await (await owner.call("GET", "/v1/orgs/acme/audit?type=policy.remove")).json()) as {
      events: unknown[];
    };
    expect(removed.events).toHaveLength(1);
  });
});
