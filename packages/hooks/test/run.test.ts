import { join } from "node:path";
import { type RunningDaemon, startDaemon } from "@lanekeeper/daemon";
import { afterEach, describe, expect, it } from "vitest";
import { type FixtureRepo, makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import { runHook } from "../src/run.ts";

const AUTH = "export function login(user: string): boolean {\n  return user.length > 0;\n}\n";
const APP = 'import { login } from "./auth";\n\nexport function main() {\n  return login("x");\n}\n';

let repos: FixtureRepo[] = [];
let daemons: RunningDaemon[] = [];
afterEach(async () => {
  for (const d of daemons) await d.close();
  for (const r of repos) r.cleanup();
  repos = [];
  daemons = [];
});

async function setup(config?: string, policy?: string) {
  const files: Record<string, string> = { "src/auth.ts": AUTH, "src/app.ts": APP };
  if (config) files[".lanekeeper/config.yml"] = config;
  if (policy) files[".lanekeeper/policy.yml"] = policy;
  const repo = makeRepo(files);
  repos.push(repo);
  const moscow = repo.addWorktree("moscow");
  const berlin = repo.addWorktree("berlin");
  moscow.write({
    "src/auth.ts": AUTH.replace("login(user: string)", "login(user: string, opts: { remember: boolean })"),
  });
  const daemon = await startDaemon({ repoRoot: repo.dir });
  daemons.push(daemon);
  await daemon.ready;
  return { repo, moscow, berlin, daemon };
}

/** Waits until the daemon's watcher has seen a lane's edit and found an R2 clash (a fixed sleep flakes on slow CI runners). */
async function untilR2(daemon: RunningDaemon, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!daemon.engine.clashes({ all: true }).some((c) => c.rule === "R2") && Date.now() < end)
    await new Promise((r) => setTimeout(r, 50));
}

async function hook(event: string, payload: Record<string, unknown>, timeoutMs = 2000) {
  let out = "";
  const code = await runHook([event], {
    stdin: async () => JSON.stringify(payload),
    write: (s) => (out += s),
    timeoutMs,
    spawn: false,
  });
  return {
    code,
    out,
    json: out ? (JSON.parse(out) as { hookSpecificOutput?: Record<string, string> }) : null,
  };
}

const base = (cwd: string, event: string) => ({
  session_id: "sess-1",
  transcript_path: "/tmp/t.jsonl",
  cwd,
  hook_event_name: event,
  permission_mode: "default",
});

describe("lanekeeper hook", () => {
  it("briefs a new session about other lanes and its clashes", async () => {
    const { berlin } = await setup();
    const r = await hook("session-start", { ...base(berlin.dir, "SessionStart"), source: "startup" });
    expect(r.code).toBe(0);
    expect(r.json?.hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(r.json?.hookSpecificOutput?.additionalContext).toContain("moscow");
    expect(r.json?.hookSpecificOutput?.additionalContext?.length).toBeLessThanOrEqual(1500);
  });

  it("warns before an Edit that would add an old-form call, without making a permission decision", async () => {
    const { berlin } = await setup();
    const r = await hook("pre-tool-use", {
      ...base(berlin.dir, "PreToolUse"),
      tool_name: "Edit",
      tool_use_id: "t1",
      tool_input: {
        file_path: join(berlin.dir, "src/app.ts"),
        old_string: 'return login("x");',
        new_string: 'return login("x") && login("y");',
        replace_all: false,
      },
    });
    expect(r.json?.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse" });
    expect(r.json?.hookSpecificOutput?.permissionDecision).toBeUndefined();
    expect(r.json?.hookSpecificOutput?.additionalContext).toMatch(/R2 SIGNATURE_BREAK[\s\S]*Do this:/);
  });

  it("denies the edit in block mode with the clash as the reason", async () => {
    const { berlin } = await setup("mode: block\n");
    const r = await hook("pre-tool-use", {
      ...base(berlin.dir, "PreToolUse"),
      tool_name: "Write",
      tool_use_id: "t2",
      tool_input: {
        file_path: join(berlin.dir, "src/report.ts"),
        content: 'import { login } from "./auth";\nexport const r = () => login("a");\n',
      },
    });
    expect(r.json?.hookSpecificOutput).toMatchObject({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
    });
    expect(r.json?.hookSpecificOutput?.permissionDecisionReason).toMatch(/login/);
  });

  it("denies an edit a repository policy forbids, even in warn mode, naming the policy", async () => {
    // Warn mode: clashes only warn, but a policy `deny` is a hard rule.
    const { berlin } = await setup(
      undefined,
      "version: 1\nrules:\n  - id: no-agent-secrets\n    match: { paths: ['**/.env*'] }\n    effect: deny\n    message: Agents may not edit secrets. Ask a human.\n",
    );
    const r = await hook("pre-tool-use", {
      ...base(berlin.dir, "PreToolUse"),
      tool_name: "Write",
      tool_use_id: "t-pol",
      tool_input: { file_path: join(berlin.dir, ".env.local"), content: "SECRET=1\n" },
    });
    expect(r.json?.hookSpecificOutput).toMatchObject({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
    });
    expect(r.json?.hookSpecificOutput?.permissionDecisionReason).toMatch(/Agents may not edit secrets/);
  });

  it("allows an edit outside any policy rule", async () => {
    const { berlin } = await setup(
      undefined,
      "rules:\n  - id: no-secrets\n    match: { paths: ['**/.env*'] }\n    effect: deny\n",
    );
    const r = await hook("pre-tool-use", {
      ...base(berlin.dir, "PreToolUse"),
      tool_name: "Write",
      tool_use_id: "t-ok",
      tool_input: { file_path: join(berlin.dir, "src/new.ts"), content: "export const x = 1;\n" },
    });
    expect(r.json?.hookSpecificOutput?.permissionDecision).toBeUndefined();
  });

  it("stays silent for harmless edits and non-edit tools", async () => {
    const { berlin } = await setup();
    const harmless = await hook("pre-tool-use", {
      ...base(berlin.dir, "PreToolUse"),
      tool_name: "Write",
      tool_input: { file_path: join(berlin.dir, "src/notes.ts"), content: "export const n = 1;\n" },
    });
    expect(harmless.out).toBe("");
    const bash = await hook("pre-tool-use", {
      ...base(berlin.dir, "PreToolUse"),
      tool_name: "Bash",
      tool_input: { command: "ls" },
    });
    expect(bash.out).toBe("");
  });

  it("supports MultiEdit payloads", async () => {
    const { berlin } = await setup();
    const r = await hook("pre-tool-use", {
      ...base(berlin.dir, "PreToolUse"),
      tool_name: "MultiEdit",
      tool_input: {
        file_path: join(berlin.dir, "src/app.ts"),
        edits: [{ old_string: 'return login("x");', new_string: 'return login("x") || login("z");' }],
      },
    });
    expect(r.json?.hookSpecificOutput?.additionalContext).toMatch(/R2/);
    // berlin's own call broke, so berlin is told how to get a checked repair (M17).
    expect(r.json?.hookSpecificOutput?.additionalContext).toMatch(
      /Repair: call `lanekeeper_repair` \(or run `lk repair \w+`\)/,
    );
  });

  it("feeds clashes created by an edit back after it lands", async () => {
    const { berlin } = await setup();
    berlin.write({
      "src/report.ts": 'import { login } from "./auth";\nexport const r = () => login("a");\n',
    });
    // This test checks delivery, not speed (the hook budget is the e2e budget tests'): the write starts the daemon's
    // own refresh, and recordEdit's refresh queues behind it, which a slow Windows runner can't fit in 2 s.
    const r = await hook(
      "post-tool-use",
      {
        ...base(berlin.dir, "PostToolUse"),
        tool_name: "Write",
        tool_input: { file_path: join(berlin.dir, "src/report.ts"), content: "" },
        tool_response: { filePath: join(berlin.dir, "src/report.ts"), type: "create" },
      },
      10_000,
    );
    expect(r.json?.hookSpecificOutput).toMatchObject({ hookEventName: "PostToolUse" });
    expect(r.json?.hookSpecificOutput?.additionalContext).toMatch(/R2/);
  });

  it("records the prompt as the session intent and surfaces new high clashes once", async () => {
    const { berlin, daemon } = await setup();
    await hook("session-start", { ...base(berlin.dir, "SessionStart"), source: "startup" });
    expect(daemon.engine.clashes({ all: true }).some((c) => c.rule === "R2")).toBe(false);
    berlin.write({
      "src/report.ts": 'import { login } from "./auth";\nexport const r = () => login("a");\n',
    });
    await untilR2(daemon); // the daemon's watcher notices the new file
    const first = await hook("user-prompt-submit", {
      ...base(berlin.dir, "UserPromptSubmit"),
      prompt: "Add a weekly report of logins",
    });
    expect(first.json?.hookSpecificOutput?.additionalContext).toMatch(/R2/);
    expect(first.json?.hookSpecificOutput?.additionalContext).toContain("lanekeeper_repair");
    const second = await hook("user-prompt-submit", {
      ...base(berlin.dir, "UserPromptSubmit"),
      prompt: "Now add tests",
    });
    expect(second.out).toBe("");
  });

  it("fails open: no daemon, bad input or unknown events print nothing and exit 0", async () => {
    const repo = makeRepo({ "a.ts": "export const a = 1;\n" });
    repos.push(repo);
    const t = performance.now();
    const r = await hook(
      "pre-tool-use",
      {
        ...base(repo.dir, "PreToolUse"),
        tool_name: "Write",
        tool_input: { file_path: join(repo.dir, "a.ts"), content: "x" },
      },
      250,
    );
    expect(performance.now() - t).toBeLessThan(400);
    expect(r).toMatchObject({ code: 0, out: "" });
    let out = "";
    expect(
      await runHook(["pre-tool-use"], {
        stdin: async () => "{not json",
        write: (s) => (out += s),
        spawn: false,
      }),
    ).toBe(0);
    expect(
      await runHook(["frobnicate"], { stdin: async () => "{}", write: (s) => (out += s), spawn: false }),
    ).toBe(0);
    expect(out).toBe("");
  });
});

describe("review regressions", () => {
  it("reports a clash after the edit even when the watcher refreshed first, and only once per session", async () => {
    const { berlin, daemon } = await setup();
    expect(daemon.engine.clashes({ all: true }).some((c) => c.rule === "R2")).toBe(false);
    berlin.write({
      "src/report.ts": 'import { login } from "./auth";\nexport const r = () => login("a");\n',
    });
    await untilR2(daemon); // let the daemon's watcher pick the edit up first
    const post = await hook("post-tool-use", {
      ...base(berlin.dir, "PostToolUse"),
      tool_name: "Write",
      tool_input: { file_path: join(berlin.dir, "src/report.ts"), content: "" },
    });
    expect(post.json?.hookSpecificOutput?.additionalContext).toMatch(/R2/);
    const prompt = await hook("user-prompt-submit", {
      ...base(berlin.dir, "UserPromptSubmit"),
      prompt: "next",
    });
    expect(prompt.out).toBe("");
  });

  it("routes edit checks by the edited file, not the session's cwd", async () => {
    const { berlin } = await setup();
    const r = await hook("pre-tool-use", {
      ...base("/", "PreToolUse"),
      tool_name: "Edit",
      tool_input: {
        file_path: join(berlin.dir, "src/app.ts"),
        old_string: 'return login("x");',
        new_string: 'return login("x") && login("y");',
      },
    });
    expect(r.json?.hookSpecificOutput?.additionalContext).toMatch(/R2/);
  });

  it("finds the lane through a symlinked path", async () => {
    const { berlin } = await setup();
    const { symlinkSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const link = join(mkdtempSync(join(tmpdir(), "lk-link-")), "proj");
    symlinkSync(berlin.dir, link);
    const r = await hook("pre-tool-use", {
      ...base(link, "PreToolUse"),
      tool_name: "Edit",
      tool_input: {
        file_path: join(link, "src/app.ts"),
        old_string: 'return login("x");',
        new_string: 'return login("x") && login("y");',
      },
    });
    expect(r.json?.hookSpecificOutput?.additionalContext).toMatch(/R2/);
  });

  it("keeps its deadline with a malformed timeout setting or a stdin that never ends", async () => {
    const { berlin } = await setup();
    process.env.LANEKEEPER_HOOK_TIMEOUT_MS = "250ms";
    try {
      const t = performance.now();
      let out = "";
      const code = await runHook(["pre-tool-use"], {
        stdin: () => new Promise<string>(() => {}),
        write: (s) => (out += s),
        spawn: false,
      });
      expect(code).toBe(0);
      expect(out).toBe("");
      expect(performance.now() - t).toBeLessThan(1000);
    } finally {
      delete process.env.LANEKEEPER_HOOK_TIMEOUT_MS;
    }
    void berlin;
  });

  it("records the agent kind even when the first hook to reach the daemon is a prompt", async () => {
    const { berlin, repo } = await setup();
    await hook("user-prompt-submit", {
      ...base(berlin.dir, "UserPromptSubmit"),
      session_id: "cold",
      prompt: "hello",
    });
    const { callDaemon } = await import("@lanekeeper/daemon/client");
    const s = (await callDaemon(repo.dir, "status", {})) as {
      lanes: { label: string; agents: { kind: string }[] }[];
    };
    expect(s.lanes.find((l) => l.label === "berlin")?.agents).toEqual([
      expect.objectContaining({ kind: "claude-code" }),
    ]);
  });
});

describe("lanekeeper hook --agent codex", () => {
  async function codexHook(event: string, payload: Record<string, unknown>, timeoutMs = 2000) {
    let out = "";
    await runHook(["--agent", "codex", event], {
      stdin: async () => JSON.stringify(payload),
      write: (s) => (out += s),
      timeoutMs,
      spawn: false,
    });
    return out ? (JSON.parse(out) as { hookSpecificOutput?: Record<string, string> }) : null;
  }
  // Common fields from learn.chatgpt.com/docs/hooks (Codex); file edits are apply_patch with the patch text in
  // tool_input.command.
  const common = (cwd: string, event: string) => ({
    session_id: "codex-1",
    transcript_path: null,
    cwd,
    hook_event_name: event,
    model: "gpt-5",
    permission_mode: "default",
  });
  const patch = (body: string[]) => ({
    turn_id: "turn-1",
    tool_name: "apply_patch",
    tool_use_id: "call-1",
    tool_input: { command: ["*** Begin Patch", ...body, "*** End Patch"].join("\n") },
  });
  const addsOldFormCall = [
    "*** Update File: src/app.ts",
    " export function main() {",
    '-  return login("x");',
    '+  return login("x") && login("y");',
    " }",
  ];

  it("briefs the session and registers a codex agent", async () => {
    const { berlin, repo } = await setup();
    const r = await codexHook("session-start", { ...common(berlin.dir, "SessionStart"), source: "startup" });
    expect(r?.hookSpecificOutput?.additionalContext).toContain("moscow");
    const { callDaemon } = await import("@lanekeeper/daemon/client");
    const s = (await callDaemon(repo.dir, "status", {})) as {
      lanes: { label: string; agents: { kind: string }[] }[];
    };
    expect(s.lanes.find((l) => l.label === "berlin")?.agents).toEqual([
      expect.objectContaining({ kind: "codex" }),
    ]);
  });

  it("warns before an apply_patch that adds an old-form call, and denies it in block mode", async () => {
    const warn = await setup();
    const w = await codexHook("pre-tool-use", {
      ...common(warn.berlin.dir, "PreToolUse"),
      ...patch(addsOldFormCall),
    });
    expect(w?.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse" });
    expect(w?.hookSpecificOutput?.additionalContext).toMatch(/R2/);
    expect(w?.hookSpecificOutput?.permissionDecision).toBeUndefined();
    const block = await setup("mode: block\n");
    const b = await codexHook("pre-tool-use", {
      ...common(block.berlin.dir, "PreToolUse"),
      ...patch(addsOldFormCall),
    });
    expect(b?.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    expect(b?.hookSpecificOutput?.permissionDecisionReason).toMatch(/R2 SIGNATURE_BREAK/);
  });

  it("checks every file in a patch: a clash in the second file still blocks", async () => {
    const { berlin } = await setup("mode: block\n");
    const r = await codexHook("pre-tool-use", {
      ...common(berlin.dir, "PreToolUse"),
      ...patch(["*** Add File: src/notes.ts", "+export const notes = 1;", ...addsOldFormCall]),
    });
    expect(r?.hookSpecificOutput?.permissionDecision).toBe("deny");
  });

  it("reports a new clash after the patch, and says nothing for other tools", async () => {
    const { berlin } = await setup();
    berlin.write({
      "src/report.ts": 'import { login } from "./auth";\nexport const r = () => login("a");\n',
    });
    // After the patch the daemon re-analyses the lane before it can report; on a slow runner that can take longer
    // than the 2 s the other calls allow, and the hook then fails open with nothing. This test is about what is
    // reported, not how fast (the pre-edit budget has its own test), so it waits longer.
    const r = await codexHook(
      "post-tool-use",
      {
        ...common(berlin.dir, "PostToolUse"),
        ...patch([
          "*** Add File: src/report.ts",
          '+import { login } from "./auth";',
          '+export const r = () => login("a");',
        ]),
        tool_response: { output: "Success" },
      },
      15_000,
    );
    expect(r?.hookSpecificOutput?.additionalContext).toMatch(/created a clash[\s\S]*moscow/);
    expect(
      await codexHook("pre-tool-use", {
        ...common(berlin.dir, "PreToolUse"),
        turn_id: "turn-2",
        tool_name: "Bash",
        tool_use_id: "call-2",
        tool_input: { command: "ls" },
      }),
    ).toBeNull();
  });
});

describe("lanekeeper hook --agent cursor", () => {
  async function cursorHook(event: string, payload: Record<string, unknown>, timeoutMs = 2000) {
    let out = "";
    await runHook(["--agent", "cursor", event], {
      stdin: async () => JSON.stringify(payload),
      write: (s) => (out += s),
      timeoutMs,
      spawn: false,
    });
    return out ? (JSON.parse(out) as Record<string, unknown>) : null;
  }
  // Common fields from cursor.com/docs/agent/hooks; Cursor sends no `cwd` outside tool events.
  const common = (root: string, event: string) => ({
    conversation_id: "conv-1",
    generation_id: "gen-1",
    model: "default",
    hook_event_name: event,
    cursor_version: "2.1.0",
    workspace_roots: [root],
    user_email: null,
    transcript_path: null,
  });
  const write = (root: string, content: string) => ({
    tool_name: "Write",
    tool_input: { file_path: join(root, "src/app.ts"), content },
    tool_use_id: "t1",
    cwd: root,
  });

  it("briefs the session as additional_context and registers a cursor agent", async () => {
    const { berlin, repo } = await setup();
    const r = await cursorHook("session-start", {
      ...common(berlin.dir, "sessionStart"),
      session_id: "s-1",
      is_background_agent: false,
      composer_mode: "agent",
    });
    expect(r?.additional_context).toContain("moscow");
    const { callDaemon } = await import("@lanekeeper/daemon/client");
    const s = (await callDaemon(repo.dir, "status", {})) as {
      lanes: { label: string; agents: { kind: string }[] }[];
    };
    expect(s.lanes.find((l) => l.label === "berlin")?.agents).toEqual([
      expect.objectContaining({ kind: "cursor" }),
    ]);
  });

  it("allows edits in warn mode and denies clashing ones in block mode", async () => {
    const clashing = `${APP}export const again = () => login("y");\n`;
    const warn = await setup();
    expect(
      await cursorHook("pre-tool-use", {
        ...common(warn.berlin.dir, "preToolUse"),
        ...write(warn.berlin.dir, clashing),
      }),
    ).toEqual({
      permission: "allow",
    });
    const block = await setup("mode: block\n");
    const r = await cursorHook("pre-tool-use", {
      ...common(block.berlin.dir, "preToolUse"),
      ...write(block.berlin.dir, clashing),
    });
    expect(r?.permission).toBe("deny");
    expect(r?.agent_message).toMatch(/R2 SIGNATURE_BREAK[\s\S]*block mode/);
    expect(r?.user_message).toMatch(/Lanekeeper blocked/);
  });

  it("reports a new clash after the edit as additional_context", async () => {
    const { berlin } = await setup();
    const content = `${APP}export const again = () => login("y");\n`;
    berlin.write({ "src/app.ts": content });
    // Delivery, not speed (the budget is the e2e tests'): the write's own refresh and recordEdit's queue up, which a
    // slow Windows runner can't fit in 2 s (as in the Claude Code post-edit test).
    const r = await cursorHook(
      "post-tool-use",
      {
        ...common(berlin.dir, "postToolUse"),
        ...write(berlin.dir, content),
        tool_output: "{}",
        duration: 5,
      },
      10_000,
    );
    expect(r?.additional_context).toMatch(/created a clash[\s\S]*moscow/);
  });

  it("in warn mode, still reports the clash after the edit when the same conversation checked it before", async () => {
    // Cursor's preToolUse can't carry warn-mode context, so the check before the edit must not count the
    // clash as told: postToolUse is where the agent hears about it.
    const { berlin } = await setup();
    const content = `${APP}export const again = () => login("y");\n`;
    expect(
      await cursorHook("pre-tool-use", {
        ...common(berlin.dir, "preToolUse"),
        ...write(berlin.dir, content),
      }),
    ).toEqual({ permission: "allow" });
    berlin.write({ "src/app.ts": content });
    const r = await cursorHook(
      "post-tool-use",
      {
        ...common(berlin.dir, "postToolUse"),
        ...write(berlin.dir, content),
        tool_output: "{}",
        duration: 5,
      },
      10_000, // delivery, not speed, as above
    );
    expect(r?.additional_context).toMatch(/created a clash[\s\S]*moscow/);
  });

  it("accepts the other path, content and edit field names and relative paths", async () => {
    const { berlin } = await setup("mode: block\n");
    const r = await cursorHook("pre-tool-use", {
      ...common(berlin.dir, "preToolUse"),
      tool_name: "Write",
      cwd: berlin.dir,
      tool_input: {
        path: "src/app.ts",
        old_string: 'return login("x");',
        new_string: 'return login("x") && login("y");',
      },
    });
    expect(r?.permission).toBe("deny");
  });

  it("never blocks when it can't help: other tools, unknown input, no daemon, prompts", async () => {
    const { berlin } = await setup("mode: block\n");
    const other = await cursorHook("pre-tool-use", {
      ...common(berlin.dir, "preToolUse"),
      tool_name: "Shell",
      tool_input: { command: "ls" },
    });
    expect(other).toEqual({ permission: "allow" });
    const unknown = await cursorHook("pre-tool-use", {
      ...common(berlin.dir, "preToolUse"),
      tool_name: "Write",
      tool_input: { file: 1 },
    });
    expect(unknown).toEqual({ permission: "allow" });
    const elsewhere = makeRepo({ "a.ts": "export const a = 1;\n" });
    repos.push(elsewhere);
    const noDaemon = await cursorHook("pre-tool-use", {
      ...common(elsewhere.dir, "preToolUse"),
      ...write(elsewhere.dir, "x"),
    });
    expect(noDaemon).toEqual({ permission: "allow" });
    const prompt = await cursorHook("user-prompt-submit", {
      ...common(berlin.dir, "beforeSubmitPrompt"),
      prompt: "rename login",
      attachments: [],
    });
    expect(prompt).toEqual({ continue: true });
    let out = "";
    await runHook(["--agent", "windsurf", "pre-tool-use"], {
      stdin: async () => "{}",
      write: (s) => (out += s),
      spawn: false,
    });
    expect(out).toBe("");
  });
});
