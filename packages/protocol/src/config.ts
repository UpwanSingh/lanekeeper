import { z } from "zod";
import { RULE_IDS, SeveritySchema } from "./model.js";

/** Parse "30m", "2h", "45s", "1d" into milliseconds. Throws on anything else. */
export function parseDuration(input: string): number {
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(input.trim());
  if (!m) throw new Error(`invalid duration: ${JSON.stringify(input)} (expected e.g. 30m, 2h, 45s, 1d)`);
  const n = Number(m[1]);
  const unit = m[2] as "ms" | "s" | "m" | "h" | "d";
  const mult = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit];
  return n * mult;
}

export const DurationSchema = z.string().refine(
  (s) => {
    try {
      parseDuration(s);
      return true;
    } catch {
      return false;
    }
  },
  { message: "expected a duration like 30m, 2h, 45s" },
);

export const MODES = ["warn", "block"] as const;
export const ModeSchema = z.enum(MODES);
export type Mode = z.infer<typeof ModeSchema>;

export const LANGUAGE_IDS = [
  "ts",
  "tsx",
  "js",
  "py",
  "go",
  "rs",
  "java",
  "kt",
  "swift",
  "rb",
  "cs",
  "php",
] as const;
export const LanguageIdSchema = z.enum(LANGUAGE_IDS);
export type LanguageId = z.infer<typeof LanguageIdSchema>;

export const RuleConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    severity: SeveritySchema.optional(),
    /** Report threshold override for this rule (0..1). */
    minConfidence: z.number().min(0).max(1).optional(),
  })
  .strict();
export type RuleConfig = z.infer<typeof RuleConfigSchema>;

const RulesMapSchema = z
  .object(
    Object.fromEntries(RULE_IDS.map((id) => [id, RuleConfigSchema.optional()])) as Record<
      (typeof RULE_IDS)[number],
      z.ZodOptional<typeof RuleConfigSchema>
    >,
  )
  .strict();

/** `.lanekeeper/config.yml` (PLAN §13). Unknown keys are rejected so typos surface. */
export const ConfigSchema = z
  .object({
    base: z.string().default("auto"),
    mode: ModeSchema.default("warn"),
    languages: z.union([z.literal("auto"), z.array(LanguageIdSchema)]).default("auto"),
    ignore: z.array(z.string()).default([]),
    /** Global report threshold (PLAN §10): clashes below this confidence are not reported. */
    minConfidence: z.number().min(0).max(1).default(0.6),
    rules: RulesMapSchema.default(() => Object.fromEntries(RULE_IDS.map((id) => [id, { enabled: true }]))),
    claims: z
      .object({ defaultTtl: DurationSchema.default("30m") })
      .strict()
      .default(() => ({ defaultTtl: "30m" })),
    ci: z
      .object({
        testCommand: z.string().optional(),
        buildCommand: z.string().optional(),
        maxPairs: z.number().int().min(0).max(50).default(6),
      })
      .strict()
      .default(() => ({ maxPairs: 6 })),
    sync: z
      .object({ enabled: z.boolean().default(false), hashedSymbols: z.boolean().default(false) })
      .strict()
      .default(() => ({ enabled: false, hashedSymbols: false })),
    telemetry: z.boolean().default(false),
  })
  .strict();
export type Config = z.infer<typeof ConfigSchema>;
export type ConfigInput = z.input<typeof ConfigSchema>;

export function defaultConfig(): Config {
  return ConfigSchema.parse({});
}
