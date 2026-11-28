// What the Action tells people: one sticky PR comment, a check run with annotations at clash lines, and the
// job summary. Plain functions of the analysis, so they are snapshot-tested without GitHub.

import { type Clash, SEVERITY_RANK, type Severity } from "@lanekeeper/protocol";
import { hex16 } from "@lanekeeper/protocol/hash";
import { RULE_NAMES } from "@lanekeeper/protocol/names";
import { type Analysis, laneOf } from "./analyze.ts";
import type { Annotation, CheckRun } from "./github.ts";
import { MAX_BODY } from "./github.ts";
import type { Pull } from "./inputs.ts";

export const MARKER = "<!-- lanekeeper:report -->";
const STATE_RE = /<!-- lanekeeper:state ([0-9a-f]+) -->/;

export type Verdict = "safe" | "coordinate" | "breaks";

export function verdictOf(a: Analysis): Verdict {
  if (a.clashes.some((c) => c.severity === "high")) return "breaks";
  return a.clashes.some((c) => c.severity === "warn") ? "coordinate" : "safe";
}

/** Exit status by the fail-on input: high fails on high clashes, warn on warn or high, never never. */
export function shouldFail(a: Analysis, failOn: "high" | "warn" | "never"): boolean {
  return failOn !== "never" && a.clashes.some((c) => SEVERITY_RANK[c.severity] >= SEVERITY_RANK[failOn]);
}

/**
 * Fingerprint of the analysis a push can recompute: the clashes (without R10, which needs builds) and the merge
 * order. A push edits a comment only when this changes.
 */
export function stateOf(a: Analysis): string {
  return hex16(
    JSON.stringify([
      a.clashes
        .filter((c) => c.rule !== "R10")
        .map((c) => [c.id, c.severity])
        .sort(),
      a.plan.order,
    ]),
  );
}

const BUILDS_HEADING = "**Built and tested together:**";

export function hasBuildResults(body: string): boolean {
  return body.includes(BUILDS_HEADING);
}

export function stateInComment(body: string): string | null {
  return STATE_RE.exec(body)?.[1] ?? null;
}

const oneLine = (text: string) => text.replaceAll("\r", " ").replaceAll("\n", " ");

/**
 * Analysis text as markdown that renders as itself: one line, no table breaks, no @mentions, HTML, links,
 * images, autolinks or emphasis. Clash summaries quote symbol names and paths, which come from pull requests
 * (forks included), and R10 quotes build output.
 */
export function cell(text: string): string {
  return oneLine(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/[\\`*_~[\]()!|]/g, "\\$&")
    .replaceAll("://", ":\\/\\/")
    .replaceAll("www.", "www\\.")
    .replaceAll("@", "@​");
}

/**
 * Text as one inline code span (nothing in it renders), fenced with more backticks than its longest backtick
 * run so a backtick in a path can't close it. In a table cell, `|` is escaped (GitHub splits cells first).
 */
export function code(text: string, inTable = false): string {
  const t = inTable ? oneLine(text).replaceAll("|", "\\|") : oneLine(text);
  let longest = 0;
  for (const m of t.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const fence = "`".repeat(longest + 1);
  const pad = t.startsWith("`") || t.endsWith("`") ? " " : "";
  return `${fence}${pad}${t}${pad}${fence}`;
}

function others(c: Clash, mine: string, labels: Record<string, string>): string {
  return c.lanes
    .filter((l) => l !== mine)
    .map((l) => labels[l] ?? l)
    .join(", ");
}

/** This pull request's side of the clash, as code spans for a table cell. */
function where(c: Clash, mine: string): string {
  const locs = (c.locations ?? []).filter((l) => l.laneId === mine);
  if (locs.length) return locs.map((l) => code(`${l.file}${l.line ? `:${l.line}` : ""}`, true)).join(", ");
  return c.files.length ? c.files.map((f) => code(f, true)).join(", ") : "—";
}

function headline(a: Analysis, mine: string, checked: number): string {
  const verdict = verdictOf(a);
  const withWhom = (sev: Severity) =>
    [...new Set(a.clashes.filter((c) => c.severity === sev).map((c) => others(c, mine, a.labels)))].join(
      ", ",
    );
  if (verdict === "breaks") {
    const n = a.clashes.filter((c) => c.severity === "high").length;
    return `❌ **Breaks with ${withWhom("high")}**: ${n} high-severity clash${n === 1 ? "" : "es"}.`;
  }
  if (verdict === "coordinate") return `⚠️ **Coordinate with ${withWhom("warn")}** before merging.`;
  return `✅ **Safe to merge**: no clashes with the ${checked} other open pull request${checked === 1 ? "" : "s"} into this base.`;
}

/** The sticky comment body (markdown). */
export function commentBody(
  a: Analysis,
  pull: Pull,
  checked: number,
  opts: { droppedBuilds?: boolean; notes?: readonly string[] } = {},
): string {
  const mine = laneOf(pull.number);
  const stateLine = `<!-- lanekeeper:state ${stateOf(a)} -->`;
  const lines = [MARKER, "### Lanekeeper", "", headline(a, mine, checked), ""];
  if (a.clashes.length) {
    lines.push("| Severity | Clash | With | Where |", "|---|---|---|---|");
    for (const c of a.clashes)
      lines.push(
        `| ${c.severity} | **${c.rule} ${RULE_NAMES[c.rule]}**: ${cell(c.summary)} | ${others(c, mine, a.labels)} | ${where(c, mine)} |`,
      );
    lines.push("");
  }
  if (a.plan.order.length > 1) {
    lines.push(
      `**Merge order:** ${a.plan.order.map((id) => (id === mine ? `**${a.labels[id]}** (this)` : (a.labels[id] ?? id))).join(" → ")}`,
    );
    for (const e of a.plan.edges)
      lines.push(
        `- ${a.labels[e.before] ?? e.before} before ${a.labels[e.after] ?? e.after}: ${cell(e.reason)}`,
      );
    for (const note of a.plan.notes) lines.push(`- ${cell(note)}`);
    lines.push("");
  }
  if (a.combined.length) {
    lines.push(BUILDS_HEADING);
    for (const r of a.combined)
      lines.push(`- with #${r.other}: ${combinedText(r.outcome)}${r.failure ? `: ${code(r.failure)}` : ""}`);
    lines.push("");
  } else if (opts.droppedBuilds) {
    lines.push(
      "_The base branch moved: combined build results return with this pull request's next update._",
      "",
    );
  }
  if (a.clashes.length) {
    lines.push("<details><summary>How to fix</summary>", "");
    for (const c of a.clashes)
      lines.push(`- **${c.rule}** (${others(c, mine, a.labels)}): ${cell(c.suggestion)}`);
    lines.push("", "</details>", "");
  }
  // Lanekeeper's own notes (settings the pull request changes, a fork's missing cloud token): already markdown.
  for (const note of opts.notes ?? []) lines.push(`_${note}_`, "");
  lines.push(
    `<sub>Lanekeeper checked ${pull.headSha.slice(0, 7)} against ${checked} open pull request${checked === 1 ? "" : "s"}. Code never left this workflow.</sub>`,
    stateLine,
  );
  const body = lines.join("\n");
  return body.length <= MAX_BODY
    ? body
    : `${body.slice(0, MAX_BODY - 200)}\n\n…(truncated; see the check run)\n${stateLine}`;
}

function combinedText(outcome: Analysis["combined"][number]["outcome"]): string {
  switch (outcome) {
    case "passed":
      return "passes";
    case "failed-together":
      return "**fails together** (each passes alone)";
    case "failed-alone":
      return "fails, but one of them also fails alone (not counted as a clash)";
    case "conflict":
      return "not built: git can't merge them";
    case "error":
      return "not built: the check itself failed (see the job log)";
  }
}

/** Annotations at this pull request's clash lines. */
export function annotations(a: Analysis, pull: Pull): Annotation[] {
  const mine = laneOf(pull.number);
  return a.clashes.flatMap((c) =>
    (c.locations ?? [])
      .filter((l) => l.laneId === mine)
      .map((l) => ({
        path: l.file,
        start_line: l.line ?? 1,
        end_line: l.line ?? 1,
        annotation_level: c.severity === "high" ? ("failure" as const) : ("warning" as const),
        title: `${c.rule} ${RULE_NAMES[c.rule]} with ${others(c, mine, a.labels)}`.slice(0, 255),
        message: `${c.summary}\n${c.suggestion}`,
      })),
  );
}

/** The check run; `body` is the comment body (commentBody), reused as its summary. */
export function checkRun(a: Analysis, pull: Pull, body: string, failOn: "high" | "warn" | "never"): CheckRun {
  const verdict = verdictOf(a);
  return {
    name: "Lanekeeper",
    headSha: pull.headSha,
    conclusion: shouldFail(a, failOn) ? "failure" : verdict === "safe" ? "success" : "neutral",
    title:
      verdict === "safe"
        ? "No clashes with other open pull requests"
        : `${a.clashes.length} clash${a.clashes.length === 1 ? "" : "es"} with other open pull requests`,
    summary: body.replace(MARKER, ""),
    annotations: annotations(a, pull),
  };
}

/** `::error`/`::warning` workflow commands: the fallback when the token can't create check runs (forks). */
export function workflowAnnotations(list: readonly Annotation[]): string[] {
  const data = (s: string) => s.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  const prop = (s: string) => data(s).replaceAll(":", "%3A").replaceAll(",", "%2C");
  return list.map(
    (x) =>
      `::${x.annotation_level === "failure" ? "error" : "warning"} file=${prop(x.path)},line=${x.start_line},title=${prop(x.title ?? "Lanekeeper")}::${data(x.message)}`,
  );
}
