// Drives the Lanekeeper MCP server through the official SDK client over stdio, as Cursor or Codex would.
import { fileURLToPath } from "node:url";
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

async function connect() {
  const repo = makeRepo({
    "src/auth.ts": AUTH,
    "src/app.ts": 'import { login } from "./auth";\nexport const main = () => login("x");\n',
  });
  repos.push(repo);
  const moscow = repo.addWorktree("moscow");
  moscow.write({
    "src/auth.ts": AUTH.replace("login(user: string)", "login(user: string, opts: { remember: boolean })"),
  });
  const berlin = repo.addWorktree("berlin");
  const client = new Client({ name: "lanekeeper-test", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [BIN, "mcp"],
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
      "lanekeeper_release",
      "lanekeeper_report_usage",
      "lanekeeper_status",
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
    expect((r.structuredContent as { decision: string; introduced: unknown[] }).introduced).toHaveLength(1);
    const ok = await client.callTool({
      name: "lanekeeper_check_change",
      arguments: { file: `${berlin.dir}/src/notes.ts`, newContent: "export const n = 1;\n" },
    });
    expect(text(ok)).toMatch(/No clash/);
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

  it("rejects invalid arguments with a validation error instead of crashing", async () => {
    const { client } = await connect();
    const r = await client.callTool({ name: "lanekeeper_claim", arguments: { target: "", intent: "x" } });
    expect(r.isError).toBe(true);
    const again = await client.callTool({ name: "lanekeeper_status", arguments: {} });
    expect(again.isError).toBeFalsy();
  });
});
