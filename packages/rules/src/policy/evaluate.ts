// Evaluating a policy (PLAN.md §23). Pure: the same evaluator runs in hooks, the MCP check, CI and
// `lk policy test`, so a decision is identical wherever it is made.
import type { AgentKind, ClaimMode, ClaimTarget } from "@lanekeeper/protocol";
import { parseSymbolId } from "@lanekeeper/protocol";
import { compileGlob } from "../glob.ts";
import type { Policy, PolicyRule } from "./schema.ts";

export interface HeldClaim {
  mode: ClaimMode;
  target: ClaimTarget;
}

export interface PolicyEditContext {
  /** Repo-relative path of the file being edited. */
  file: string;
  /** The symbol being edited, when known (symbol-match rules need it). */
  symbolId?: string;
  agentKind: AgentKind;
  /** The lane making the edit. */
  laneId: string;
  /** Claims this lane holds right now. */
  heldClaims: HeldClaim[];
  /** Every lane touching the repo (including this one) and the files it changes, for `limit`. */
  lanes: { laneId: string; files: string[] }[];
}

export interface PolicyDecision {
  ruleId: string;
  effect: "deny" | "warn";
  message: string;
}

const matchesAny = (globs: string[] | undefined, value: string): boolean =>
  globs?.some((g) => compileGlob(g).test(value)) ?? false;

/** Whether a rule's `match` selects this edit (no `match` means every path). */
function ruleMatches(rule: PolicyRule, ctx: PolicyEditContext): boolean {
  if (rule.ci || rule.budget) return false; // ci and budget rules are evaluated separately, never on an edit
  const m = rule.match;
  if (!m || (!m.paths && !m.symbols)) return true;
  if (matchesAny(m.paths, ctx.file)) return true;
  if (ctx.symbolId && matchesAny(m.symbols, ctx.symbolId)) return true;
  return false;
}

function appliesToAgent(rule: PolicyRule, kind: AgentKind): boolean {
  const kinds = rule.agents?.kinds;
  return !kinds || kinds.includes("*") || kinds.includes(kind);
}

/**
 * Whether a held claim covers this edit. A path claim covers a file matching its glob. A symbol claim covers
 * the specific symbol (when the edit names one), or any edit to the same file when the edit has no symbol id
 * (a whole-file rule): holding some other symbol in the same file does not cover a rule that targets a symbol.
 */
function claimCovers(claim: HeldClaim, ctx: PolicyEditContext): boolean {
  if (claim.target.type === "path") return compileGlob(claim.target.glob).test(ctx.file);
  const claimFile = parseSymbolId(claim.target.symbolId)?.file;
  if (claimFile !== ctx.file) return false;
  return ctx.symbolId === undefined || claim.target.symbolId === ctx.symbolId;
}

const MODE_RANK: Record<ClaimMode, number> = { soft: 1, exclusive: 2 };

/** Policy decisions for a pending edit, in rule order. */
export function evaluateEdit(policy: Policy, ctx: PolicyEditContext): PolicyDecision[] {
  const out: PolicyDecision[] = [];
  for (const rule of policy.rules) {
    if (!ruleMatches(rule, ctx) || !appliesToAgent(rule, ctx.agentKind)) continue;

    if (rule.require) {
      const need = MODE_RANK[rule.require.claim];
      const held = ctx.heldClaims.some((c) => MODE_RANK[c.mode] >= need && claimCovers(c, ctx));
      if (!held)
        out.push({
          ruleId: rule.id,
          effect: rule.effect ?? "deny",
          message:
            rule.message ??
            `This path needs ${article(rule.require.claim)} ${rule.require.claim} claim before editing.`,
        });
    }

    if (rule.limit) {
      const match = rule.match;
      const touching = new Set(
        ctx.lanes.filter((l) => l.files.some((f) => filesMatch(match, f))).map((l) => l.laneId),
      );
      touching.add(ctx.laneId);
      if (touching.size > rule.limit.concurrentLanes)
        out.push({
          ruleId: rule.id,
          effect: rule.effect ?? "warn",
          message:
            rule.message ??
            `This area allows ${rule.limit.concurrentLanes} lane${rule.limit.concurrentLanes === 1 ? "" : "s"} at a time; ${touching.size} are editing it.`,
        });
    }

    // A plain effect rule (no require/limit) fires on every matching edit.
    if (rule.effect && !rule.require && !rule.limit)
      out.push({
        ruleId: rule.id,
        effect: rule.effect,
        message: rule.message ?? defaultMessage(rule.effect),
      });
  }
  return out;
}

/** The file part of a symbol-id glob (`lang:file#qualifiedName`): everything between the first `:` and `#`. */
function fileOfSymbolGlob(glob: string): string | null {
  const m = /^[^:]+:([^#]+)#/.exec(glob);
  return m?.[1] ?? null;
}

/** Whether a rule's `match` selects the lane-file `file`, for the `limit` check. */
function filesMatch(match: PolicyRule["match"], file: string): boolean {
  if (!match || (!match.paths && !match.symbols)) return true;
  if (matchesAny(match.paths, file)) return true;
  // A symbol glob names at most one file; the lane "touches" it if it edits that file.
  return (match.symbols ?? []).some((g) => fileOfSymbolGlob(g) === file);
}

const article = (word: string) => (/^[aeiou]/i.test(word) ? "an" : "a");
const defaultMessage = (effect: "deny" | "warn") =>
  effect === "deny"
    ? "This edit is blocked by repository policy."
    : "This edit is flagged by repository policy.";

export interface CiPolicy {
  requireCombinedCheck: boolean;
  /** Ids of the ci rules that asked for it. */
  rules: string[];
}

/** The CI obligations of a policy (evaluated by the GitHub Action). */
export function evaluateCi(policy: Policy): CiPolicy {
  const rules = policy.rules.filter((r) => r.ci?.requireCombinedCheck).map((r) => r.id);
  return { requireCombinedCheck: rules.length > 0, rules };
}

/**
 * The rules that need a person to approve a change before it lands (`ci.requireApproval`), in rule order: those whose
 * paths match a changed file or whose symbols match a changed symbol, and those without a match for any change. Their
 * ids become the change's triage policy tags (policy_requires_review), so the Action and the landing queue wait.
 */
export function approvalRules(policy: Policy, change: { files: string[]; symbols: string[] }): string[] {
  if (!change.files.length && !change.symbols.length) return [];
  return policy.rules
    .filter((rule) => {
      if (!rule.ci?.requireApproval) return false;
      const m = rule.match;
      if (!m || (!m.paths && !m.symbols)) return true;
      return (
        change.files.some((f) => matchesAny(m.paths, f)) ||
        change.symbols.some((s) => matchesAny(m.symbols, s))
      );
    })
    .map((rule) => rule.id);
}

/** What has been spent, in USD, when an agent is about to act: its session, its lane today, its agent kind today. */
export interface SpendContext {
  agentKind: AgentKind;
  spent: { session: number; laneDay: number; agentDay: number };
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/**
 * Budget decisions (`budget` rules): one per rule whose cap the spending has gone over, checked session, then lane,
 * then agent kind. A warning by default; `effect: deny` blocks the agent's edits until a person raises the cap.
 */
export function evaluateSpend(policy: Policy, ctx: SpendContext): PolicyDecision[] {
  const out: PolicyDecision[] = [];
  for (const rule of policy.rules) {
    const b = rule.budget;
    if (!b || !appliesToAgent(rule, ctx.agentKind)) continue;
    const { session, laneDay, agentDay } = ctx.spent;
    const over =
      b.session !== undefined && session > b.session
        ? `This session has spent ${usd(session)}; the policy allows ${usd(b.session)} a session.`
        : b.laneDay !== undefined && laneDay > b.laneDay
          ? `This lane has spent ${usd(laneDay)} today; the policy allows ${usd(b.laneDay)} a day.`
          : b.agentDay !== undefined && agentDay > b.agentDay
            ? `${ctx.agentKind} agents have spent ${usd(agentDay)} today in this repository; the policy allows ${usd(b.agentDay)} a day.`
            : null;
    if (over) out.push({ ruleId: rule.id, effect: rule.effect ?? "warn", message: rule.message ?? over });
  }
  return out;
}
