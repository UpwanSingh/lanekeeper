// Materializes a scenario as a git repo with one worktree per lane, runs the daemon's engine on it, and
// compares the reported clashes with the expected ones.
import { readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { parseClaimTarget } from "@lanekeeper/analysis";
import { Engine } from "@lanekeeper/daemon";
import type { RuleId, Severity, TriageTier } from "@lanekeeper/protocol";
import { parse as parseYaml } from "yaml";
import { makeRepo } from "../../e2e/fixtures/make-repo.ts";
import { type PlanScore, runPlan } from "./plan.ts";
import { type Edit, type ExpectedClash, type Scenario, ScenarioSchema } from "./schema.ts";

export interface ReportedClash {
  rule: RuleId;
  severity: Severity;
  symbols: string[];
  lanes: [string, string];
  summary: string;
}

export interface ScenarioResult {
  id: string;
  lang: string;
  realistic: boolean;
  expected: ExpectedClash[];
  reported: ReportedClash[];
  matched: { expected: ExpectedClash; reported: ReportedClash }[];
  missing: ExpectedClash[];
  unexpected: ReportedClash[];
  /** Each labelled lane's expected triage tier (PLAN-V3 F1) and the engine's. */
  triage: { lane: string; expected: TriageTier; got: TriageTier | null }[];
  /** The lane planner's score when the scenario has tasks in bench/plan-tasks.yml (PLAN-V3 F4). */
  plan?: PlanScore;
  ms: number;
  error?: string;
}

export function loadScenarios(dir: string): Scenario[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const file = join(dir, d.name, "scenario.yml");
      const parsed = ScenarioSchema.safeParse(parseYaml(readFileSync(file, "utf8")));
      if (!parsed.success)
        throw new Error(
          `${file}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        );
      if (parsed.data.id !== d.name)
        throw new Error(`${file}: id ${parsed.data.id} does not match directory ${d.name}`);
      return parsed.data;
    })
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

export function applyEdit(
  dir: string,
  edit: Edit,
  wt: ReturnType<ReturnType<typeof makeRepo>["addWorktree"]>,
): void {
  const path = join(dir, edit.file);
  const read = () => readFileSync(path, "utf8");
  if ("replace" in edit) {
    const text = read();
    if (!text.includes(edit.replace.from))
      throw new Error(
        `replace target not found in ${edit.file}: ${JSON.stringify(edit.replace.from.slice(0, 60))}`,
      );
    wt.write({ [edit.file]: text.replace(edit.replace.from, () => edit.replace.to) });
  } else if ("append" in edit) {
    let text = "";
    try {
      text = read();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    wt.write({ [edit.file]: text + edit.append });
  } else if ("write" in edit) wt.write({ [edit.file]: edit.write });
  else if ("delete" in edit) wt.remove(edit.file);
  else renameSync(path, join(dir, edit.rename));
}

/** An expected clash matches a reported one with the same rule, severity, lanes and (listed) symbols. */
export function matches(e: ExpectedClash, r: ReportedClash): boolean {
  if (e.rule !== r.rule || e.severity !== r.severity) return false;
  if (e.symbols && !e.symbols.every((s) => r.symbols.includes(s))) return false;
  if (e.lanes && [...e.lanes].sort().join() !== [...r.lanes].sort().join()) return false;
  return true;
}

export function compare(
  expected: ExpectedClash[],
  reported: ReportedClash[],
): Pick<ScenarioResult, "matched" | "missing" | "unexpected"> {
  const free = [...reported];
  const matched: ScenarioResult["matched"] = [];
  const missing: ExpectedClash[] = [];
  for (const e of expected) {
    const i = free.findIndex((r) => matches(e, r));
    if (i < 0) missing.push(e);
    else matched.push({ expected: e, reported: free.splice(i, 1)[0]! });
  }
  return { matched, missing, unexpected: free };
}

export async function runScenario(s: Scenario, tasks?: { a: string; b: string }): Promise<ScenarioResult> {
  const start = performance.now();
  const files = { ...s.base.files };
  if (s.base.config) files[".lanekeeper/config.yml"] = s.base.config;
  const repo = makeRepo(files);
  let engine: Engine | null = null;
  const base = { id: s.id, lang: s.lang, realistic: !!s.source, expected: s.expect.clashes };
  try {
    const worktrees = new Map<string, ReturnType<typeof repo.addWorktree>>();
    for (const [name, lane] of Object.entries(s.lanes)) {
      const wt = repo.addWorktree(name);
      for (const edit of lane.edits) applyEdit(wt.dir, edit, wt);
      if (lane.commit) wt.commit(`${name} work`);
      worktrees.set(name, wt);
    }
    engine = await Engine.open({ repoRoot: repo.dir, machineId: "bench" });
    for (const [name, lane] of Object.entries(s.lanes)) {
      for (const c of lane.claims) {
        const r = await engine.claim({
          cwd: worktrees.get(name)!.dir,
          target: parseClaimTarget(c.target),
          intent: c.intent,
          mode: c.mode,
        });
        if (!r.ok) throw new Error(`claim ${c.target} in lane ${name} was refused`);
      }
    }
    await engine.refresh();
    const status = engine.status();
    const nameOf = new Map(status.lanes.map((l) => [l.id, l.label]));
    const reported: ReportedClash[] = status.clashes.map((c) => ({
      rule: c.rule,
      severity: c.severity,
      symbols: c.symbols,
      lanes: [nameOf.get(c.lanes[0]) ?? c.lanes[0], nameOf.get(c.lanes[1]) ?? c.lanes[1]],
      summary: c.summary,
    }));
    const triage: ScenarioResult["triage"] = [];
    for (const [lane, expected] of Object.entries(s.expect.triage ?? {})) {
      const report = await engine.triage({ cwd: worktrees.get(lane)!.dir });
      triage.push({ lane, expected, got: report?.tier ?? null });
    }
    const lanes = { a: worktrees.get("a")?.dir, b: worktrees.get("b")?.dir };
    const plan =
      tasks && lanes.a && lanes.b
        ? await runPlan(
            engine,
            repo.dir,
            tasks,
            { a: lanes.a, b: lanes.b },
            s.expect.clashes.some((c) => !c.lanes || (c.lanes.includes("a") && c.lanes.includes("b"))),
          )
        : undefined;
    return {
      ...base,
      reported,
      ...compare(s.expect.clashes, reported),
      triage,
      ...(plan ? { plan } : {}),
      ms: Math.round(performance.now() - start),
    };
  } catch (err) {
    return {
      ...base,
      reported: [],
      matched: [],
      missing: s.expect.clashes,
      unexpected: [],
      triage: Object.entries(s.expect.triage ?? {}).map(([lane, expected]) => ({
        lane,
        expected,
        got: null,
      })),
      ms: Math.round(performance.now() - start),
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    engine?.close();
    repo.cleanup();
  }
}
