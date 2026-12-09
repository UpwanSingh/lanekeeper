import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import {
  gitCommonDir,
  gitVersion,
  MIN_GIT_VERSION,
  parseClaimTarget,
  repoLocation,
  repoRoot,
} from "@lanekeeper/analysis";
import {
  callDaemon,
  DAEMON_ALREADY_RUNNING_EXIT,
  DaemonUnavailable,
  daemonPaths,
  daemonSocket,
  type IpcResultOf,
  readLink,
  rotatingLog,
  type StatusResult,
  spawnDaemonProcess,
  startDaemon,
  stopDaemon,
} from "@lanekeeper/daemon";
import { clashForAgent } from "@lanekeeper/hooks/messages";
import { PlanInputError, parseTasks, planLanes } from "@lanekeeper/planner";
import {
  AgentKindSchema,
  claimTargetText,
  type IpcMethod,
  type IpcParamsOf,
  lanePlanText,
  parseDuration,
  REPAIR_OUTCOME_TEXT,
  repairPrompt,
  type Task,
  TRIAGE_REASON_TEXT,
  TRIAGE_TIER_MEANS,
  TRIAGE_TIER_TEXT,
} from "@lanekeeper/protocol";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { ago, c, clashLine, print, printJson, ruleLabel, severityLabel, table, until } from "./output.ts";
import { REPO } from "./project.ts";
import { initRepo, uninstallRepo } from "./setup.ts";
import { teamCommands, teamSetup } from "./team.ts";
import { telemetryUrl } from "./telemetry.ts";

/** From package.json, which Changesets bumps on every release; the bundle and binaries inline it. */
export const VERSION = pkg.version;

export interface OptionDef {
  name: string;
  short?: string;
  type: "boolean" | "string";
  description: string;
}

export interface Ctx {
  cwd: string;
  json: boolean;
  positionals: string[];
  values: Record<string, string | boolean | undefined>;
}

export interface CommandDef {
  /** Command path, e.g. "daemon start". */
  name: string;
  usage: string;
  summary: string;
  group: "Lanes and clashes" | "Daemon" | "Setup" | "Team (v1)" | "Enterprise (v2)";
  options?: OptionDef[];
  run(ctx: Ctx): Promise<number>;
}

/** Exit codes: 0 ok / no high clashes, 1 high clashes or refused, 2 usage or runtime error. */
export const EXIT = { ok: 0, clashes: 1, error: 2 } as const;

export const JSON_OPTION: OptionDef = {
  name: "json",
  type: "boolean",
  description: "Print machine-readable JSON.",
};

function rpc<M extends IpcMethod>(ctx: Ctx, method: M, params: IpcParamsOf<M>): Promise<IpcResultOf<M>> {
  // Generous deadline: the first call in a large repository waits for the initial index.
  return callDaemon(ctx.cwd, method, params, { timeoutMs: 120_000, spawn: spawnDaemonProcess });
}

// ---------------------------------------------------------------------------------------------------------
// Lanes and clashes

/**
 * Agents run lk too, so a clash is shown in Lanekeeper's own sentences (as hooks and MCP show it): lane names,
 * paths and claim globs from other machines appear only as inline code, never as the rules' interpolated text.
 */
export function safeStatus(s: StatusResult): StatusResult {
  const labels = Object.fromEntries(
    [...s.lanes, ...s.remoteLanes, ...(s.pushedBranches ?? [])].map((l) => [l.id, l.label]),
  );
  return { ...s, clashes: s.clashes.map((x) => clashForAgent(x, labels)) };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export function renderStatus(s: StatusResult): string {
  const out: string[] = [];
  out.push(`${c.bold("Lanekeeper")}  base ${s.base} (${s.baseCommit.slice(0, 7)})  mode ${s.mode}`);
  if (s.configError) out.push(c.yellow(`  config: ${s.configError} — using defaults`));
  out.push("", c.bold("LANES"));
  out.push(
    table(
      ["lane", "branch", "agents", "last activity", "changes"],
      s.lanes.map((l) => [
        l.label,
        l.branch ?? "(detached)",
        l.agents.length ? l.agents.map((a) => a.kind).join(", ") : c.dim("none"),
        ago(l.lastActivityAt),
        l.changedFiles
          ? `${plural(l.changedSymbols, "symbol")}, ${plural(l.changedFiles, "file")}`
          : c.dim("clean"),
      ]),
    ),
  );
  if (s.remoteLanes.length) {
    out.push("", c.bold("OTHER MACHINES"));
    out.push(
      table(
        ["lane", "branch", "agents", "status", "changes"],
        s.remoteLanes.map((l) => [
          l.label,
          l.branch ?? "(detached)",
          l.agents.length ? l.agents.map((a) => a.kind).join(", ") : c.dim("none"),
          l.status,
          l.changedFiles
            ? `${plural(l.changedSymbols, "symbol")}, ${plural(l.changedFiles, "file")}`
            : c.dim("clean"),
        ]),
      ),
    );
  }
  const pushed = s.pushedBranches ?? [];
  if (pushed.length) {
    out.push("", c.bold("PUSHED BRANCHES"));
    out.push(
      table(
        ["branch", "by", "last commit"],
        pushed.map((p) => [p.ref, p.author, ago(p.at)]),
      ),
    );
    // Pushed work is what git already fetched; Team sync is what's on teammates' machines now (ADR 0036).
    if (!s.syncEnabled)
      out.push(
        c.dim(
          "  Compared with pushed work only. Team sync shows teammates' lanes while their agents write, before they push: https://lanekeeper.dev/docs/team-sync",
        ),
      );
  }
  const open = s.clashes.filter((x) => x.state === "open");
  const counts = (["high", "warn", "info"] as const).map(
    (sev) => [sev, open.filter((x) => x.severity === sev).length] as const,
  );
  out.push(
    "",
    `${c.bold("CLASHES")}  ${
      counts
        .filter(([, n]) => n)
        .map(([sev, n]) => `${n} ${sev}`)
        .join(" · ") || c.green("none")
    }`,
  );
  for (const clash of open) out.push(clashLine(clash));
  if (s.claims.length) {
    const label = (id: string) =>
      s.lanes.find((l) => l.id === id)?.label ?? s.remoteLanes.find((l) => l.id === id)?.label ?? id;
    out.push("", c.bold("CLAIMS"));
    out.push(
      table(
        ["lane", "target", "mode", "intent", "expires", "id"],
        s.claims.map((cl) => [
          label(cl.laneId),
          claimTargetText(cl.target),
          cl.mode,
          `"${cl.intent}"`,
          `in ${until(cl.expiresAt)}`,
          cl.id,
        ]),
      ),
    );
  }
  return out.join("\n");
}

const status: CommandDef = {
  name: "status",
  usage: "lk status [--json] [--watch]",
  summary: "Lanes, agents, open clashes grouped by severity, and active claims.",
  group: "Lanes and clashes",
  options: [
    JSON_OPTION,
    {
      name: "watch",
      short: "w",
      type: "boolean",
      description: "Redraw every two seconds until interrupted.",
    },
  ],
  async run(ctx) {
    const once = async () => safeStatus(await rpc(ctx, "status", { cwd: ctx.cwd }));
    if (ctx.json) {
      printJson(await once());
      return EXIT.ok;
    }
    if (!ctx.values.watch) {
      print(renderStatus(await once()));
      return EXIT.ok;
    }
    for (;;) {
      const text = renderStatus(await once());
      process.stdout.write(`\x1b[2J\x1b[H${text}\n\n${c.dim("Watching — Ctrl-C to stop")}\n`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  },
};

const check: CommandDef = {
  name: "check",
  usage: "lk check [path] [--json]",
  summary:
    "Analyze every lane now. Exit 0 = no high clashes, 1 = high clashes, 2 = error. For scripts and pre-commit.",
  group: "Lanes and clashes",
  options: [JSON_OPTION],
  async run(ctx) {
    const s = safeStatus(await rpc(ctx, "status", { cwd: ctx.cwd, refresh: true }));
    // Clash files are relative to the worktree root; the argument is relative to where lk runs.
    const arg = ctx.positionals[0];
    const filter = arg
      ? relative(await repoRoot(ctx.cwd), resolve(ctx.cwd, arg))
          .split(sep)
          .join("/")
      : undefined;
    const relevant = s.clashes.filter(
      (x) =>
        x.state === "open" &&
        (!filter || x.files.some((f) => f === filter || f.startsWith(`${filter.replace(/\/$/, "")}/`))),
    );
    if (ctx.json) printJson(relevant);
    else if (relevant.length === 0) print(c.green("No clashes."));
    else for (const clash of relevant) print(clashLine(clash));
    return relevant.some((x) => x.severity === "high") ? EXIT.clashes : EXIT.ok;
  },
};

const claim: CommandDef = {
  name: "claim",
  usage: 'lk claim <symbol|glob> -m "<intent>" [--exclusive] [--ttl 30m]',
  summary:
    "Reserve code for the current lane so other agents steer around it. Symbols are written file#name.",
  group: "Lanes and clashes",
  options: [
    {
      name: "message",
      short: "m",
      type: "string",
      description: "What you are doing (shown to other agents).",
    },
    {
      name: "exclusive",
      type: "boolean",
      description: "Refuse overlapping exclusive claims; other lanes' edits become high clashes.",
    },
    {
      name: "ttl",
      type: "string",
      description: "How long the claim lasts, e.g. 30m or 2h (default: claims.defaultTtl, 30m).",
    },
    JSON_OPTION,
  ],
  async run(ctx) {
    const raw = ctx.positionals[0];
    const intent = ctx.values.message;
    if (!raw || typeof intent !== "string") {
      process.stderr.write(`usage: ${claim.usage}\n`);
      return EXIT.error;
    }
    const ttl =
      typeof ctx.values.ttl === "string"
        ? Math.max(1, Math.round(parseDuration(ctx.values.ttl) / 60_000))
        : undefined;
    const result = await rpc(ctx, "claim", {
      cwd: ctx.cwd,
      target: parseClaimTarget(raw),
      intent,
      mode: ctx.values.exclusive ? "exclusive" : "soft",
      ...(ttl ? { ttlMinutes: ttl } : {}),
    });
    if (ctx.json) printJson(result);
    else if (result.ok)
      print(
        `Claimed ${raw} (${result.claim.mode}, id ${result.claim.id}) until ${new Date(result.claim.expiresAt).toLocaleTimeString()}.`,
      );
    else if ("reason" in result) {
      print(c.red(`Refused by the team room: ${result.reason}`));
      return EXIT.error;
    } else
      print(
        c.red(
          `Refused: lane ${result.conflict.laneLabel} holds ${claimTargetText(result.conflict.claim.target)} exclusively for "${result.conflict.claim.intent}".`,
        ),
      );
    return result.ok ? EXIT.ok : EXIT.clashes;
  },
};

const release: CommandDef = {
  name: "release",
  usage: "lk release [claimId | --all]",
  summary: "Release one claim, or every claim of the current lane.",
  group: "Lanes and clashes",
  options: [{ name: "all", type: "boolean", description: "Release all claims held by this lane." }],
  async run(ctx) {
    const claimId = ctx.positionals[0];
    if (!claimId && !ctx.values.all) {
      process.stderr.write(`usage: ${release.usage}\n`);
      return EXIT.error;
    }
    const r = await rpc(ctx, "release", { cwd: ctx.cwd, ...(claimId ? { claimId } : { all: true }) });
    print(`Released ${plural(r.released, "claim")}.`);
    return EXIT.ok;
  },
};

const clashes: CommandDef = {
  name: "clashes",
  usage: "lk clashes [--all] [--json]",
  summary: "List open clashes (--all includes acknowledged and suppressed ones).",
  group: "Lanes and clashes",
  options: [
    { name: "all", type: "boolean", description: "Include acknowledged and suppressed clashes." },
    JSON_OPTION,
  ],
  async run(ctx) {
    const result = await rpc(ctx, "clashes", { all: ctx.values.all === true });
    const list = result.clashes.map((x) => clashForAgent(x, result.labels));
    if (ctx.json) printJson(list);
    else if (list.length === 0) print(c.green("No open clashes."));
    else
      for (const clash of list)
        print(`${clashLine(clash)}${clash.state === "open" ? "" : c.dim(` (${clash.state})`)}`);
    return EXIT.ok;
  },
};

function stateCommand(name: "ack" | "suppress", summary: string): CommandDef {
  return {
    name,
    usage: `lk ${name} <clashId>`,
    summary,
    group: "Lanes and clashes",
    async run(ctx) {
      const id = ctx.positionals[0];
      if (!id) {
        process.stderr.write(`usage: lk ${name} <clashId>\n`);
        return EXIT.error;
      }
      const r = await rpc(ctx, name, { clashId: id });
      if (!r.ok) {
        process.stderr.write(`No clash matches "${id}" (use an id or a unique prefix from lk clashes).\n`);
        return EXIT.error;
      }
      print(
        name === "ack"
          ? `Acknowledged ${id}. It stays quiet until either lane changes the code again.`
          : `Suppressed ${id}.`,
      );
      return EXIT.ok;
    },
  };
}

const plan: CommandDef = {
  name: "plan",
  usage: "lk plan [<tasks.md> [--claim <taskId>]] [--json]",
  summary:
    "Without a file: the suggested merge order for the local lanes. With a task list: what each task will change, which tasks can run in parallel, and what each lane claims, before agents start.",
  group: "Lanes and clashes",
  options: [
    {
      name: "claim",
      type: "string",
      description:
        "With a task list, run inside a task's lane: write that task's planned claims for this lane.",
    },
    JSON_OPTION,
  ],
  async run(ctx) {
    const file = ctx.positionals[0];
    if (file) return planTasks(ctx, file);
    const p = await rpc(ctx, "mergePlan", {});
    if (ctx.json) {
      printJson(p);
      return EXIT.ok;
    }
    if (p.order.length === 0) {
      print("No lane has changes yet.");
      return EXIT.ok;
    }
    print(c.bold("Merge order"));
    for (const [i, id] of p.order.entries()) print(`  ${i + 1}. ${p.labels[id] ?? id}`);
    if (p.edges.length) {
      print(`\n${c.bold("Why")}`);
      for (const e of p.edges)
        print(`  ${p.labels[e.before] ?? e.before} before ${p.labels[e.after] ?? e.after}: ${e.reason}`);
    }
    for (const note of p.notes) print(c.yellow(`  ${note}`));
    return EXIT.ok;
  },
};

const triageCommand: CommandDef = {
  name: "triage",
  usage: "lk triage [--json]",
  summary: "This lane's blast radius: what it changes that others can feel, and how much review it needs.",
  group: "Lanes and clashes",
  options: [JSON_OPTION],
  async run(ctx) {
    const report = await rpc(ctx, "triage", { cwd: ctx.cwd });
    if (!report) {
      process.stderr.write("Not inside a lane of a repository Lanekeeper watches.\n");
      return EXIT.error;
    }
    if (ctx.json) {
      printJson(report);
      return EXIT.ok;
    }
    const { labels } = await rpc(ctx, "clashes", { cwd: ctx.cwd });
    print(`${c.bold(`Blast radius: ${TRIAGE_TIER_TEXT[report.tier]}`)}  ${TRIAGE_TIER_MEANS[report.tier]}`);
    for (const r of report.reasons) {
      const about = r.symbolId ?? r.detail;
      // A reason followed by its symbol or detail drops its full stop, as the Action comment and dashboard do.
      const text = TRIAGE_REASON_TEXT[r.code];
      print(`  - ${about ? `${text.replace(/\.$/, "")}: ${about}` : text}`);
    }
    if (report.apiChanges.length) print(`\n${c.bold("API changes")}`);
    for (const a of report.apiChanges) {
      print(
        `  ${a.symbolId} (${a.changeType.replace("_", " ")}): ${a.usersUpdatedHere} updated here, ${a.usersElsewhereTotal} elsewhere`,
      );
      for (const u of a.usersElsewhere.slice(0, 5))
        print(
          c.dim(
            `    ${u.where === "base" ? "main" : (labels[u.laneId ?? ""] ?? u.laneId)}: ${u.file}:${u.line}`,
          ),
        );
      if (a.usersElsewhereTotal > 5) print(c.dim(`    and ${a.usersElsewhereTotal - 5} more`));
    }
    return EXIT.ok;
  },
};

/**
 * `lk plan <tasks.md>`: the lane planner (PLAN-V3 F4). Predicts what each task changes from what it names, plans waves,
 * and with `--claim <taskId>` writes that task's planned claims for the lane the command runs in.
 */
async function planTasks(ctx: Ctx, file: string): Promise<number> {
  {
    let tasks: Task[];
    try {
      tasks = parseTasks(readFileSync(resolve(ctx.cwd, file), "utf8"));
    } catch (err) {
      const message =
        err instanceof PlanInputError
          ? err.message
          : `Can't read ${file}: ${err instanceof Error ? err.message : String(err)}`;
      process.stderr.write(`${message}\n`);
      return EXIT.error;
    }
    // The prediction runs on the daemon's index of the base branch; it plans afresh each time, so the claims written
    // below always come from the current code.
    const plan = await planLanes(tasks, {
      symbols: (q) => rpc(ctx, "symbols", { cwd: ctx.cwd, ...q }),
      coChanges: (paths) => rpc(ctx, "coChanges", { cwd: ctx.cwd, paths }),
    });
    const taskId = typeof ctx.values.claim === "string" ? ctx.values.claim : undefined;
    if (!taskId) {
      if (ctx.json) printJson(plan);
      else print(lanePlanText(plan));
      return EXIT.ok;
    }
    // Claims belong to a lane: this one, the worktree the command runs in.
    const task = plan.tasks.find((t) => t.id === taskId);
    if (!task) {
      process.stderr.write(`No task "${taskId}" in ${file}: ${plan.tasks.map((t) => t.id).join(", ")}.\n`);
      return EXIT.error;
    }
    const results = [];
    for (const c of task.claims)
      results.push({
        target: c.target,
        mode: c.mode,
        result: await rpc(ctx, "claim", { cwd: ctx.cwd, target: c.target, intent: task.title, mode: c.mode }),
      });
    if (ctx.json) printJson({ task: task.id, claims: results });
    else if (results.length === 0)
      print(`${task.id} has nothing to claim: the plan predicts no symbol or file for it from its text.`);
    else
      for (const r of results) {
        const what = r.target.type === "symbol" ? r.target.symbolId : r.target.glob;
        print(
          r.result.ok
            ? `Claimed ${what} (${r.mode}) for ${task.id}.`
            : "conflict" in r.result
              ? `Not claimed: ${what} is claimed by lane ${r.result.conflict.laneLabel}.`
              : `Not claimed: ${what}: ${r.result.reason}`,
        );
      }
    return results.every((r) => r.result.ok) ? EXIT.ok : EXIT.clashes;
  }
}

/** `--check --build` runs the project's build and tests, each up to the daemon's 20 minutes. */
const REPAIR_BUILD_TIMEOUT_MS = 45 * 60_000;

const repairCommand: CommandDef = {
  name: "repair",
  usage: "lk repair [clashId] [--check] [--build] [--json]",
  summary:
    "The exact fix this lane's agent needs for a clash it has to adapt to, and the check that confirms it.",
  group: "Lanes and clashes",
  options: [
    {
      name: "check",
      type: "boolean",
      description: "Re-check the lane after a fix: is the clash gone, with nothing new?",
    },
    {
      name: "build",
      type: "boolean",
      description: "With --check, also run the config's build and test commands.",
    },
    JSON_OPTION,
  ],
  async run(ctx) {
    const clashId = ctx.positionals[0];
    if (ctx.values.check) {
      if (!clashId) {
        process.stderr.write("Usage: lk repair <clashId> --check [--build]\n");
        return EXIT.error;
      }
      const build = Boolean(ctx.values.build);
      const outcome = await callDaemon(
        ctx.cwd,
        "repairCheck",
        { cwd: ctx.cwd, clashId, build },
        { timeoutMs: build ? REPAIR_BUILD_TIMEOUT_MS : 120_000, spawn: spawnDaemonProcess },
      );
      if (ctx.json) printJson(outcome);
      else {
        const details = [
          ...(outcome.clashes?.length ? [`new clashes: ${outcome.clashes.join(", ")}`] : []),
          ...(outcome.step
            ? [`${outcome.step}${outcome.exitCode !== undefined ? ` exited ${outcome.exitCode}` : ""}`]
            : []),
        ];
        print(`${REPAIR_OUTCOME_TEXT[outcome.outcome]}${details.length ? ` (${details.join("; ")})` : ""}.`);
      }
      return outcome.outcome === "resolved" ? EXIT.ok : EXIT.clashes;
    }
    const { briefs } = await rpc(ctx, "repair", { cwd: ctx.cwd, ...(clashId ? { clashId } : {}) });
    if (ctx.json) printJson({ briefs });
    else if (briefs.length === 0) print("Nothing to repair: no clash breaks this lane's uses.");
    else print(briefs.map((b) => repairPrompt(b)).join("\n\n---\n\n"));
    return EXIT.ok;
  },
};

const explain: CommandDef = {
  name: "explain",
  usage: "lk explain <clashId> [--json]",
  summary: "Everything about one clash: both lanes, symbols, files and lines, and what to do.",
  group: "Lanes and clashes",
  options: [JSON_OPTION],
  async run(ctx) {
    const id = ctx.positionals[0] ?? "";
    const found = id ? await rpc(ctx, "explain", { clashId: id }) : null;
    const clash = found
      ? {
          ...clashForAgent(
            found,
            Object.fromEntries(found.lanes.map((l, i) => [l, found.laneLabels[i] ?? l])),
          ),
          laneLabels: found.laneLabels,
        }
      : null;
    if (!clash) {
      process.stderr.write(`No single clash matches "${id}".\n`);
      return EXIT.error;
    }
    if (ctx.json) {
      printJson(clash);
      return EXIT.ok;
    }
    const label = (laneId: string) => clash.laneLabels[clash.lanes.indexOf(laneId)] ?? laneId;
    print(
      `${severityLabel(clash.severity)}  ${c.bold(ruleLabel(clash.rule))}  ${c.dim(`${clash.id} · confidence ${clash.confidence} · ${clash.state}`)}`,
    );
    print(`\n${clash.summary}\n\n${clash.detail}`);
    print(`\nLanes: ${clash.lanes.map(label).join(" and ")}`);
    if (clash.symbols.length) print(`Symbols: ${clash.symbols.join(", ")}`);
    for (const loc of clash.locations ?? [])
      print(`  ${label(loc.laneId)}: ${loc.file}${loc.line ? `:${loc.line}` : ""}`);
    if (!clash.locations?.length && clash.files.length) print(`Files: ${clash.files.join(", ")}`);
    print(`\n${c.bold("Suggestion")}: ${clash.suggestion}`);
    print(c.dim(`First seen ${ago(clash.firstSeenAt)}, last seen ${ago(clash.lastSeenAt)}.`));
    return EXIT.ok;
  },
};

// ---------------------------------------------------------------------------------------------------------
// Daemon

async function repoPaths(cwd: string) {
  const [root, common] = await Promise.all([repoRoot(cwd), gitCommonDir(cwd)]);
  return { root, ...daemonPaths(common) };
}

const daemonRun: CommandDef = {
  name: "daemon run",
  usage: "lk daemon run [--repo <path>]",
  summary: "Run the daemon in the foreground (normally started automatically).",
  group: "Daemon",
  options: [
    { name: "repo", type: "string", description: "Repository root (defaults to the current directory)." },
  ],
  async run(ctx) {
    const root = await repoRoot(typeof ctx.values.repo === "string" ? ctx.values.repo : ctx.cwd);
    let daemon: Awaited<ReturnType<typeof startDaemon>>;
    try {
      daemon = await startDaemon({ repoRoot: root, machineId: machineId(), clientVersion: VERSION });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`${message}\n`);
      // Another daemon won a start at the same moment: not a failure, and the caller waits for that one.
      if (/already running/.test(message)) return DAEMON_ALREADY_RUNNING_EXIT;
      // A detached daemon has no terminal: leave the reason where `lk daemon logs` finds it.
      rotatingLog(daemonPaths(await gitCommonDir(root)).logFile)(`start-up failed: ${message}`);
      return EXIT.error;
    }
    const stop = () => void daemon.close();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    await daemon.closed;
    return EXIT.ok;
  },
};

const daemonStart: CommandDef = {
  name: "daemon start",
  usage: "lk daemon start",
  summary: "Start the daemon for this repository in the background.",
  group: "Daemon",
  async run(ctx) {
    const r = await rpc(ctx, "ping", {});
    print(`Daemon running (pid ${r.pid}).`);
    return EXIT.ok;
  },
};

const daemonStop: CommandDef = {
  name: "daemon stop",
  usage: "lk daemon stop",
  summary: "Stop the daemon for this repository.",
  group: "Daemon",
  async run(ctx) {
    print((await stopDaemon(ctx.cwd)) ? "Daemon stopped." : "Daemon not running.");
    return EXIT.ok;
  },
};

const daemonStatus: CommandDef = {
  name: "daemon status",
  usage: "lk daemon status",
  summary: "Whether the daemon is running, its pid and socket.",
  group: "Daemon",
  async run(ctx) {
    const paths = await repoPaths(ctx.cwd);
    try {
      const r = await callDaemon(ctx.cwd, "ping", {}, { timeoutMs: 1000 });
      print(`Daemon running, pid ${r.pid}, socket ${daemonSocket(paths)}`);
    } catch (err) {
      if (!(err instanceof DaemonUnavailable)) throw err;
      print("Daemon not running.");
    }
    return EXIT.ok;
  },
};

const daemonLogs: CommandDef = {
  name: "daemon logs",
  usage: "lk daemon logs",
  summary: "Print the last 200 lines of the daemon log.",
  group: "Daemon",
  async run(ctx) {
    const { logFile } = await repoPaths(ctx.cwd);
    if (!existsSync(logFile)) {
      print("No daemon log yet.");
      return EXIT.ok;
    }
    print(readFileSync(logFile, "utf8").trimEnd().split("\n").slice(-200).join("\n"));
    return EXIT.ok;
  },
};

// ---------------------------------------------------------------------------------------------------------
// Setup

/** `~/.lanekeeper`, created user-only. */
export function globalDir(): string {
  const dir = process.env.LANEKEEPER_HOME ?? join(homedir(), ".lanekeeper");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function machineId(): string {
  const file = join(globalDir(), "machine-id");
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  const id = crypto.randomUUID();
  writeFileSync(file, `${id}\n`, { mode: 0o600 });
  return id;
}

const GlobalSettingsSchema = z.looseObject({ telemetry: z.boolean().optional() });
type GlobalSettings = z.infer<typeof GlobalSettingsSchema>;

function readSettings(): GlobalSettings {
  const file = join(globalDir(), "settings.json");
  if (!existsSync(file)) return {};
  try {
    return GlobalSettingsSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch (err) {
    process.stderr.write(`lanekeeper: ignoring unreadable ${file}: ${String(err)}\n`);
    return {};
  }
}

/** Usage stats go out only after `lk telemetry on`, and never when DO_NOT_TRACK=1. */
export function telemetryEnabled(): boolean {
  return process.env.DO_NOT_TRACK !== "1" && readSettings().telemetry === true;
}

const doctor: CommandDef = {
  name: "doctor",
  usage: "lk doctor [--json]",
  summary: "Check git version, Node version, daemon health, config, permissions and integrations.",
  group: "Setup",
  options: [JSON_OPTION],
  async run(ctx) {
    const checks: { name: string; ok: boolean; detail: string }[] = [];
    const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
    const v = await gitVersion(ctx.cwd).catch(() => null);
    add(
      `git ≥ ${MIN_GIT_VERSION.major}.${MIN_GIT_VERSION.minor}`,
      !!v && v.major * 100 + v.minor >= MIN_GIT_VERSION.major * 100 + MIN_GIT_VERSION.minor,
      v?.raw ?? "git not found",
    );
    const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
    add("Node ≥ 22.13", major > 22 || (major === 22 && minor >= 13), `node ${process.versions.node}`);
    let paths: Awaited<ReturnType<typeof repoPaths>> | null = null;
    try {
      paths = await repoPaths(ctx.cwd);
      add("git repository", true, paths.root);
    } catch {
      add("git repository", false, "run lk inside a git repository");
    }
    if (paths) {
      try {
        const s = await rpc(ctx, "status", {});
        add("daemon", true, `${s.lanes.length} lanes, base ${s.base}`);
        add("config", !s.configError, s.configError ?? ".lanekeeper/config.yml valid (or defaults)");
      } catch (err) {
        add("daemon", false, err instanceof Error ? err.message : String(err));
      }
      const mode = existsSync(paths.stateDir) ? statSync(paths.stateDir).mode & 0o777 : 0o700;
      add(
        "state dir permissions",
        process.platform === "win32" || mode === 0o700,
        `${paths.stateDir} (${mode.toString(8)})`,
      );
      const settings = join(paths.root, ".claude", "settings.json");
      const hooked = existsSync(settings) && readFileSync(settings, "utf8").includes("lanekeeper hook");
      add(
        "Claude Code hooks",
        hooked,
        hooked
          ? ".claude/settings.json"
          : "not in .claude/settings.json (lk init adds them; fine if you use the plugin)",
      );
    }
    add("team sync", true, "off (local only)");
    add(
      "telemetry",
      true,
      !readSettings().telemetry
        ? "off"
        : telemetryUrl()
          ? "on (anonymous)"
          : "on, but no server is configured",
    );
    if (ctx.json) printJson(checks);
    else
      for (const ch of checks)
        print(`  ${ch.ok ? c.green("✓") : c.red("✗")} ${ch.name.padEnd(22)} ${c.dim(ch.detail)}`);
    return checks.every((ch) => ch.ok || ch.name === "Claude Code hooks") ? EXIT.ok : EXIT.clashes;
  },
};

const telemetry: CommandDef = {
  name: "telemetry",
  usage: "lk telemetry on|off|status",
  summary:
    "Anonymous usage stats: command name, duration, exit code, version, OS (never paths, symbols, arguments or code). Off by default; DO_NOT_TRACK=1 always wins.",
  group: "Setup",
  async run(ctx) {
    const arg = ctx.positionals[0] ?? "status";
    const settings = readSettings();
    if (arg === "on" || arg === "off") {
      settings.telemetry = arg === "on";
      writeFileSync(join(globalDir(), "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, {
        mode: 0o600,
      });
    } else if (arg !== "status") {
      process.stderr.write("usage: lk telemetry on|off|status\n");
      return EXIT.error;
    }
    print(`Telemetry is ${settings.telemetry ? "on" : "off"}.`);
    if (settings.telemetry && !telemetryUrl())
      print(
        "No telemetry server is configured (there is no hosted one yet), so nothing is sent. Set LANEKEEPER_TELEMETRY_URL to send events to your own.",
      );
    return EXIT.ok;
  },
};

const init: CommandDef = {
  name: "init",
  usage: "lk init [--yes] [--plugin] [--ci] [--team [--org <org>]] [--json]",
  summary:
    "Set up this repository: config, Claude Code hooks, MCP for Claude/Cursor/Codex, agent instructions. Safe to re-run.",
  group: "Setup",
  options: [
    {
      name: "yes",
      short: "y",
      type: "boolean",
      description: "Don't ask; apply everything (init never overwrites your content).",
    },
    {
      name: "plugin",
      type: "boolean",
      description: "Use the Claude Code plugin instead of project hooks and the CLAUDE.md section.",
    },
    {
      name: "ci",
      type: "boolean",
      description: "Also add .github/workflows/lanekeeper.yml (the Lanekeeper GitHub Action).",
    },
    {
      name: "team",
      type: "boolean",
      description:
        "Then join your team in one step: sign in if needed, pick or create the team (a new one starts the Team trial), link this repository and show the dashboard.",
    },
    {
      name: "org",
      type: "string",
      description: "With --team: the team to link to (needed when you're in more than one).",
    },
    JSON_OPTION,
  ],
  async run(ctx) {
    if (ctx.values.team && ctx.json) {
      process.stderr.write("lk init --team prints its steps as text; run it without --json.\n");
      return EXIT.error;
    }
    const { root, commonDir } = await repoLocation(ctx.cwd);
    const link = readLink(commonDir);
    const report = initRepo(root, commonDir, {
      plugin: ctx.values.plugin === true,
      ci: ctx.values.ci === true,
      ...(link ? { cloud: { apiUrl: link.apiUrl, org: link.org } } : {}),
    });
    if (ctx.json) {
      printJson(report);
      return EXIT.ok;
    }
    for (const r of report) print(`  ${r.action.padEnd(9)} ${r.path}${r.note ? c.dim(` (${r.note})`) : ""}`);
    if (ctx.values.plugin)
      print(
        `\nClaude Code: install the plugin in a session:\n  /plugin marketplace add ${REPO}\n  /plugin install lanekeeper@lanekeeper`,
      );
    print(
      '\nCodex reads AGENTS.md, and runs the hooks in .codex/hooks.json once you trust them: open Codex here and run /hooks. For its MCP server, add to ~/.codex/config.toml:\n  [mcp_servers.lanekeeper]\n  command = "lanekeeper"\n  args = ["mcp", "--agent", "codex"]',
    );
    if (ctx.values.team) {
      print("");
      return teamSetup(ctx, VERSION);
    }
    print("\nNext: lk status");
    return EXIT.ok;
  },
};

const uninstall: CommandDef = {
  name: "uninstall",
  usage: "lk uninstall [--json]",
  summary: "Remove everything lk init added and restore the files it changed, byte for byte.",
  group: "Setup",
  options: [JSON_OPTION],
  async run(ctx) {
    const { root, commonDir } = await repoLocation(ctx.cwd);
    const report = uninstallRepo(root, commonDir);
    if (ctx.json) printJson(report);
    else if (report.length === 0) print("Nothing to remove.");
    else for (const r of report) print(`  ${r.action.padEnd(9)} ${r.path}`);
    return EXIT.ok;
  },
};

const mcp: CommandDef = {
  name: "mcp",
  usage: "lk mcp [--agent <kind>]",
  summary: "Run the Lanekeeper MCP server on stdio (for Cursor, Codex and other MCP clients).",
  group: "Setup",
  options: [
    {
      name: "agent",
      type: "string",
      description:
        "The agent using this server (e.g. codex), so its lane names it and agent policy rules apply.",
    },
  ],
  async run(ctx) {
    const agent = ctx.values.agent === undefined ? undefined : AgentKindSchema.safeParse(ctx.values.agent);
    if (agent && !agent.success) {
      process.stderr.write(
        `lk mcp: unknown agent "${String(ctx.values.agent)}" (${AgentKindSchema.options.join(", ")})\n`,
      );
      return EXIT.error;
    }
    const { runMcpServer } = await import("@lanekeeper/mcp");
    await runMcpServer({ cwd: ctx.cwd, version: VERSION, ...(agent ? { agentKind: agent.data } : {}) });
    return EXIT.ok;
  },
};

const policy: CommandDef = {
  name: "policy test",
  usage: "lk policy test [file] [--agent <kind>] [--json]",
  summary:
    "Check the policy in force (your organization's rules, then .lanekeeper/policy.yml): list the rules and any error, and, with a file, what an edit to it would trigger now.",
  group: "Enterprise (v2)",
  options: [
    { name: "agent", type: "string", description: "Evaluate as this agent kind (e.g. claude-code, human)." },
    JSON_OPTION,
  ],
  async run(ctx) {
    const arg = ctx.positionals[0];
    const file = arg
      ? relative(await repoRoot(ctx.cwd), resolve(ctx.cwd, arg))
          .split(sep)
          .join("/")
      : undefined;
    const r = await rpc(ctx, "policyTest", {
      cwd: ctx.cwd,
      ...(file ? { file } : {}),
      ...(ctx.values.agent ? { agentKind: ctx.values.agent as never } : {}),
    });
    if (ctx.json) {
      printJson(r);
      return r.decisions?.some((d) => d.effect === "deny") ? EXIT.clashes : EXIT.ok;
    }
    if (r.error) print(c.red(`policy.yml has an error and is not enforced: ${r.error}`));
    if (r.orgError)
      print(c.red(`Your organization's policy has an error and is not enforced: ${r.orgError}`));
    print(
      r.rules.length
        ? `${r.rules.length} ${r.rules.length === 1 ? "rule" : "rules"}: ${r.rules
            .map((x) => (x.from === "org" ? `${x.id} (organization)` : x.id))
            .join(", ")}`
        : "No policy rules.",
    );
    if (r.ci.requireCombinedCheck)
      print(c.dim(`CI: a combined check is required (${r.ci.rules.join(", ")}).`));
    if (!file) return EXIT.ok;
    if (r.decisions && r.decisions.length === 0) print(c.green(`An edit to ${file} is allowed by policy.`));
    for (const d of r.decisions ?? [])
      print(`${d.effect === "deny" ? c.red("deny") : c.yellow("warn")} ${c.dim(d.ruleId)}: ${d.message}`);
    return r.decisions?.some((d) => d.effect === "deny") ? EXIT.clashes : EXIT.ok;
  },
};

const usage: CommandDef = {
  name: "usage",
  usage: "lk usage [--by model|agent|lane|day|session] [--json]",
  summary: "Estimated agent token cost from Claude Code transcripts (PLAN.md §25). Estimates, not a bill.",
  group: "Enterprise (v2)",
  options: [
    { name: "by", type: "string", description: "Group by model (default), agent, lane, day or session." },
    JSON_OPTION,
  ],
  async run(ctx) {
    const by = typeof ctx.values.by === "string" ? ctx.values.by : undefined;
    if (by !== undefined && !["model", "agent", "lane", "day", "session"].includes(by)) {
      process.stderr.write("usage: lk usage [--by model|agent|lane|day|session]\n");
      return EXIT.error;
    }
    const r = await rpc(ctx, "usage", { cwd: ctx.cwd, ...(by ? { by: by as never } : {}) });
    if (ctx.json) {
      printJson(r);
      return EXIT.ok;
    }
    if (r.rows.length === 0) {
      print("No agent usage recorded yet. Usage is read from Claude Code transcripts when a session stops.");
      return EXIT.ok;
    }
    const usd = (n: number) => `$${n.toFixed(2)}`;
    const tok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
    print(
      table(
        [r.by, "input", "output", "cache r/w", "est. cost"],
        r.rows.map((row) => [
          row.key,
          tok(row.inputTokens),
          tok(row.outputTokens),
          `${tok(row.cacheRead)}/${tok(row.cacheWrite)}`,
          usd(row.costUsd),
        ]),
      ),
    );
    print(c.dim(`Total (estimated): ${usd(r.total.costUsd)}`));
    return EXIT.ok;
  },
};

const usageImport: CommandDef = {
  name: "usage import",
  usage: "lk usage import <file> [--session <id>]",
  summary:
    "Add token usage from a file: a Claude Code transcript, or JSONL lines of { model, inputTokens, outputTokens, cacheRead, cacheWrite }.",
  group: "Enterprise (v2)",
  options: [
    {
      name: "session",
      type: "string",
      description: "Record it under this session id (default: import-<file name>).",
    },
  ],
  async run(ctx) {
    const file = ctx.positionals[0];
    if (!file) {
      process.stderr.write("usage: lk usage import <file> [--session <id>]\n");
      return EXIT.error;
    }
    const path = resolve(ctx.cwd, file);
    if (!existsSync(path)) return errorExit(`No such file: ${file}`);
    const sessionId =
      typeof ctx.values.session === "string" ? ctx.values.session : `import-${basename(path)}`;
    const r = await rpc(ctx, "importUsage", { path, sessionId });
    if (ctx.json) {
      printJson(r);
      return EXIT.ok;
    }
    print(
      `Imported usage for ${r.models} model${r.models === 1 ? "" : "s"}, estimated $${r.costUsd.toFixed(2)}, as session ${sessionId}.` +
        (r.skipped
          ? c.dim(` Skipped ${r.skipped} line${r.skipped === 1 ? "" : "s"} that weren't usage.`)
          : ""),
    );
    return EXIT.ok;
  },
};

const auditVerify: CommandDef = {
  name: "audit verify",
  usage: "lk audit verify [--json]",
  summary: "Check the local audit log's tamper-evident hash chain (PLAN.md §24).",
  group: "Enterprise (v2)",
  options: [JSON_OPTION],
  async run(ctx) {
    const r = await rpc(ctx, "auditVerify", { cwd: ctx.cwd });
    if (ctx.json) {
      printJson(r);
      return r.ok ? EXIT.ok : EXIT.clashes;
    }
    if (r.ok) {
      print(c.green(`The audit chain is intact (${r.count} ${r.count === 1 ? "event" : "events"}).`));
      return EXIT.ok;
    }
    print(c.red(`The audit chain is broken at event #${r.brokenAt} (of ${r.count}).`));
    return EXIT.clashes;
  },
};

const auditExport: CommandDef = {
  name: "audit export",
  usage: "lk audit export [--format jsonl|csv] [--after <seq>]",
  summary: "Write the audit events to stdout (JSONL by default, or CSV) for a SIEM or archive.",
  group: "Enterprise (v2)",
  options: [
    { name: "format", type: "string", description: "jsonl (default) or csv." },
    { name: "after", type: "string", description: "Only events after this sequence number." },
  ],
  async run(ctx) {
    const format = ctx.values.format ?? "jsonl";
    if (format !== "jsonl" && format !== "csv") {
      process.stderr.write("usage: lk audit export [--format jsonl|csv]\n");
      return EXIT.error;
    }
    const after = ctx.values.after ? Number(ctx.values.after) : undefined;
    if (after !== undefined && !Number.isInteger(after)) {
      process.stderr.write("--after must be an integer sequence number\n");
      return EXIT.error;
    }
    const { events } = await rpc(ctx, "auditExport", {
      cwd: ctx.cwd,
      ...(after !== undefined ? { afterSeq: after } : {}),
    });
    if (format === "jsonl") {
      for (const e of events) print(JSON.stringify(e));
    } else {
      const cell = (v: unknown) => `"${String(v ?? "").replaceAll('"', '""')}"`;
      print("seq,at,type,lane_id,session_id,prev_hash,hash,data");
      for (const e of events)
        print(
          [e.seq, e.at, e.type, e.laneId, e.sessionId, e.prevHash, e.hash, JSON.stringify(e.data)]
            .map(cell)
            .join(","),
        );
    }
    return EXIT.ok;
  },
};

export const COMMANDS: CommandDef[] = [
  status,
  check,
  claim,
  release,
  clashes,
  stateCommand("ack", "Acknowledge a clash: it stops repeating until either lane changes the code again."),
  stateCommand("suppress", "Suppress a clash permanently."),
  plan,
  explain,
  triageCommand,
  repairCommand,
  doctor,
  telemetry,
  mcp,
  init,
  uninstall,
  daemonStart,
  daemonStop,
  daemonStatus,
  daemonLogs,
  daemonRun,
  ...teamCommands(VERSION),
  policy,
  usage,
  usageImport,
  auditVerify,
  auditExport,
];

export function errorExit(err: unknown): number {
  process.stderr.write(`lanekeeper: ${err instanceof Error ? err.message : String(err)}\n`);
  return EXIT.error;
}
