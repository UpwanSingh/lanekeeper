import type { LanekeeperConfig, RuleId, Severity } from "@lanekeeper/protocol";

/** Languages parsed with tags queries only; their clashes are capped at warn until they pass the bench. */
export const TIER2_LANGS: ReadonlySet<string> = new Set([
  "go",
  "rs",
  "java",
  "kt",
  "swift",
  "rb",
  "cs",
  "php",
]);

export interface RulesConfig {
  reportThreshold: number;
  rules: Partial<Record<RuleId, { enabled: boolean; severity?: Severity }>>;
}

export function rulesConfigFrom(config: LanekeeperConfig): RulesConfig {
  return { reportThreshold: config.reportThreshold, rules: config.rules };
}
