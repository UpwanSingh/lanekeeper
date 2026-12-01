# 0031 — Where AI is allowed: around the deterministic core, never in it

- Status: proposed
- Date: 2026-12-01

## Context

The owner wants AI used where it solves real pain for paying teams. PLAN.md §2 principle 5 keeps clash
detection rule-based ("No LLM calls in the core path"), principle 4 keeps code off our servers, and §1 says
Lanekeeper is not a coding agent and not an AI code reviewer. v3 (docs/plan/PLAN-V3.md) adds features that act:
review triage, a landing queue, a repair loop and a lane planner. Some of them benefit from a model.

## Decision

1. Detection, confidence, severities, triage tiers and the merge plan stay deterministic. No model call there.
2. Model use is opt-in and bring-your-own: the customer's own coding agent (headless CLI) or their own model key,
   run on the developer's machine or in the customer's CI. Lanekeeper's servers never call a model and never
   receive code or prompts.
3. Every model output that changes code is verified by the deterministic engine (the clash is gone, no new
   clash) and by the customer's build and tests on the combined tree before it can land. Failures and timeouts
   fail open: nothing lands, a human is told.
4. Generated text (PR summaries, task-to-symbol suggestions) is labelled as generated, shown beside the facts it
   was written from, and off by default.
5. We don't judge code quality. Triage reports facts the engine computed (API changes, their users, special
   changes, clashes, policy tags), not opinions.

## Consequences

- Principle 5 is unchanged for the core; this ADR scopes where "optional" model use may live.
- Every AI-touching feature needs a test with a scripted fake agent/model so CI stays deterministic.
- The website must never imply Lanekeeper's own AI reads customer code.
