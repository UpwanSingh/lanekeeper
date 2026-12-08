import type { Severity, TriageTier } from "@lanekeeper/protocol";
import type { ScenarioResult } from "./runner.ts";

export interface Counts {
  tp: number;
  fp: number;
  fn: number;
}

export interface Metrics {
  bySeverity: Record<Severity, Counts>;
  byRule: Record<string, Counts>;
  scenarios: number;
  realistic: number;
  errors: string[];
  /** Triage (PLAN-V3 F1): expected tier → engine tier → lanes; and "contained" as a prediction. */
  triage: {
    matrix: Record<TriageTier, Record<TriageTier | "none", number>>;
    contained: Counts;
    labelled: number;
  };
  /** The lane planner (PLAN-V3 F4): footprint hits over predictions, and predicted overlaps as a prediction. */
  plan: {
    scored: number;
    predicted: number;
    hits: number;
    unknown: number;
    /** Against shared changes or a labelled clash (ADR 0034); `strict` against shared changes only. */
    overlaps: Counts;
    strict: Counts;
  };
  /** R11 across repositories (ADR 0037): two-repository cases from bench/cross-repo.yml, when they ran. */
  crossRepo?: { cases: number; high: Counts; warn: Counts; off: { id: string; why: string }[] };
}

/** A lane wrongly called contained could land unreviewed, so that precision is gated (PLAN-V3 F1). */
export const GATES = {
  highPrecision: 0.95,
  highRecall: 0.85,
  warnPrecision: 0.85,
  containedPrecision: 0.99,
  /** The lane planner (PLAN-V3 F4, ADR 0034): a predicted overlap that isn't real puts tasks in order for nothing. */
  planOverlapPrecision: 0.8,
  /** R11 (ADR 0037): a false alarm tells a team its change breaks another repository when it doesn't. */
  crossRepoHighPrecision: 0.95,
  crossRepoWarnPrecision: 0.85,
} as const;

export const TIERS: TriageTier[] = ["contained", "coordinated", "needs_human"];

const empty = (): Counts => ({ tp: 0, fp: 0, fn: 0 });

export function precision(c: Counts): number {
  return c.tp + c.fp === 0 ? 1 : c.tp / (c.tp + c.fp);
}

export function recall(c: Counts): number {
  return c.tp + c.fn === 0 ? 1 : c.tp / (c.tp + c.fn);
}

export function aggregate(results: readonly ScenarioResult[]): Metrics {
  const bySeverity: Record<Severity, Counts> = { high: empty(), warn: empty(), info: empty() };
  const byRule: Record<string, Counts> = {};
  const bump = (rule: string, severity: Severity, key: keyof Counts) => {
    bySeverity[severity][key]++;
    byRule[`${rule}/${severity}`] ??= empty();
    byRule[`${rule}/${severity}`]![key]++;
  };
  const row = () => ({ contained: 0, coordinated: 0, needs_human: 0, none: 0 });
  const matrix = { contained: row(), coordinated: row(), needs_human: row() };
  const contained = empty();
  let labelled = 0;
  for (const r of results)
    for (const t of r.triage) {
      labelled++;
      matrix[t.expected][t.got ?? "none"]++;
      if (t.got === "contained" && t.expected === "contained") contained.tp++;
      else if (t.got === "contained") contained.fp++;
      else if (t.expected === "contained") contained.fn++;
    }
  const plan = { scored: 0, predicted: 0, hits: 0, unknown: 0, overlaps: empty(), strict: empty() };
  for (const r of results) {
    if (!r.plan) continue;
    plan.scored++;
    plan.predicted += r.plan.predicted;
    plan.hits += r.plan.hits;
    plan.unknown += r.plan.unknown;
    const { predicted, actual, strict } = r.plan.overlap;
    for (const [counts, real] of [
      [plan.overlaps, actual],
      [plan.strict, strict],
    ] as const) {
      if (predicted && real) counts.tp++;
      else if (predicted) counts.fp++;
      else if (real) counts.fn++;
    }
  }
  for (const r of results) {
    for (const m of r.matched) bump(m.reported.rule, m.reported.severity, "tp");
    for (const u of r.unexpected) bump(u.rule, u.severity, "fp");
    for (const e of r.missing) bump(e.rule, e.severity, "fn");
  }
  return {
    bySeverity,
    byRule,
    scenarios: results.length,
    realistic: results.filter((r) => r.realistic).length,
    errors: results.filter((r) => r.error).map((r) => `${r.id}: ${r.error}`),
    triage: { matrix, contained, labelled },
    plan,
  };
}

export function gateFailures(m: Metrics): string[] {
  const out: string[] = [];
  const hp = precision(m.bySeverity.high);
  const hr = recall(m.bySeverity.high);
  const wp = precision(m.bySeverity.warn);
  if (hp < GATES.highPrecision) out.push(`high precision ${hp.toFixed(3)} < ${GATES.highPrecision}`);
  if (hr < GATES.highRecall) out.push(`high recall ${hr.toFixed(3)} < ${GATES.highRecall}`);
  if (wp < GATES.warnPrecision) out.push(`warn precision ${wp.toFixed(3)} < ${GATES.warnPrecision}`);
  const cp = precision(m.triage.contained);
  if (m.triage.labelled > 0 && cp < GATES.containedPrecision)
    out.push(`triage contained precision ${cp.toFixed(3)} < ${GATES.containedPrecision}`);
  const op = precision(m.plan.overlaps);
  if (m.plan.overlaps.tp + m.plan.overlaps.fp > 0 && op < GATES.planOverlapPrecision)
    out.push(`plan overlap precision ${op.toFixed(3)} < ${GATES.planOverlapPrecision}`);
  if (m.crossRepo) {
    const xh = precision(m.crossRepo.high);
    const xw = precision(m.crossRepo.warn);
    if (xh < GATES.crossRepoHighPrecision)
      out.push(`R11 high precision ${xh.toFixed(3)} < ${GATES.crossRepoHighPrecision}`);
    if (xw < GATES.crossRepoWarnPrecision)
      out.push(`R11 warn precision ${xw.toFixed(3)} < ${GATES.crossRepoWarnPrecision}`);
  }
  if (m.errors.length) out.push(`${m.errors.length} scenario(s) failed to run`);
  return out;
}

export function renderReport(m: Metrics, results: readonly ScenarioResult[], when: string): string {
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const row = (name: string, c: Counts) =>
    `| ${name} | ${c.tp} | ${c.fp} | ${c.fn} | ${pct(precision(c))} | ${pct(recall(c))} |`;
  const failures = gateFailures(m);
  // The synthetic corpus was written alongside the engine; the realistic subset is the less biased measure.
  const real = aggregate(results.filter((r) => r.realistic)).bySeverity;
  const lines = [
    "# Bench report",
    "",
    `Generated ${when} by \`pnpm bench\`. ${m.scenarios} scenarios (${m.realistic} realistic, from open-source snapshots).`,
    "",
    `**Gates:** high precision ≥ ${GATES.highPrecision}, high recall ≥ ${GATES.highRecall}, warn precision ≥ ${GATES.warnPrecision}, triage contained precision ≥ ${GATES.containedPrecision}, plan overlap precision ≥ ${GATES.planOverlapPrecision} — ${failures.length ? `**FAILED**: ${failures.join("; ")}` : "**passed**"}.`,
    "",
    "## By severity",
    "",
    "| severity | TP | FP | FN | precision | recall |",
    "|---|---:|---:|---:|---:|---:|",
    row("high", m.bySeverity.high),
    row("warn", m.bySeverity.warn),
    row("high (realistic only)", real.high),
    row("warn (realistic only)", real.warn),
    "",
    "## By rule",
    "",
    "| rule / severity | TP | FP | FN | precision | recall |",
    "|---|---:|---:|---:|---:|---:|",
    ...Object.keys(m.byRule)
      .sort(
        (a, b) =>
          Number(a.slice(1, a.indexOf("/"))) - Number(b.slice(1, b.indexOf("/"))) || a.localeCompare(b),
      )
      .map((k) => row(k, m.byRule[k]!)),
    "",
  ];
  if (m.triage.labelled > 0) {
    const t = m.triage;
    lines.push(
      "## Triage tiers (PLAN-V3 F1)",
      "",
      `${t.labelled} labelled lanes. "contained" precision ${pct(precision(t.contained))}, recall ${pct(recall(t.contained))}: a lane wrongly called contained is the costly error.`,
      "",
      "| expected \\ engine | contained | coordinated | needs_human | none |",
      "|---|---:|---:|---:|---:|",
      ...TIERS.map(
        (e) =>
          `| ${e} | ${t.matrix[e].contained} | ${t.matrix[e].coordinated} | ${t.matrix[e].needs_human} | ${t.matrix[e].none} |`,
      ),
      "",
    );
  }
  if (m.plan.scored > 0) {
    const p = m.plan;
    lines.push(
      "## Lane planner (PLAN-V3 F4)",
      "",
      `${p.scored} realistic scenarios, each lane's work as a task written before the planner ran (\`bench/plan-tasks.yml\`). **Plan overlap precision ${pct(precision(p.overlaps))} (gate ${pct(GATES.planOverlapPrecision)})**, recall ${pct(recall(p.overlaps))}: ${p.overlaps.tp} right, ${p.overlaps.fp} wrong, ${p.overlaps.fn} missed. Two lanes really overlap when they share a changed file or symbol or the scenario labels a clash between them; against shared changes only, precision is ${pct(precision(p.strict))} and recall ${pct(recall(p.strict))}. Footprint: ${p.hits} of ${p.predicted} predicted targets were really changed (${pct(p.predicted ? p.hits / p.predicted : 1)}). ${p.unknown} task(s) couldn't be predicted and would run last. The bench repositories have one commit, so co-change adds nothing here: this measures mentions only.`,
      "",
    );
  }
  if (m.crossRepo) {
    const x = m.crossRepo;
    lines.push(
      "## Across repositories (R11, ADR 0037)",
      "",
      `${x.cases} two-repository cases (\`bench/cross-repo.yml\`): a producer repository with one lane's edits and a consumer repository that uses its package, each with the verdict written by hand. **High precision ${pct(precision(x.high))} (gate ${pct(GATES.crossRepoHighPrecision)})**, recall ${pct(recall(x.high))}; warn precision ${pct(precision(x.warn))} (gate ${pct(GATES.crossRepoWarnPrecision)}), recall ${pct(recall(x.warn))}.`,
      "",
      ...x.off.map((o) => `- \`${o.id}\`: ${o.why}`),
      ...(x.off.length ? [""] : []),
    );
  }
  const wrongTier = (r: ScenarioResult) => r.triage.filter((t) => t.got !== t.expected);
  const off = results.filter(
    (r) => r.missing.length || r.unexpected.length || r.error || wrongTier(r).length,
  );
  if (off.length) {
    lines.push("## Scenarios that differ from expectations", "");
    for (const r of off) {
      lines.push(`- \`${r.id}\`${r.error ? ` — error: ${r.error}` : ""}`);
      for (const e of r.missing)
        lines.push(`  - missed ${e.rule}/${e.severity}${e.symbols ? ` ${e.symbols.join(", ")}` : ""}`);
      for (const u of r.unexpected) lines.push(`  - unexpected ${u.rule}/${u.severity}: ${u.summary}`);
      for (const t of wrongTier(r))
        lines.push(`  - triage ${t.lane}: expected ${t.expected}, engine ${t.got ?? "none"}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
