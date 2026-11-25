import type { Clash, Decision } from "@lanekeeper/protocol";

export interface DecideOptions {
  /** Ids of clashes that the pending edit introduces (absent before it). Only these can block. */
  introduced?: ReadonlySet<string>;
}

/**
 * Hook decision for an edit in `laneId`. Warn mode never denies. Block mode denies only for clashes this
 * edit introduces that are high severity with confidence ≥ 0.9; everything else is surfaced as a warning.
 */
export function decide(
  laneId: string,
  clashes: readonly Clash[],
  mode: "warn" | "block",
  opts: DecideOptions = {},
): Decision {
  const relevant = clashes.filter((c) => c.state === "open" && c.lanes.includes(laneId));
  if (relevant.length === 0) return { kind: "allow" };
  if (mode === "block") {
    const blocking = relevant.filter(
      (c) => c.severity === "high" && c.confidence >= 0.9 && opts.introduced?.has(c.id),
    );
    if (blocking.length > 0) {
      return {
        kind: "deny",
        clashes: blocking,
        reason: blocking.map((c) => `${c.summary}\n${c.suggestion}`).join("\n\n"),
      };
    }
  }
  return { kind: "warn", clashes: relevant };
}
