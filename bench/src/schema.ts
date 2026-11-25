import { RuleIdSchema, SeveritySchema } from "@lanekeeper/protocol";
import { z } from "zod";

export const EditSchema = z.union([
  z.strictObject({ file: z.string(), replace: z.strictObject({ from: z.string(), to: z.string() }) }),
  z.strictObject({ file: z.string(), append: z.string() }),
  z.strictObject({ file: z.string(), write: z.string() }),
  z.strictObject({ file: z.string(), delete: z.literal(true) }),
  z.strictObject({ file: z.string(), rename: z.string() }),
]);
export type Edit = z.infer<typeof EditSchema>;

export const LaneSchema = z.strictObject({
  edits: z.array(EditSchema).default([]),
  /** Commit the lane's edits instead of leaving them in the working tree. */
  commit: z.boolean().default(false),
  claims: z
    .array(
      z.strictObject({
        target: z.string(),
        intent: z.string(),
        mode: z.enum(["soft", "exclusive"]).default("soft"),
      }),
    )
    .default([]),
});

export const ExpectedClashSchema = z.strictObject({
  rule: RuleIdSchema,
  severity: SeveritySchema,
  /** Each listed symbol must appear in the reported clash. */
  symbols: z.array(z.string()).optional(),
  /** Lane names (keys of `lanes`) involved, in any order. */
  lanes: z.tuple([z.string(), z.string()]).optional(),
});

export const ScenarioSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  lang: z.string(),
  description: z.string().optional(),
  /** Set for realistic scenarios derived from open-source code (attributed in bench/NOTICE). */
  source: z
    .strictObject({
      repo: z.string(),
      license: z.enum(["MIT", "Apache-2.0"]),
      ref: z.string(),
      paths: z.array(z.string()),
    })
    .optional(),
  base: z.strictObject({ files: z.record(z.string(), z.string()), config: z.string().optional() }),
  lanes: z.record(z.string().regex(/^[a-z][a-z0-9]*$/), LaneSchema),
  expect: z.strictObject({ clashes: z.array(ExpectedClashSchema).default([]) }),
});
export type Scenario = z.infer<typeof ScenarioSchema>;
export type ExpectedClash = z.infer<typeof ExpectedClashSchema>;
