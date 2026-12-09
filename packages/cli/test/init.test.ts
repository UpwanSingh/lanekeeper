import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { writeLink } from "@lanekeeper/daemon";
import { afterEach, describe, expect, it } from "vitest";
import { type Files, type FixtureRepo, makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import { linkWorkflow } from "../src/setup.ts";

const BIN = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) r.cleanup();
  repos = [];
});

function lk(cwd: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Every file under the worktree (except .git) with its exact bytes. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (name === ".git") continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p)] = readFileSync(p, "base64");
    }
  };
  walk(dir);
  return out;
}

type ActionReport = { path: string; action: string };

const EXISTING_SETTINGS =
  '{\n  "permissions": { "allow": ["Bash(npm test)"] },\n  "hooks": {\n    "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "./check.sh" }] }]\n  }\n}\n';

describe("lk init / lk uninstall", () => {
  it("sets up config, Claude Code hooks, MCP servers and agent instructions", () => {
    const repo = makeRepo({ "src/a.ts": "export const a = 1;\n" });
    repos.push(repo);
    const r = lk(repo.dir, "init", "--yes", "--ci");
    expect(r.code).toBe(0);
    for (const f of [
      ".lanekeeper/config.yml",
      ".claude/settings.json",
      ".mcp.json",
      "AGENTS.md",
      "CLAUDE.md",
      ".cursor/rules/lanekeeper.mdc",
      ".cursor/mcp.json",
      ".cursor/hooks.json",
      ".codex/hooks.json",
      ".github/copilot-instructions.md",
      ".github/workflows/lanekeeper.yml",
    ]) {
      expect(existsSync(join(repo.dir, f)), f).toBe(true);
    }
    const settings = JSON.parse(readFileSync(join(repo.dir, ".claude/settings.json"), "utf8"));
    expect(settings.hooks.PreToolUse[0]).toMatchObject({ matcher: "Edit|Write|MultiEdit" });
    expect(JSON.stringify(settings)).toContain("lanekeeper hook pre-tool-use");
    expect(JSON.parse(readFileSync(join(repo.dir, ".mcp.json"), "utf8")).mcpServers.lanekeeper).toEqual({
      command: "lanekeeper",
      args: ["mcp"],
    });
    expect(readFileSync(join(repo.dir, "AGENTS.md"), "utf8")).toMatch(
      /<!-- lanekeeper:start -->[\s\S]*lanekeeper_check_change[\s\S]*<!-- lanekeeper:end -->/,
    );
    expect(readFileSync(join(repo.dir, ".cursor/rules/lanekeeper.mdc"), "utf8")).toMatch(
      /^---\ndescription: .+\nalwaysApply: true\n---\n/,
    );
    // Codex (ADR 0030): file edits are apply_patch calls; Codex runs project hooks once the user trusts them.
    const codex = JSON.parse(readFileSync(join(repo.dir, ".codex/hooks.json"), "utf8"));
    expect(codex.hooks.PreToolUse[0]).toMatchObject({ matcher: "^apply_patch$" });
    expect(JSON.stringify(codex.hooks.PreToolUse)).toContain("lanekeeper hook --agent codex pre-tool-use");
    expect(Object.keys(codex.hooks)).toEqual(
      expect.arrayContaining([
        "SessionStart",
        "UserPromptSubmit",
        "PreToolUse",
        "PostToolUse",
        "Stop",
        "SessionEnd",
      ]),
    );
    // SessionEnd hooks may take at most 3 s in Codex.
    expect(codex.hooks.SessionEnd[0].hooks[0].timeout).toBeLessThanOrEqual(3);
    // The Action comes from the owner's account; nobody owns a `lanekeeper` organization, and whoever registered
    // it would run code in every CI that `lk init --ci` set up.
    const workflow = readFileSync(join(repo.dir, ".github/workflows/lanekeeper.yml"), "utf8");
    expect(workflow).toContain("      - uses: UpwanSingh/lanekeeper-action@v1\n");
    expect(workflow).not.toMatch(/uses: lanekeeper\//);
    expect(readFileSync(join(repo.dir, ".lanekeeper/config.yml"), "utf8")).toMatch(
      /^# Lanekeeper configuration: https:\/\/lanekeeper\.dev\/docs\/config\n/,
    );
  });

  it("writes a workflow that signs in with GitHub OIDC once the repository is linked to a team (ADR 0038)", () => {
    const repo = makeRepo({ "src/a.ts": "export const a = 1;\n" });
    repos.push(repo);
    const commonDir = join(repo.dir, ".git");
    const path = join(repo.dir, ".github/workflows/lanekeeper.yml");
    lk(repo.dir, "init", "--yes", "--ci");
    const plain = readFileSync(path, "utf8");
    expect(plain).not.toMatch(/id-token|cloud-org/);
    const cloud = { apiUrl: "https://api.lanekeeper.test", org: "acme" };
    // `lk init --team` links after writing the files: the untouched workflow gains the sign-in.
    expect(linkWorkflow(repo.dir, commonDir, cloud)).toBe("updated");
    const linked = readFileSync(path, "utf8");
    expect(linked).toContain("  checks: write\n  id-token: write\n");
    expect(linked).toContain(
      "      - uses: UpwanSingh/lanekeeper-action@v1\n        with:\n          cloud-api-url: https://api.lanekeeper.test\n          cloud-org: acme\n",
    );
    expect(linkWorkflow(repo.dir, commonDir, cloud)).toBe("unchanged");
    // A later init in the linked repository writes the same file, so it stays "unchanged" and uninstall removes it.
    writeLink(commonDir, { apiUrl: cloud.apiUrl, org: "acme", repoId: "r1" });
    expect(lk(repo.dir, "init", "--yes", "--ci").out).toMatch(
      /unchanged\s+\.github\/workflows\/lanekeeper\.yml/,
    );
    expect(lk(repo.dir, "uninstall").code).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  it("leaves a workflow someone changed alone when linking", () => {
    const repo = makeRepo({ "src/a.ts": "export const a = 1;\n" });
    repos.push(repo);
    lk(repo.dir, "init", "--yes", "--ci");
    const path = join(repo.dir, ".github/workflows/lanekeeper.yml");
    const edited = readFileSync(path, "utf8").replace("ubuntu-latest", "ubuntu-24.04");
    writeFileSync(path, edited);
    expect(linkWorkflow(repo.dir, join(repo.dir, ".git"), { apiUrl: "https://lk.test", org: "acme" })).toBe(
      "custom",
    );
    expect(readFileSync(path, "utf8")).toBe(edited);
  });

  it("writes the same Claude Code hooks as the plugin", () => {
    const repo = makeRepo({ "src/a.ts": "export const a = 1;\n" });
    repos.push(repo);
    lk(repo.dir, "init", "--yes");
    const plugin = JSON.parse(
      readFileSync(new URL("../../../plugin/hooks/hooks.json", import.meta.url), "utf8"),
    );
    const settings = JSON.parse(readFileSync(join(repo.dir, ".claude/settings.json"), "utf8"));
    expect(settings.hooks).toEqual(plugin.hooks);
    // Usage is ingested at the end of every turn, not only when a session ends cleanly.
    expect(Object.keys(settings.hooks)).toContain("Stop");
    expect(JSON.stringify(settings.hooks.Stop)).toContain("lanekeeper hook stop");
  });

  it("is idempotent", () => {
    const repo = makeRepo({ "src/a.ts": "export const a = 1;\n" });
    repos.push(repo);
    lk(repo.dir, "init", "--yes", "--ci");
    const first = snapshot(repo.dir);
    expect(lk(repo.dir, "init", "--yes", "--ci").code).toBe(0);
    expect(snapshot(repo.dir)).toEqual(first);
  });

  it("merges into existing files without touching what was there", () => {
    const repo = makeRepo({
      "AGENTS.md": "# Agents\n\nUse pnpm.",
      ".claude/settings.json": EXISTING_SETTINGS,
      ".lanekeeper/config.yml": "mode: block\n",
    });
    repos.push(repo);
    lk(repo.dir, "init", "--yes");
    const settings = JSON.parse(readFileSync(join(repo.dir, ".claude/settings.json"), "utf8"));
    expect(settings.permissions).toEqual({ allow: ["Bash(npm test)"] });
    expect(settings.hooks.PreToolUse).toContainEqual({
      matcher: "Bash",
      hooks: [{ type: "command", command: "./check.sh" }],
    });
    expect(readFileSync(join(repo.dir, "AGENTS.md"), "utf8")).toMatch(
      /^# Agents\n\nUse pnpm\.\n\n<!-- lanekeeper:start -->/,
    );
    expect(readFileSync(join(repo.dir, ".lanekeeper/config.yml"), "utf8")).toBe("mode: block\n");
  });

  it("leaves the repository byte-identical after init then uninstall", () => {
    for (const files of [
      { "src/a.ts": "export const a = 1;\n" },
      {
        "AGENTS.md": "# Agents\n\nUse pnpm.",
        ".claude/settings.json": EXISTING_SETTINGS,
        "CLAUDE.md": "Rules\n",
        ".cursor/mcp.json": '{"mcpServers":{"other":{"command":"x"}}}',
      },
    ] as Files[]) {
      const repo = makeRepo(files);
      repos.push(repo);
      const before = snapshot(repo.dir);
      expect(lk(repo.dir, "init", "--yes", "--ci").code).toBe(0);
      expect(snapshot(repo.dir)).not.toEqual(before);
      const u = lk(repo.dir, "uninstall");
      expect(u.code).toBe(0);
      expect(snapshot(repo.dir)).toEqual(before);
      expect(repo.git("status", "--porcelain")).toBe("");
    }
  });

  it("can rely on the Claude Code plugin instead of project hooks", () => {
    const repo = makeRepo({ "src/a.ts": "export const a = 1;\n" });
    repos.push(repo);
    const r = lk(repo.dir, "init", "--yes", "--plugin");
    expect(existsSync(join(repo.dir, ".claude/settings.json"))).toBe(false);
    expect(existsSync(join(repo.dir, "CLAUDE.md"))).toBe(false);
    expect(r.out).toMatch(/\/plugin marketplace add/);
  });

  it("reports what it did as JSON", () => {
    const repo = makeRepo({ "src/a.ts": "export const a = 1;\n" });
    repos.push(repo);
    const actions = JSON.parse(lk(repo.dir, "init", "--yes", "--json").out) as {
      path: string;
      action: string;
    }[];
    expect(actions).toContainEqual({ path: ".lanekeeper/config.yml", action: "created" });
    const again = JSON.parse(lk(repo.dir, "init", "--yes", "--json").out) as { action: string }[];
    expect(again.every((a) => a.action === "unchanged")).toBe(true);
  });

  it("keeps one install record per worktree", () => {
    const repo = makeRepo({ "AGENTS.md": "# Agents\n" });
    repos.push(repo);
    const other = repo.addWorktree("other");
    const [a, b] = [snapshot(repo.dir), snapshot(other.dir)];
    lk(repo.dir, "init", "--yes");
    lk(other.dir, "init", "--yes");
    expect(lk(other.dir, "uninstall").code).toBe(0);
    expect(snapshot(other.dir)).toEqual(b);
    expect(lk(repo.dir, "uninstall").code).toBe(0);
    expect(snapshot(repo.dir)).toEqual(a);
  });

  it("re-records a file whose Lanekeeper content was removed by hand", () => {
    const repo = makeRepo({ "AGENTS.md": "# Agents\n" });
    repos.push(repo);
    lk(repo.dir, "init", "--yes");
    rmSync(join(repo.dir, "AGENTS.md"));
    lk(repo.dir, "init", "--yes");
    lk(repo.dir, "uninstall");
    expect(existsSync(join(repo.dir, "AGENTS.md"))).toBe(false);
  });

  it("skips configs it can't safely change and still uninstalls cleanly", () => {
    const repo = makeRepo({
      ".mcp.json": "null\n",
      ".claude/settings.json": '{"hooks":{"PreToolUse":{}}}\n',
      "AGENTS.md": "<!-- lanekeeper:start -->\nhalf a section\n",
    });
    repos.push(repo);
    const before = snapshot(repo.dir);
    const actions = JSON.parse(lk(repo.dir, "init", "--yes", "--json").out) as ActionReport[];
    for (const path of [".mcp.json", ".claude/settings.json", "AGENTS.md"])
      expect(actions.find((a) => a.path === path)?.action, path).toBe("skipped");
    expect(lk(repo.dir, "uninstall").code).toBe(0);
    expect(snapshot(repo.dir)).toEqual(before);
  });

  it("restores Cursor configs exactly and points Cursor's MCP server at the workspace", () => {
    const hooks = '{"hooks":{"stop":[{"command":"./x.sh"}]}}\n';
    const repo = makeRepo({ ".cursor/hooks.json": hooks });
    repos.push(repo);
    lk(repo.dir, "init", "--yes");
    const mcp = JSON.parse(readFileSync(join(repo.dir, ".cursor/mcp.json"), "utf8"));
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a Cursor variable, not a template
    expect(mcp.mcpServers.lanekeeper.args).toEqual(["mcp", "-C", "${workspaceFolder}"]);
    lk(repo.dir, "uninstall");
    expect(readFileSync(join(repo.dir, ".cursor/hooks.json"), "utf8")).toBe(hooks);
  });
});
