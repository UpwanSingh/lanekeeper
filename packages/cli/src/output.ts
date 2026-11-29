// Terminal output: color only on a TTY without NO_COLOR, plain fixed-width tables, relative times.
import { type Clash, RULE_NAMES, type Severity } from "@lanekeeper/protocol";

const useColor = process.stdout.isTTY === true && !process.env.NO_COLOR && process.env.TERM !== "dumb";

function wrap(code: string, reset: string) {
  return (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[${reset}m` : s);
}

export const c = {
  bold: wrap("1", "22"),
  dim: wrap("2", "22"),
  red: wrap("31", "39"),
  yellow: wrap("33", "39"),
  blue: wrap("34", "39"),
  green: wrap("32", "39"),
};

export function severityLabel(s: Severity): string {
  const text = s.toUpperCase().padEnd(4);
  return s === "high" ? c.red(c.bold(text)) : s === "warn" ? c.yellow(text) : c.blue(text);
}

export function ruleLabel(rule: Clash["rule"]): string {
  return `${rule} ${RULE_NAMES[rule]}`;
}

/** Visible width of a string, ignoring ANSI color codes. */
function width(s: string): number {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escape sequences is the point
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

/** Left-aligned table with two-space gutters; the header row is dimmed. */
export function table(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(width(h), ...rows.map((r) => width(r[i] ?? ""))));
  const line = (cells: string[]) =>
    cells
      .map((cell, i) => (i === cells.length - 1 ? cell : cell + " ".repeat(widths[i]! - width(cell))))
      .join("  ")
      .trimEnd();
  return [c.dim(line(header)), ...rows.map(line)].map((l) => `  ${l}`).join("\n");
}

export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
}

export function until(iso: string, now = Date.now()): string {
  const m = Math.max(0, Math.round((Date.parse(iso) - now) / 60_000));
  return m < 60 ? `${m}m` : `${Math.round(m / 60)}h`;
}

export function shortId(id: string): string {
  return id.slice(0, 7);
}

export function clashLine(clash: Clash): string {
  return `  ${severityLabel(clash.severity)}  ${c.bold(ruleLabel(clash.rule))}  ${clash.summary}  ${c.dim(`[${shortId(clash.id)}]`)}`;
}

export function print(text = ""): void {
  process.stdout.write(`${text}\n`);
}

export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
