// Lanekeeper over MCP (stdio) for agents without Claude Code hooks: Cursor, Codex, and anything else that speaks
// MCP. Every tool is a thin call into the per-repo daemon; failures come back as tool errors, never crashes.
import { dirname, isAbsolute, resolve } from "node:path";
import { parseClaimTarget } from "@lanekeeper/analysis";
import type { StatusResult } from "@lanekeeper/daemon";
import { callDaemon, spawnDaemonProcess } from "@lanekeeper/daemon/client";
import {
  checkEditReply,
  claimLine,
  clashForAgent,
  clashMessages,
  DATA_NOTICE,
  ident,
  laneLine,
  note,
} from "@lanekeeper/hooks/messages";
import { PlanInputError, parseTasks, planLanes } from "@lanekeeper/planner";
import {
  type AgentKind,
  type Clash,
  claimTargetText,
  type IpcMethod,
  type IpcParamsOf,
  lanePlanText,
  REPAIR_OUTCOME_TEXT,
  repairPrompt,
  TRIAGE_REASON_TEXT,
  TRIAGE_TIER_MEANS,
  TRIAGE_TIER_TEXT,
} from "@lanekeeper/protocol";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

export interface McpOptions {
  /** Directory the agent works in (its worktree); relative file arguments resolve against it. */
  cwd: string;
  version: string;
  /**
   * The agent this server works for (`lk mcp --agent codex`). With it, the server registers a session, so the
   * agent shows in its lane and agent-scoped policy rules apply to its checks. Without it, a Codex client is
   * recognized by name; other clients stay anonymous (Cursor registers itself through its hooks).
   */
  agentKind?: AgentKind;
}

/** The agent kind an MCP client's name reveals, when it is one that has no hooks of its own. */
export function agentKindOf(clientName: string | undefined): AgentKind | undefined {
  return clientName && /codex/i.test(clientName) ? "codex" : undefined;
}

type Result = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const ok = (text: string, structured?: object): Result => ({
  content: [{ type: "text", text }],
  ...(structured ? { structuredContent: structured as Record<string, unknown> } : {}),
});
/**
 * Clashes as structured results carry them: with Lanekeeper's own sentences in place of the rules' summary, detail
 * and suggestion, which interpolate teammates' lane names, paths and values (the text results never show those).
 */
const forAgent = (clashes: readonly Clash[], labels: Readonly<Record<string, string>>) =>
  clashes.map((c) => clashForAgent(c, labels));
const fail = (text: string): Result => ({ content: [{ type: "text", text }], isError: true });
const unavailable = (err: unknown) =>
  `Lanekeeper is unavailable: ${err instanceof Error ? err.message : String(err)}`;

export function statusText(s: StatusResult): string {
  const labels = Object.fromEntries(
    [...s.lanes, ...s.remoteLanes, ...(s.pushedBranches ?? [])].map((l) => [l.id, l.label]),
  );
  const open = s.clashes.filter((c) => c.state === "open");
  return [
    `Lanekeeper: ${s.lanes.length} lanes on base ${s.base}, mode ${s.mode}.`,
    ...(s.lanes.length + s.remoteLanes.length > 1 ? [DATA_NOTICE] : []),
    ...s.lanes.map((l) => laneLine(l, l.id === s.laneId)),
    ...s.remoteLanes.map((l) => laneLine(l)),
    open.length
      ? `Open clashes: ${open.length} (${open.filter((c) => c.severity === "high").length} high). Use lanekeeper_clashes for details.`
      : "No open clashes.",
    ...(s.claims.length ? ["Claims:", ...s.claims.map((c) => claimLine(c, labels))] : []),
  ].join("\n");
}

export function createServer(opts: McpOptions): McpServer {
  return buildServer(opts).server;
}

function buildServer(opts: McpOptions): { server: McpServer; endSession(): Promise<void> } {
  const server = new McpServer({ name: "lanekeeper", version: opts.version });
  const abs = (file: string) => (isAbsolute(file) ? file : resolve(opts.cwd, file));
  const call = <M extends IpcMethod>(method: M, params: IpcParamsOf<M>, cwd = opts.cwd) =>
    callDaemon(cwd, method, params, { timeoutMs: 60_000, spawn: spawnDaemonProcess });
  // The agent's session, registered on the first tool call (the client's name is known by then).
  let session: Promise<string | undefined> | undefined;
  const sessionId = (): Promise<string | undefined> => {
    session ??= (async () => {
      const kind = opts.agentKind ?? agentKindOf(server.server.getClientVersion()?.name);
      if (!kind) return undefined;
      const id = `mcp-${process.pid}`;
      await call("sessionStart", { cwd: opts.cwd, sessionId: id, kind });
      return id;
    })().catch((err: unknown) => {
      session = undefined; // try again on the next call
      throw err;
    });
    return session;
  };
  const endSession = async () => {
    // A session that failed to start was already reported to the tool call that tried; there is nothing to end.
    const id = await session?.catch(() => undefined);
    if (!id) return;
    await call("sessionEnd", { cwd: opts.cwd, sessionId: id }).catch((err: unknown) =>
      process.stderr.write(`lanekeeper mcp: could not end session ${id}: ${String(err)}\n`),
    );
  };
  /** Runs a tool body; failures (daemon down, not a repository) come back as tool errors. */
  const safe = async (fn: () => Promise<Result>): Promise<Result> => {
    try {
      return await fn();
    } catch (err) {
      return fail(unavailable(err));
    }
  };

  server.registerTool(
    "lanekeeper_status",
    {
      title: "Lanekeeper status",
      description:
        "Lanes (parallel worktrees) of this repository, the agents in them and what they are doing, open clashes, and active claims. Call at the start of a task.",
      inputSchema: {},
    },
    () =>
      safe(async () => {
        await sessionId();
        const s = await call("status", { cwd: opts.cwd });
        const labels = Object.fromEntries(
          [...s.lanes, ...s.remoteLanes, ...(s.pushedBranches ?? [])].map((l) => [l.id, l.label]),
        );
        return ok(statusText(s), {
          laneId: s.laneId,
          lanes: s.lanes,
          clashes: forAgent(s.clashes, labels),
          claims: s.claims,
        });
      }),
  );

  server.registerTool(
    "lanekeeper_check_change",
    {
      title: "Check a change against other lanes",
      description:
        "Call before editing exported functions, types, routes, migrations or dependencies. With newContent (the full new file), reports the clashes that change would create. Without it, reports what other lanes are doing to the file (or one symbol in it).",
      inputSchema: {
        file: z.string().min(1).describe("Path of the file, absolute or relative to the working directory"),
        symbol: z.string().optional().describe("A function, class or type name in the file to focus on"),
        newContent: z.string().optional().describe("The complete proposed content of the file"),
      },
    },
    ({ file, symbol, newContent }) =>
      safe(async () => {
        const path = abs(file);
        if (newContent !== undefined) {
          const sid = await sessionId();
          const r = await call(
            "checkEdit",
            {
              cwd: dirname(path),
              ...(sid ? { sessionId: sid } : {}),
              edit: { file: path, content: newContent },
            },
            dirname(path),
          );
          const structured = {
            decision: r.decision.kind,
            introduced: forAgent(r.introduced, r.labels),
            clashes: forAgent(r.clashes, r.labels),
            policy: r.policy,
          };
          // The same text the Claude Code hook shows, so a policy deny or warning reaches MCP agents too.
          const reply = checkEditReply(r, "This change would create a clash:");
          if (!reply) return ok("No clash: this change doesn't conflict with any other lane.", structured);
          return ok("deny" in reply ? `Blocked.\n\n${reply.deny}` : reply.context, structured);
        }
        const t = await call(
          "touching",
          { cwd: dirname(path), file: path, ...(symbol ? { symbol } : {}) },
          dirname(path),
        );
        const touching = { ...t, clashes: forAgent(t.clashes, t.labels) };
        if (t.lanes.length === 0 && t.clashes.length === 0)
          return ok(`No other lane is changing ${file}${symbol ? ` (${symbol})` : ""}.`, touching);
        const lines = t.lanes.map((l) => {
          const what = l.symbols.length
            ? l.symbols.map((s) => `${ident(s.symbolId)} (${s.changeType.replace("_", " ")})`).join(", ")
            : `the file (${l.fileStatus})`;
          return `- Lane ${ident(l.label)} changes ${what}`;
        });
        return ok(
          [
            `Other lanes working on ${file}${symbol ? ` (${symbol})` : ""}:`,
            ...lines,
            ...(t.clashes.length ? ["", clashMessages(t.clashes, t.labels)] : []),
          ].join("\n"),
          touching,
        );
      }),
  );

  server.registerTool(
    "lanekeeper_claim",
    {
      title: "Claim code for this lane",
      description:
        "Reserve code before a large refactor so other agents steer around it. Target is a path glob (src/auth/**) or a symbol (src/auth.ts#login).",
      inputSchema: {
        target: z.string().min(1),
        intent: z.string().min(1).max(500).describe("What you are doing, shown to other agents"),
        exclusive: z
          .boolean()
          .optional()
          .describe("Refuse overlapping exclusive claims; other lanes' edits become high-severity clashes"),
        ttlMinutes: z.number().int().min(1).max(1440).optional(),
      },
    },
    (a) =>
      safe(async () => {
        const r = await call("claim", {
          cwd: opts.cwd,
          target: parseClaimTarget(a.target),
          intent: a.intent,
          mode: a.exclusive ? "exclusive" : "soft",
          ...(a.ttlMinutes ? { ttlMinutes: a.ttlMinutes } : {}),
        });
        if (!r.ok && "reason" in r)
          return fail(
            `The team room refused this claim (${note(r.reason)}). Nothing was claimed; ask the user before a large change here.`,
          );
        if (!r.ok)
          return fail(
            `Refused: lane ${ident(r.conflict.laneLabel)} holds ${ident(claimTargetText(r.conflict.claim.target))} exclusively (${note(r.conflict.claim.intent)}). Work elsewhere or ask the user.`,
          );
        return ok(`Claimed ${a.target} (${r.claim.mode}, id ${r.claim.id}) until ${r.claim.expiresAt}.`, {
          claim: r.claim,
        });
      }),
  );

  server.registerTool(
    "lanekeeper_release",
    {
      title: "Release claims",
      description: "Release one claim by id, or every claim of this lane when no id is given.",
      inputSchema: { claimId: z.string().optional() },
    },
    ({ claimId }) =>
      safe(async () => {
        const r = await call("release", { cwd: opts.cwd, ...(claimId ? { claimId } : { all: true }) });
        return ok(`Released ${r.released} claim${r.released === 1 ? "" : "s"}.`, r);
      }),
  );

  server.registerTool(
    "lanekeeper_report_usage",
    {
      title: "Report token usage",
      description:
        "Report this agent's token usage for cost tracking, for agents whose transcripts Lanekeeper can't read. Off unless the repository sets cost.acceptReportedUsage.",
      inputSchema: {
        model: z.string().min(1).max(100).describe("Model id, e.g. gpt-5 or claude-sonnet-5-5"),
        inputTokens: z.number().int().min(0),
        outputTokens: z.number().int().min(0),
        cacheRead: z.number().int().min(0).optional(),
        cacheWrite: z.number().int().min(0).optional(),
        sessionId: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("Your session id, to group usage by session"),
      },
    },
    ({ sessionId, ...usage }) =>
      safe(async () => {
        const r = await call("reportUsage", { sessionId: sessionId ?? `mcp-${process.pid}`, usage });
        if (!r.recorded) return ok(r.reason ?? "Usage wasn't recorded.", r);
        return ok(
          r.costUsd === null
            ? `Recorded usage for ${usage.model} (no rate configured for it, so no cost estimate).`
            : `Recorded usage for ${usage.model}: about $${r.costUsd.toFixed(4)}.`,
          r,
        );
      }),
  );

  server.registerTool(
    "lanekeeper_clashes",
    {
      title: "Clashes involving this lane",
      description: "Open clashes between this lane and others, each with what to do about it.",
      inputSchema: {
        severity: z.enum(["info", "warn", "high"]).optional().describe("Minimum severity"),
        refresh: z.boolean().optional().describe("Re-analyze every lane first"),
      },
    },
    ({ severity, refresh }) =>
      safe(async () => {
        const r = await call("clashes", {
          cwd: opts.cwd,
          ...(severity ? { severity } : {}),
          ...(refresh ? { refresh } : {}),
        });
        return ok(
          r.clashes.length ? clashMessages(r.clashes, r.labels) : "No open clashes involving this lane.",
          { clashes: forAgent(r.clashes, r.labels) },
        );
      }),
  );

  server.registerTool(
    "lanekeeper_merge_plan",
    {
      title: "Merge plan",
      description: "Suggested order to merge the lanes, with the reason for each dependency.",
      inputSchema: {},
    },
    () =>
      safe(async () => {
        const p = await call("mergePlan", {});
        if (p.order.length === 0) return ok("No lane has changes yet.", p);
        const lines = p.order.map((id, i) => `${i + 1}. ${p.labels[id] ?? id}`);
        for (const e of p.edges)
          lines.push(
            `- ${p.labels[e.before] ?? e.before} before ${p.labels[e.after] ?? e.after}: ${e.reason}`,
          );
        lines.push(...p.notes);
        return ok(lines.join("\n"), p);
      }),
  );

  // The lane planner (M18, ADR 0034): a task list before agents start, as waves, overlaps and claims. The merge order
  // of lanes that already exist is lanekeeper_merge_plan.
  server.registerTool(
    "lanekeeper_plan",
    {
      title: "Plan lanes for a task list",
      description:
        "Before agents start: which tasks can run in parallel, which must wait for another, and what each lane should claim. Pass the task list as markdown, one task per heading or list item. With claim, writes that task's planned claims for the lane this MCP server runs in (as lanekeeper_claim does), so call it from that task's own worktree. For the merge order of lanes that already exist, use lanekeeper_merge_plan.",
      inputSchema: {
        tasks: z.string().min(1).max(20_000).describe("The task list, as markdown"),
        claim: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
          .optional()
          .describe("A task id from the plan: claim what that task is predicted to change, for this lane"),
      },
    },
    ({ tasks, claim }) =>
      safe(async () => {
        let list: ReturnType<typeof parseTasks>;
        try {
          list = parseTasks(tasks);
        } catch (err) {
          if (err instanceof PlanInputError) return fail(err.message);
          throw err;
        }
        const plan = await planLanes(list, {
          symbols: (q) => call("symbols", { cwd: opts.cwd, ...q }),
          coChanges: (paths) => call("coChanges", { cwd: opts.cwd, paths }),
        });
        if (!claim) return ok(lanePlanText(plan), plan);
        const task = plan.tasks.find((t) => t.id === claim);
        if (!task)
          return fail(
            `No task ${ident(claim)} in this plan. Its tasks: ${plan.tasks.map((t) => t.id).join(", ")}.`,
          );
        if (!task.claims.length)
          return ok(`Nothing to claim for ${task.id}: Lanekeeper can't tell what it will change.`, {
            plan,
            claimed: [],
          });
        const claimed: string[] = [];
        const refused: string[] = [];
        for (const c of task.claims) {
          const r = await call("claim", {
            cwd: opts.cwd,
            target: c.target,
            intent: task.title,
            mode: c.mode,
          });
          const what = ident(claimTargetText(c.target));
          if (r.ok) claimed.push(`${what} (${c.mode})`);
          else if ("reason" in r) refused.push(`${what}: the team room refused it (${note(r.reason)})`);
          else
            refused.push(
              `${what}: lane ${ident(r.conflict.laneLabel)} holds it exclusively (${note(r.conflict.claim.intent)})`,
            );
        }
        const text = [
          ...(claimed.length ? [`Claimed for ${task.id}: ${claimed.join(", ")}.`] : []),
          ...(refused.length ? [`Refused: ${refused.join("; ")}. Work elsewhere or ask the user.`] : []),
        ].join("\n");
        return refused.length ? fail(text) : ok(text, { plan, claimed });
      }),
  );

  server.registerTool(
    "lanekeeper_triage",
    {
      title: "Blast radius",
      description:
        "This lane's blast radius: the APIs it changes that other code uses, its migrations and other special changes, its clashes, and whether it is contained, coordinated or needs a human review.",
      inputSchema: {},
    },
    () =>
      safe(async () => {
        const r = await call("triage", { cwd: opts.cwd });
        if (!r) return ok("This directory isn't in a lane of a repository Lanekeeper watches.");
        const lines = [`Blast radius: ${TRIAGE_TIER_TEXT[r.tier]}. ${TRIAGE_TIER_MEANS[r.tier]}`];
        // The lane's own symbols and files; other lanes' paths (teammates', with team sync) stay counts.
        for (const reason of r.reasons) {
          const about = reason.symbolId ?? reason.detail;
          const text = TRIAGE_REASON_TEXT[reason.code];
          lines.push(`- ${about ? `${text.replace(/\.$/, "")}: ${about}` : text}`);
        }
        for (const a of r.apiChanges) {
          const onMain = a.usersElsewhere.filter((u) => u.where === "base");
          const inLanes = a.usersElsewhere.filter((u) => u.where === "lane").length;
          lines.push(
            `${a.symbolId}: ${a.usersUpdatedHere} use(s) updated here; on main ${onMain.map((u) => `${u.file}:${u.line}`).join(", ") || "none"}; ${inLanes} in other lanes.`,
          );
        }
        const structured = {
          ...r,
          apiChanges: r.apiChanges.map((a) => ({
            ...a,
            usersElsewhere: a.usersElsewhere.filter((u) => u.where === "base"),
          })),
        };
        return ok(lines.join("\n"), structured);
      }),
  );

  // The repair loop (M17, ADR 0033): briefs for the clashes where this lane's own uses broke, and the engine's
  // re-check after the agent's fix. Briefs hold only this lane's uses and the changed symbol.
  server.registerTool(
    "lanekeeper_repair",
    {
      title: "Repair brief",
      description:
        "When another change breaks an API this lane uses: exactly what changed and which of this lane's lines to update. Fix only those lines, then call lanekeeper_repair_check.",
      inputSchema: {
        clashId: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe("One clash; without it, every clash this lane can repair"),
      },
    },
    ({ clashId }) =>
      safe(async () => {
        const { briefs } = await call("repair", { cwd: opts.cwd, ...(clashId ? { clashId } : {}) });
        if (!briefs.length) return ok("Nothing to repair: no clash breaks this lane's uses.", { briefs });
        return ok(briefs.map(repairPrompt).join("\n\n---\n\n"), { briefs });
      }),
  );

  server.registerTool(
    "lanekeeper_repair_check",
    {
      title: "Check a repair",
      description:
        "After fixing this lane's uses for a clash: re-analyzes the lane and says whether the clash is gone and nothing new clashes.",
      inputSchema: {
        clashId: z.string().min(1).max(100).describe("The clash from lanekeeper_repair"),
        build: z.boolean().optional().describe("Also run the build and test commands from the config"),
      },
    },
    ({ clashId, build }) =>
      safe(async () => {
        const o = await call("repairCheck", { cwd: opts.cwd, clashId, ...(build ? { build } : {}) });
        const details = [
          ...(o.clashes?.length ? [`new clashes: ${o.clashes.join(", ")}`] : []),
          ...(o.step ? [`${o.step}${o.exitCode !== undefined ? ` exited ${o.exitCode}` : " failed"}`] : []),
        ];
        return ok(`${REPAIR_OUTCOME_TEXT[o.outcome]}${details.length ? ` (${details.join("; ")})` : ""}.`, o);
      }),
  );

  server.registerResource(
    "status",
    "lanekeeper://status",
    {
      title: "Lanekeeper status",
      description: "Lanes, agents, open clashes and claims for this repository",
      mimeType: "text/plain",
    },
    async (uri) => {
      let text: string;
      try {
        text = statusText(await call("status", { cwd: opts.cwd }));
      } catch (err) {
        text = unavailable(err);
      }
      return { contents: [{ uri: uri.href, text }] };
    },
  );
  return { server, endSession };
}

/** Runs the server on stdin/stdout until the client disconnects. Nothing else may write to stdout. */
export async function runMcpServer(opts: McpOptions): Promise<void> {
  const { server, endSession } = buildServer(opts);
  await server.connect(new StdioServerTransport());
  await new Promise<void>((resolve) => {
    process.stdin.on("close", resolve);
    process.stdin.on("end", resolve);
  });
  await endSession();
  await server.close();
}
