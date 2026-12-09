// The clash rules in plain language (PLAN.md §10), shared by the home page and the rules reference.
import { RULE_NAMES, type RuleId } from "@lanekeeper/protocol/names";

export interface RuleDoc {
  id: RuleId;
  name: string;
  /** What happens, in one sentence. */
  catches: string;
  severity: "high" | "warn" | "high or warn";
  example: { a: string; b: string };
  /** Where it's detected. */
  where: "local and CI" | "local only" | "CI only";
}

const rule = (id: RuleId, d: Omit<RuleDoc, "id" | "name">): RuleDoc => ({ id, name: RULE_NAMES[id], ...d });

export const RULES: RuleDoc[] = [
  rule("R2", {
    catches: "One lane changes a function's signature while another lane adds a call in the old form.",
    severity: "high or warn",
    example: { a: "login(user) becomes login(user, opts)", b: "adds login(user) in report.ts" },
    where: "local and CI",
  }),
  rule("R3", {
    catches: "One lane removes or renames something another lane starts using.",
    severity: "high",
    example: { a: "deletes formatDate()", b: "imports formatDate() in invoice.ts" },
    where: "local and CI",
  }),
  rule("R1", {
    catches: "Both lanes change the same function, class or type in different ways.",
    severity: "high or warn",
    example: { a: "rewrites the body of charge()", b: "adds a retry to charge()" },
    where: "local and CI",
  }),
  rule("R4", {
    catches: "Both lanes edit the same lines of a file; confirmed with an in-memory git merge.",
    severity: "high or warn",
    example: { a: "edits lines 40–52 of config.ts", b: "edits lines 48–60 of config.ts" },
    where: "local and CI",
  }),
  rule("R5", {
    catches: "A lane edits code another lane has claimed for a refactor.",
    severity: "high or warn",
    example: { a: 'claims src/auth/** "moving to sessions"', b: "edits src/auth/token.ts" },
    where: "local only",
  }),
  rule("R6", {
    catches:
      "One lane changes the shape of a type or class another lane starts using. Adding only optional members doesn't count.",
    severity: "warn",
    example: { a: "adds a required field to User", b: "builds a User object in seed.ts" },
    where: "local and CI",
  }),
  rule("R7", {
    catches: "Both lanes add database migrations with the same number, or interleaved on the same table.",
    severity: "high or warn",
    example: { a: "adds 0042_add_plan.sql", b: "adds 0042_add_teams.sql" },
    where: "local and CI",
  }),
  rule("R8", {
    catches: "Both lanes change the same dependency to different versions, or both change a lockfile.",
    severity: "warn",
    example: { a: "react 18.3", b: "react 19.0" },
    where: "local and CI",
  }),
  rule("R9", {
    catches: "Both lanes add the same route, or the same environment variable with different values.",
    severity: "warn",
    example: { a: "adds GET /users/:id", b: "adds GET /users/:id" },
    where: "local and CI",
  }),
  rule("R11", {
    catches:
      "A change to a package's public API breaks code in another repository of your organization that uses it (Team plan).",
    severity: "high or warn",
    example: {
      a: "acme/auth: login(user) becomes login(user, opts)",
      b: "acme/web calls login(user) in 7 places",
    },
    where: "local and CI",
  }),
  rule("R10", {
    catches: "Two pull requests build and test fine alone but fail together.",
    severity: "high",
    example: { a: "lowers max to 5", b: "raises min to 6" },
    where: "CI only",
  }),
];
