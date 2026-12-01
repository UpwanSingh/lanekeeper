---
"lanekeeper": minor
---

Policies can require a person: a rule with `ci: { requireApproval: true }` (optionally matched on paths or symbols) marks every pull request it matches as needing a human, in the Action's triage and in the landing queue, which then waits for an approving review. The landing queue also picks up after a cancelled run without losing or double-merging a pull request.
