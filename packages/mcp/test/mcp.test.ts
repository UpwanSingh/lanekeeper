// Drives the Lanekeeper MCP server through the official SDK client over stdio, as Cursor or Codex would.
import { fileURLToPath } from "node:url";
import type { Clash } from "@lanekeeper/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";
import { type FixtureRepo, makeRepo } from "../../../e2e/fixtures/make-repo.ts";

const BIN = fileURLToPath(new URL("../../cli/src/bin.ts", import.meta.url));
const AUTH = "export function login(user: string): boolean {\n  return user.length > 0;\n}\n";

let repos: FixtureRepo[] = [];
let clients: Client[] = [];
afterEach(async () => {
  for (const c of clients) await c.close();
  for (const r of repos) {
    const { spawnSync } = await import("node:child_process");
    spawnSync(process.execPath, [BIN, "daemon", "stop"], { cwd: r.dir });
    r.cleanup();
  }
  repos = [];
  clients = [];
});

async function connect(
  extra: Record<string, string> = {},
  args: string[] = [],
  clientName = "lanekeeper-test",
) {
  const repo = makeRepo({
    "src/auth.ts": AUTH,
    "src/app.ts": 'import { login } from "./auth";\nexport const main = () => login("x");\n',
    ...extra,
  });
  repos.push(repo);
  const moscow = repo.addWorktree("moscow");
  moscow.write({
    "src/auth.ts": AUTH.replace("login(user: string)", "login(user: string, opts: { remember: boolean })"),
  });
  const berlin = repo.addWorktree("berlin");
  const client = new Client({ name: clientName, version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [BIN, "mcp", ...args],
      cwd: berlin.dir,
      stderr: "ignore",
    }),
  );
  clients.push(client);
  return { client, berlin, moscow };
}

const text = (r: unknown) =>
  ((r as { content?: { text: string }[] }).content ?? []).map((c) => c.text).join("\n");

describe("lanekeeper mcp", () => {
  it("lists the documented tools and the status resource", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual([
      "lanekeeper_check_change",
      "lanekeeper_claim",
      "lanekeeper_clashes",
      "lanekeeper_merge_plan",
      "lanekeeper_plan",
      "lanekeeper_release",
      "lanekeeper_repair",
      "lanekeeper_repair_check",
      "lanekeeper_report_usage",
      "lanekeeper_status",
      "lanekeeper_triage",
    ]);
    const resources = await client.listResources();
    expect(resources.resources.map((r) => r.uri)).toContain("lanekeeper://status");
  });

  it("takes reported token usage only when the repository opts in", async () => {
    const { client } = await connect();
    const usage = { model: "gpt-5", inputTokens: 1000, outputTokens: 500 };
    const refused = await client.callTool({ name: "lanekeeper_report_usage", arguments: usage });
    expect(text(refused)).toMatch(/acceptReportedUsage/);
    expect((refused.structuredContent as { recorded: boolean }).recorded).toBe(false);
  });

  it("reports lanes and other agents' work in status, as text and structured data", async () => {
    const { client } = await connect();
    const r = await client.callTool({ name: "lanekeeper_status", arguments: {} });
    expect(text(r)).toContain("moscow");
    expect((r.structuredContent as { lanes: unknown[] }).lanes).toHaveLength(3);
    const res = await client.readResource({ uri: "lanekeeper://status" });
    expect((res.contents[0] as { text: string }).text).toContain("moscow");
  });

  it("checks a proposed change before it is written", async () => {
    const { client, berlin } = await connect();
    const r = await client.callTool({
      name: "lanekeeper_check_change",
      arguments: {
        file: "src/report.ts",
        newContent: 'import { login } from "./auth";\nexport const r = () => login("a");\n',
      },
    });
    expect(text(r)).toMatch(/R2 SIGNATURE_BREAK/);
    const structured = r.structuredContent as { decision: string; introduced: Clash[] };
    expect(structured.introduced).toHaveLength(1);
    // The structured clash carries the agent-facing sentences, not the rules' interpolated summary and detail
    // (their names, paths and values can be teammates' free text).
    const [clash] = structured.introduced as [Clash];
    expect(text(r)).toContain(`Lanekeeper: ${clash.summary}`);
    expect(text(r)).toContain(`Do this: ${clash.suggestion}`);
    expect(clash.summary).toMatch(/`login`/);
    expect(clash.detail).not.toMatch(/^Lane \S+ changes ts:/);
    const ok = await client.callTool({
      name: "lanekeeper_check_change",
      arguments: { file: `${berlin.dir}/src/notes.ts`, newContent: "export const n = 1;\n" },
    });
    expect(text(ok)).toMatch(/No clash/);
  });

  it("reports a repository policy's deny and warnings, even when the change opens no clash", async () => {
    const { client } = await connect({
      ".lanekeeper/policy.yml":
        "version: 1\nrules:\n  - id: no-agent-secrets\n    match: { paths: ['**/.env*'] }\n    effect: deny\n    message: Agents may not edit secrets. Ask a human.\n  - id: careful-docs\n    match: { paths: ['docs/**'] }\n    effect: warn\n    message: Docs changes need a review.\n",
    });
    const denied = await client.callTool({
      name: "lanekeeper_check_change",
      arguments: { file: ".env.local", newContent: "SECRET=1\n" },
    });
    expect(text(denied)).toMatch(/Blocked[\s\S]*repository policy[\s\S]*Agents may not edit secrets/);
    expect(text(denied)).not.toMatch(/No clash|block mode/);
    expect(denied.structuredContent).toMatchObject({ decision: "deny", policy: [{ effect: "deny" }] });
    const warned = await client.callTool({
      name: "lanekeeper_check_change",
      arguments: { file: "docs/guide.md", newContent: "# Guide\n" },
    });
    expect(text(warned)).toMatch(/Repository policy flags this edit:[\s\S]*Docs changes need a review/);
  });

  it("registers the agent it serves, so its lane names it and agent-scoped policy applies", async () => {
    const policy = {
      ".lanekeeper/policy.yml":
        "version: 1\nrules:\n  - id: no-codex-migrations\n    match: { paths: ['db/**'] }\n    agents: { kinds: [codex] }\n    effect: deny\n    message: Codex leaves migrations to people.\n",
    };
    const agentsOf = async (client: Client) => {
      const r = await client.callTool({ name: "lanekeeper_status", arguments: {} });
      const lanes = (r.structuredContent as { lanes: { label: string; agents: { kind: string }[] }[] }).lanes;
      return lanes.find((l) => l.label === "berlin")?.agents.map((a) => a.kind);
    };
    const flagged = await connect(policy, ["--agent", "codex"]);
    expect(await agentsOf(flagged.client)).toEqual(["codex"]);
    const denied = await flagged.client.callTool({
      name: "lanekeeper_check_change",
      arguments: { file: "db/001.sql", newContent: "create table t (id int);\n" },
    });
    expect(text(denied)).toMatch(/Codex leaves migrations to people/);
    // Codex is recognized by its client name without the flag; any other client stays anonymous.
    const named = await connect(policy, [], "codex-mcp-client");
    expect(await agentsOf(named.client)).toEqual(["codex"]);
    const anonymous = await connect(policy);
    expect(await agentsOf(anonymous.client)).toEqual([]);
    const allowed = await anonymous.client.callTool({
      name: "lanekeeper_check_change",
      arguments: { file: "db/001.sql", newContent: "create table t (id int);\n" },
    });
    expect(text(allowed)).toMatch(/No clash/);
  });

  it("describes what other lanes are doing to an existing file or symbol", async () => {
    const { client } = await connect();
    await client.callTool({ name: "lanekeeper_status", arguments: {} });
    const r = await client.callTool({
      name: "lanekeeper_check_change",
      arguments: { file: "src/auth.ts", symbol: "login" },
    });
    expect(text(r)).toMatch(/moscow/);
    expect(text(r)).toMatch(/login/);
  });

  it("claims, refuses a conflicting exclusive claim from another lane, and releases", async () => {
    const { client, moscow } = await connect();
    const mine = await client.callTool({
      name: "lanekeeper_claim",
      arguments: { target: "src/auth*", intent: "rework login", exclusive: true, ttlMinutes: 20 },
    });
    expect(text(mine)).toMatch(/Claimed src\/auth\*/);
    const other = new Client({ name: "other", version: "0" });
    await other.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [BIN, "mcp"],
        cwd: moscow.dir,
        stderr: "ignore",
      }),
    );
    clients.push(other);
    const refused = await other.callTool({
      name: "lanekeeper_claim",
      arguments: { target: "src/auth.ts#login", intent: "also", exclusive: true },
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/berlin/);
    const released = await client.callTool({ name: "lanekeeper_release", arguments: {} });
    expect(text(released)).toMatch(/Released 1/);
  });

  it("lists clashes with suggestions and returns a merge plan", async () => {
    const { client, berlin } = await connect();
    berlin.write({
      "src/report.ts": 'import { login } from "./auth";\nexport const r = () => login("a");\n',
    });
    const clashes = await client.callTool({
      name: "lanekeeper_clashes",
      arguments: { severity: "high", refresh: true },
    });
    expect(text(clashes)).toMatch(/Do this:/);
    const plan = await client.callTool({ name: "lanekeeper_merge_plan", arguments: {} });
    expect(text(plan)).toMatch(/1\. moscow[\s\S]*2\. berlin/);
  });

  it("triages the lane's blast radius in the shared wording (PLAN-V3 F1)", async () => {
    const { client, berlin } = await connect();
    expect(text(await client.callTool({ name: "lanekeeper_triage", arguments: {} }))).toMatch(
      /^Blast radius: contained\. Safe to land on green CI\./,
    );
    // berlin adds an old-form call to login(), which moscow is changing: a high clash.
    berlin.write({
      "src/report.ts": 'import { login } from "./auth";\nexport const r = () => login("a");\n',
    });
    await client.callTool({ name: "lanekeeper_clashes", arguments: { refresh: true } });
    const r = await client.callTool({ name: "lanekeeper_triage", arguments: {} });
    expect(text(r)).toMatch(/^Blast radius: needs a human\. Review this one before it lands\./);
    // The reason's full stop gives way to its detail.
    expect(text(r)).toContain(
      "- Has a high-severity clash with another lane or pull request: 1 high-severity clash",
    );
    expect((r as { structuredContent?: { tier?: string } }).structuredContent?.tier).toBe("needs_human");
  });

  it("hands the lane whose call broke a repair brief, and only a real fix checks out (M17)", async () => {
    const { client, berlin } = await connect();
    expect(text(await client.callTool({ name: "lanekeeper_repair", arguments: {} }))).toBe(
      "Nothing to repair: no clash breaks this lane's uses.",
    );
    const report = (call: string) =>
      berlin.write({ "src/report.ts": `import { login } from "./auth";\nexport const r = () => ${call};\n` });
    // berlin adds an old-form call to login(), which moscow is changing.
    report('login("a")');
    await client.callTool({ name: "lanekeeper_clashes", arguments: { refresh: true } });
    const r = await client.callTool({ name: "lanekeeper_repair", arguments: {} });
    const briefs =
      (r as { structuredContent?: { briefs?: { clashId: string; rule: string }[] } }).structuredContent
        ?.briefs ?? [];
    expect(briefs.map((b) => b.rule)).toEqual(["R2"]);
    expect(text(r)).toContain("<facts>");
    expect(text(r)).toContain("- src/report.ts:2 (a call with 1 argument");
    expect(text(r)).toContain("Don't change src/auth.ts");
    const check = async () => {
      const o = await client.callTool({
        name: "lanekeeper_repair_check",
        arguments: { clashId: briefs[0]!.clashId },
      });
      return {
        text: text(o),
        outcome: (o as { structuredContent?: { outcome?: string } }).structuredContent?.outcome,
      };
    };
    // Untouched, then a wrong fix (still one argument): neither counts.
    expect(await check()).toEqual({
      text: "Not fixed: the agent didn't change anything.",
      outcome: "no_change",
    });
    report('login("b")');
    expect((await check()).outcome).toBe("still_clashing");
    report('login("a", { remember: false })');
    expect(await check()).toEqual({
      text: "Fixed: the clash is gone, nothing new clashes, and every build and test that ran passed.",
      outcome: "resolved",
    });
  });

  it("plans a task list before agents start, and claims one task's area for this lane (M18)", async () => {
    const { client } = await connect();
    const tasks = [
      "# Sprint",
      "",
      "- Add a remember-me option to `login`",
      "- Weekly report that calls login",
      "- Make it faster",
    ].join("\n");
    const r = await client.callTool({ name: "lanekeeper_plan", arguments: { tasks } });
    const lines = text(r).split("\n");
    expect(lines).toContain("Wave 1: add-a-remember-me-option-to-login");
    expect(lines).toContain("Wave 2: weekly-report-that-calls-login");
    expect(lines).toContain("Wave 3: make-it-faster");
    expect(text(r)).toContain(
      "weekly-report-that-calls-login waits for add-a-remember-me-option-to-login: both change ts:src/auth.ts#login",
    );
    expect((r as { structuredContent?: { unknown?: string[] } }).structuredContent?.unknown).toEqual([
      "make-it-faster",
    ]);
    const claimed = await client.callTool({
      name: "lanekeeper_plan",
      arguments: { tasks, claim: "add-a-remember-me-option-to-login" },
    });
    expect(text(claimed)).toBe(
      "Claimed for add-a-remember-me-option-to-login: `ts:src/auth.ts#login` (exclusive).",
    );
    expect(text(await client.callTool({ name: "lanekeeper_status", arguments: {} }))).toContain("login");
    // A task that isn't in the plan, and a list with no tasks, are refused with the reason.
    const missing = await client.callTool({ name: "lanekeeper_plan", arguments: { tasks, claim: "nope" } });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain("No task `nope` in this plan");
    const empty = await client.callTool({ name: "lanekeeper_plan", arguments: { tasks: "Just prose." } });
    expect(empty.isError).toBe(true);
    expect(text(empty)).toContain("No tasks found");
  });

  it("rejects invalid arguments with a validation error instead of crashing", async () => {
    const { client } = await connect();
    // A repair check names its clash.
    expect((await client.callTool({ name: "lanekeeper_repair_check", arguments: {} })).isError).toBe(true);
    const r = await client.callTool({ name: "lanekeeper_claim", arguments: { target: "", intent: "x" } });
    expect(r.isError).toBe(true);
    const again = await client.callTool({ name: "lanekeeper_status", arguments: {} });
    expect(again.isError).toBeFalsy();
  });
});
