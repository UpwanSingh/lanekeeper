---
"lanekeeper": minor
---

Budgets that act: a policy rule with `budget: { session, laneDay, agentDay }` (USD) warns an agent through its hook once its session, its lane today or its agent kind today has spent more than the cap, or blocks its edits with `effect: deny`. `agents.kinds` scopes a budget to some agents, and organization policies can set budgets for every machine.
