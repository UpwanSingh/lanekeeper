// Signal marks (DESIGN.md §6): severity badges and verdict shapes, never emoji and never color alone.
import { RULE_NAMES, type RuleId } from "@lanekeeper/protocol";
import type { Severity, Verdict } from "../api.ts";

export const SEVERITY_TEXT: Record<Severity, string> = { high: "High", warn: "Warn", info: "Info" };

export function SeverityBadge({ severity }: { severity: Severity }) {
  return <span className={`badge badge-${severity}`}>{SEVERITY_TEXT[severity]}</span>;
}

export function RuleBadge({ rule, severity }: { rule: string; severity: Severity }) {
  const name = rule in RULE_NAMES ? RULE_NAMES[rule as RuleId] : "";
  return (
    <span className={`badge badge-${severity}`}>
      {rule}
      {name ? ` ${name}` : ""}
    </span>
  );
}

/** Octagon = stop (high/breaks), triangle = caution (warn/coordinate), circle = go or info. */
export function SignalShape({
  kind,
  size = 16,
}: {
  kind: "stop" | "caution" | "go" | "info";
  size?: number;
}) {
  const s = size;
  const c = s / 2;
  const fill = { stop: "var(--red)", caution: "var(--amber)", go: "var(--green)", info: "var(--blue)" }[kind];
  if (kind === "stop") {
    const k = s * 0.29;
    return (
      <svg width={s} height={s} viewBox={`0 0 ${s} ${s}`} aria-hidden="true">
        <polygon
          points={`${k},0 ${s - k},0 ${s},${k} ${s},${s - k} ${s - k},${s} ${k},${s} 0,${s - k} 0,${k}`}
          fill={fill}
        />
      </svg>
    );
  }
  if (kind === "caution")
    return (
      <svg width={s} height={s} viewBox={`0 0 ${s} ${s}`} aria-hidden="true">
        <polygon points={`${c},1 ${s},${s - 1} 0,${s - 1}`} fill={fill} />
      </svg>
    );
  return (
    <svg width={s} height={s} viewBox={`0 0 ${s} ${s}`} aria-hidden="true">
      <circle cx={c} cy={c} r={c - 1} fill={fill} />
    </svg>
  );
}

export const severityShape = (s: Severity) => (s === "high" ? "stop" : s === "warn" ? "caution" : "info");

const VERDICT_TEXT: Record<Verdict, string> = {
  safe: "Safe to merge",
  coordinate: "Coordinate first",
  breaks: "Breaks with another PR",
};

export function VerdictLine({ verdict }: { verdict: Verdict }) {
  return (
    <span className="verdict">
      <SignalShape kind={verdict === "breaks" ? "stop" : verdict === "coordinate" ? "caution" : "go"} />
      {VERDICT_TEXT[verdict]}
    </span>
  );
}

/** A dashed lane-marking divider (DESIGN.md §5; at most two per page). */
export function LaneDivider() {
  return (
    <svg className="divider" width="100%" height="4" aria-hidden="true">
      <line x1="0" y1="2" x2="100%" y2="2" />
    </svg>
  );
}

const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

/** "3 minutes ago", for timestamps in tables. */
export function Ago({ at }: { at: string }) {
  const s = (Date.parse(at) - Date.now()) / 1000;
  const [n, unit]: [number, Intl.RelativeTimeFormatUnit] =
    Math.abs(s) < 60
      ? [s, "second"]
      : Math.abs(s) < 3600
        ? [s / 60, "minute"]
        : Math.abs(s) < 86_400
          ? [s / 3600, "hour"]
          : [s / 86_400, "day"];
  return (
    <time dateTime={at} title={new Date(at).toLocaleString()}>
      {rtf.format(Math.round(n), unit)}
    </time>
  );
}
