// The lane planner (M18, ADR 0034): pure TypeScript, so the CLI, the MCP server and tests run the same planner.

export { type Mentions, mentionsIn, type PlanOptions, type PlanResolver, planLanes } from "./plan.ts";
export { PlanInputError, parseTasks } from "./tasks.ts";
