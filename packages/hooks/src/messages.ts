// Text Lanekeeper puts in front of a coding agent. Agents read it literally, so: the problem first, then
// where (lane, symbol, file:line), then exactly one instruction. Plain text — no emoji, no tables.
import type { Claim, Clash } from "@lanekeeper/protocol";
import { claimTargetText } from "@lanekeeper/protocol/ids";
import { RULE_NAMES } from "@lanekeeper/protocol/names";

export const BRIEF_LIMIT = 1500;

/** One clash as an agent should see it. `labels` maps lane ids to lane labels. */
export function clashMessage(clash: Clash, labels: Readonly<Record<string, string>>): string {
  const label = (id: string) => labels[id] ?? id;
  const lines = [
    `Lanekeeper: ${clash.summary}`,
    `Rule: ${clash.rule} ${RULE_NAMES[clash.rule]} (${clash.severity}, confidence ${clash.confidence})`,
  ];
  if (clash.symbols.length) lines.push(`Symbol: ${clash.symbols.join(", ")}`);
  for (const loc of clash.locations ?? [])
    lines.push(`${label(loc.laneId)}: ${loc.file}${loc.line ? `:${loc.line}` : ""}`);
  if (!clash.locations?.length && clash.files.length) lines.push(`Files: ${clash.files.join(", ")}`);
  if (clash.detail) lines.push(`Details: ${clash.detail.slice(0, 600)}`);
  lines.push(`Do this: ${clash.suggestion}`);
  return lines.join("\n");
}

export function clashMessages(clashes: readonly Clash[], labels: Readonly<Record<string, string>>): string {
  return clashes.map((c) => clashMessage(c, labels)).join("\n\n");
}

/** What a pre-edit check found, in the daemon's checkEdit shape. */
export interface CheckEditOutcome {
  decision:
    | { kind: "allow" }
    | { kind: "warn"; clashes: Clash[] }
    | { kind: "deny"; clashes: Clash[]; reason: string };
  introduced: readonly Clash[];
  policy: readonly { effect: "deny" | "warn"; message: string }[];
  labels: Readonly<Record<string, string>>;
}

const bullets = (decisions: readonly { message: string }[]) =>
  decisions.map((d) => `- ${d.message}`).join("\n");

/**
 * What to tell an agent about a pending edit, shared by the hooks and the MCP tool: a denial (repository policy
 * and, in block mode, the clashes), or the clashes and policy warnings it should know about, or nothing.
 */
export function checkEditReply(
  r: CheckEditOutcome,
  heading = "This edit would create a clash with another lane:",
): { deny: string } | { context: string } | null {
  const policyDenies = r.policy.filter((d) => d.effect === "deny");
  const policyWarns = r.policy.filter((d) => d.effect === "warn");
  if (r.decision.kind === "deny") {
    const parts: string[] = [];
    if (policyDenies.length)
      parts.push(`This edit is blocked by repository policy:\n${bullets(policyDenies)}`);
    if (r.decision.clashes.length)
      parts.push(
        `${clashMessages(r.decision.clashes, r.labels)}\n\nThis repository runs Lanekeeper in block mode. Change your approach instead of retrying the same edit.`,
      );
    return { deny: parts.join("\n\n") || r.decision.reason };
  }
  // Warn mode: no permission decision, just what the agent should know (clashes and any policy warnings).
  const parts: string[] = [];
  if (r.introduced.length) parts.push(`${heading}\n\n${clashMessages(r.introduced, r.labels)}`);
  if (policyWarns.length) parts.push(`Repository policy flags this edit:\n${bullets(policyWarns)}`);
  return parts.length ? { context: parts.join("\n\n") } : null;
}

export interface BriefLane {
  id: string;
  label: string;
  agents: { kind: string; intent?: string }[];
  changedSymbols: number;
  changedFiles: number;
}

export interface BriefInput {
  laneId: string;
  lanes: readonly BriefLane[];
  clashes: readonly Clash[];
  claims: readonly Claim[];
}

const short = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

/** One lane as an agent sees it: who works there, on what, and how much has changed. */
export function laneLine(l: BriefLane, you = false): string {
  const who =
    l.agents.map((a) => (a.intent ? `${a.kind} ("${short(a.intent, 80)}")` : a.kind)).join(", ") ||
    "no agent";
  return `- Lane ${l.label}${you ? " (you)" : ""}: ${who}; ${l.changedSymbols} changed symbols in ${l.changedFiles} files.`;
}

/** One claim as an agent sees it. */
export function claimLine(c: Claim, labels: Readonly<Record<string, string>>): string {
  return `- ${short(claimTargetText(c.target), 80)} (${c.mode}) by ${labels[c.laneId] ?? c.laneId}: "${short(c.intent, 80)}"`;
}

const RULES_FOR_AGENTS = [
  "1. Check before editing shared APIs (exported functions, types, routes): Lanekeeper warns when another lane depends on them.",
  '2. Claim before large refactors: run `lk claim <path-or-file#symbol> -m "what you are doing"`.',
  "3. If unsure what other lanes are doing, run `lk status`.",
];

/**
 * Start-of-session brief for the agent in `laneId`: other active lanes and what they're doing, open clashes
 * involving this lane, active claims, and the three working rules. Trimmed to stay under BRIEF_LIMIT.
 */
export function sessionBrief(input: BriefInput): string {
  const labels = Object.fromEntries(input.lanes.map((l) => [l.id, l.label]));
  const intro = ["Lanekeeper: other agents work on this repository in parallel lanes."];
  const tail = ["Working rules:", ...RULES_FOR_AGENTS];
  const others = input.lanes.filter(
    (l) => l.id !== input.laneId && (l.agents.length > 0 || l.changedFiles > 0),
  );
  if (others.length === 0) intro.push("No other lane is active right now.");

  // Fill the budget in priority order — this lane's clashes, then other lanes, then claims — and always keep
  // the intro and the working rules.
  let budget = BRIEF_LIMIT - [...intro, ...tail].join("\n").length - 1;
  /** As many of `lines` as fit (at most `max`), then an overflow note for the rest if that fits. */
  const take = (lines: string[], overflow: (n: number) => string, max = lines.length): string[] => {
    const kept: string[] = [];
    for (const [i, line] of lines.entries()) {
      const rest = lines.length - i - 1;
      const reserve = rest > 0 ? overflow(rest).length + 1 : 0;
      if (i >= max || line.length + 1 + reserve > budget) {
        const note = overflow(lines.length - i);
        if (note.length + 1 <= budget) {
          kept.push(note);
          budget -= note.length + 1;
        }
        break;
      }
      kept.push(line);
      budget -= line.length + 1;
    }
    return kept;
  };

  // Staged so no section can starve the others: a first look at this lane's clashes, then other lanes and
  // claims (bounded), then the rest of the clashes.
  const mine = input.clashes.filter((c) => c.state === "open" && c.lanes.includes(input.laneId));
  const clashItems = mine.map((c) => `- ${c.severity.toUpperCase()} ${c.rule}: ${short(c.summary, 220)}`);
  const firstClashes = clashItems.slice(0, 2);
  const clashLines = mine.length
    ? take([`Open clashes involving this lane (${mine.length}):`, ...firstClashes], () => "")
    : [];
  const laneLines = take(
    others.map((l) => laneLine(l)),
    (n) => `- … ${n} more lanes (run lk status)`,
    6,
  );
  const claims = input.claims.filter((c) => c.laneId !== input.laneId);
  const claimItems = claims.map((c) => claimLine(c, labels));
  const claimLines = claims.length
    ? take(
        ["Claimed by other lanes (avoid editing):", ...claimItems],
        (n) => `- … ${n} more claims (run lk status)`,
        6,
      )
    : [];
  if (clashItems.length > firstClashes.length)
    clashLines.push(...take(clashItems.slice(firstClashes.length), (n) => `- … ${n} more (run lk clashes)`));
  return [...intro, ...laneLines, ...claimLines, ...clashLines, ...tail].join("\n");
}
