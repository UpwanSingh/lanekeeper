import { z } from "zod";
import { GlobSchema, RuleIdSchema, SeveritySchema } from "./model.ts";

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

/** USD per million tokens for one model (the shape of `packages/rules/pricing.json` entries). */
const ModelRateConfigSchema = z.strictObject({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
});

/** `.lanekeeper/config.yml`. Field descriptions are published as the config reference on the website. */
export const LanekeeperConfigSchema = z.strictObject({
  base: z
    .string()
    .optional()
    .describe(
      "Branch lanes are compared against. Auto-detected (origin/HEAD, then origin/main, …) when unset.",
    ),
  mode: z
    .enum(["warn", "block"])
    .default("warn")
    .describe("warn: tell agents about clashes. block: deny edits that would create a high-severity clash."),
  languages: z
    .union([z.literal("auto"), z.array(z.string())])
    .default("auto")
    .describe("Reserved: every supported language is analyzed today, whatever this says."),
  ignore: z
    .array(GlobSchema)
    .max(1000)
    .default([])
    .describe('Globs left out of analysis, e.g. ["**/*.generated.ts"].'),
  reportThreshold: z
    .number()
    .min(0)
    .max(1)
    .default(0.6)
    .describe("Minimum confidence for a clash to be reported."),
  rules: z
    .partialRecord(RuleIdSchema, RuleOverrideSchema)
    .default({})
    .describe(
      "Per-rule overrides by rule id (R1–R9, R11): enabled, severity. R10 comes from CI and isn't affected.",
    ),
  claims: z
    .strictObject({
      defaultTtl: DurationSchema.default("30m").describe("How long a claim lasts unless renewed by edits."),
    })
    .prefault({}),
  daemon: z
    .strictObject({
      idleTimeout: DurationSchema.default("30m").describe(
        "The daemon stops after this long without activity.",
      ),
    })
    .prefault({}),
  ci: z
    .strictObject({
      testCommand: z.string().optional().describe("Test command for the GitHub Action's combined check."),
      buildCommand: z.string().optional().describe("Build command for the GitHub Action's combined check."),
      maxPairs: z
        .number()
        .int()
        .min(0)
        .max(50)
        .default(6)
        .describe("Most pull request pairs the Action builds and tests together."),
    })
    .prefault({}),
  cost: z
    .strictObject({
      pricing: z
        .record(z.string().min(1).max(100), ModelRateConfigSchema)
        .default({})
        .describe(
          "Your rates, USD per million tokens, by model id or id prefix: { input, output, cacheRead, cacheWrite }. They replace the built-in estimates for those models.",
        ),
      acceptReportedUsage: z
        .boolean()
        .default(false)
        .describe(
          "Let agents without a readable transcript report their token usage through the MCP tool lanekeeper_report_usage.",
        ),
    })
    .prefault({}),
  pushedBranches: z
    .boolean()
    .default(true)
    .describe(
      "Compare your lanes with teammates' recently pushed branches (remote-tracking refs from your own git fetch; nothing is fetched or sent). Off: only lanes on this machine, and other machines' with team sync.",
    ),
  sync: z
    .strictObject({
      enabled: z
        .boolean()
        .default(false)
        .describe(
          "Sync lanes with your team (Team plan): with this on, linked machines (lk sync on) share their lanes.",
        ),
      hashedSymbols: z
        .boolean()
        .default(false)
        .describe(
          "Send symbol names, paths, branches and lane names hashed with the team key in .lanekeeper/sync.key (lk sync key), so the server sees only hashes. Without the key, team sync stays off rather than send plain names.",
        ),
      shareIntents: z
        .boolean()
        .default(false)
        .describe(
          "Ignored here: sharing each session's one-line intent with the team is a per-developer opt-in, read only from the clone's own .git/lanekeeper/sync.json, so a committed config can't turn it on for everyone. Off by default: intents stay local.",
        ),
    })
    .prefault({}),
});
export type LanekeeperConfig = z.infer<typeof LanekeeperConfigSchema>;

export const DEFAULT_CONFIG: LanekeeperConfig = LanekeeperConfigSchema.parse({});
