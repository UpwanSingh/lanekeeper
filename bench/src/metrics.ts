import type { Severity } from "@lanekeeper/protocol";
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
}

export const GATES = { highPrecision: 0.95, highRecall: 0.85, warnPrecision: 0.85 } as const;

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
    `**Gates:** high precision ≥ ${GATES.highPrecision}, high recall ≥ ${GATES.highRecall}, warn precision ≥ ${GATES.warnPrecision} — ${failures.length ? `**FAILED**: ${failures.join("; ")}` : "**passed**"}.`,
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
  const off = results.filter((r) => r.missing.length || r.unexpected.length || r.error);
  if (off.length) {
    lines.push("## Scenarios that differ from expectations", "");
    for (const r of off) {
      lines.push(`- \`${r.id}\`${r.error ? ` — error: ${r.error}` : ""}`);
      for (const e of r.missing)
        lines.push(`  - missed ${e.rule}/${e.severity}${e.symbols ? ` ${e.symbols.join(", ")}` : ""}`);
      for (const u of r.unexpected) lines.push(`  - unexpected ${u.rule}/${u.severity}: ${u.summary}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
