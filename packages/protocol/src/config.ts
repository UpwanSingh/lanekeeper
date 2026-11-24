import { z } from "zod";
import { RuleIdSchema, SeveritySchema } from "./model.ts";

const DURATION_RE = /^(\d+)(ms|s|m|h|d)?$/;
const UNIT_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** Parses "45s", "30m", "2h", "1d" (a bare number means minutes) into milliseconds. */
export function parseDuration(value: string): number {
  const m = DURATION_RE.exec(value.trim());
  if (!m) throw new Error(`Invalid duration "${value}" (use e.g. 45s, 30m, 2h, 1d)`);
  return Number(m[1]) * UNIT_MS[(m[2] ?? "m") as keyof typeof UNIT_MS];
}

export const DurationSchema = z.string().regex(DURATION_RE, "duration like 45s, 30m, 2h or 1d");

export const RuleOverrideSchema = z.strictObject({
  enabled: z.boolean().default(true),
  severity: SeveritySchema.optional(),
});

export const LanekeeperConfigSchema = z.strictObject({
  /** Base ref lanes are compared against. Auto-detected (origin/HEAD → origin/main → …) when unset. */
  base: z.string().optional(),
  /** warn: never block edits. block: deny edits that introduce a high-confidence high-severity clash. */
  mode: z.enum(["warn", "block"]).default("warn"),
  languages: z.union([z.literal("auto"), z.array(z.string())]).default("auto"),
  /** Globs excluded from analysis. */
  ignore: z.array(z.string()).default([]),
  /** Minimum confidence for a clash to be reported. */
  reportThreshold: z.number().min(0).max(1).default(0.6),
  rules: z.partialRecord(RuleIdSchema, RuleOverrideSchema).default({}),
  claims: z.strictObject({ defaultTtl: DurationSchema.default("30m") }).prefault({}),
  daemon: z.strictObject({ idleTimeout: DurationSchema.default("30m") }).prefault({}),
  ci: z
    .strictObject({
      testCommand: z.string().optional(),
      buildCommand: z.string().optional(),
      maxPairs: z.number().int().min(0).max(50).default(6),
    })
    .prefault({}),
  sync: z
    .strictObject({
      enabled: z.boolean().default(false),
      /** HMAC symbol names and paths client-side before they leave the machine (enterprise). */
      hashedSymbols: z.boolean().default(false),
      /** Send the one-line session intent to the team room. Off by default: intents stay local. */
      shareIntents: z.boolean().default(false),
    })
    .prefault({}),
});
export type LanekeeperConfig = z.infer<typeof LanekeeperConfigSchema>;

export const DEFAULT_CONFIG: LanekeeperConfig = LanekeeperConfigSchema.parse({});
