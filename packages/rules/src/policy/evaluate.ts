// Evaluating a policy (PLAN.md §23). Pure: the same evaluator runs in hooks, the MCP check, CI and
// `lk policy test`, so a decision is identical wherever it is made.
import type { AgentKind, ClaimMode, ClaimTarget } from "@lanekeeper/protocol";
import { parseSymbolId } from "@lanekeeper/protocol";
import { globToRegExp } from "../glob.ts";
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
  globs !== undefined && globs.some((g) => globToRegExp(g).test(value));

/** Whether a rule's `match` selects this edit (no `match` means every path). */
function ruleMatches(rule: PolicyRule, ctx: PolicyEditContext): boolean {
  if (rule.ci) return false; // ci rules are evaluated separately, never on an edit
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

/** The file a claim is about (its glob for a path claim, its symbol's file for a symbol claim). */
function claimCovers(claim: HeldClaim, file: string): boolean {
  if (claim.target.type === "path") return globToRegExp(claim.target.glob).test(file);
  return parseSymbolId(claim.target.symbolId)?.file === file;
}

const MODE_RANK: Record<ClaimMode, number> = { soft: 1, exclusive: 2 };

/** Policy decisions for a pending edit, in rule order. */
export function evaluateEdit(policy: Policy, ctx: PolicyEditContext): PolicyDecision[] {
  const out: PolicyDecision[] = [];
  for (const rule of policy.rules) {
    if (!ruleMatches(rule, ctx) || !appliesToAgent(rule, ctx.agentKind)) continue;

    if (rule.require) {
      const need = MODE_RANK[rule.require.claim];
      const held = ctx.heldClaims.some((c) => MODE_RANK[c.mode] >= need && claimCovers(c, ctx.file));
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

function filesMatch(match: PolicyRule["match"], file: string): boolean {
  if (!match || (!match.paths && !match.symbols)) return true;
  return matchesAny(match.paths, file);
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
