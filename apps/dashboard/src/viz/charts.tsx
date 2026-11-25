// Small inline-SVG charts. Severity colors are signal colors (meaning, not decoration) and always come with a
// shape and a label; every chart has a table or text equivalent.
import { useState } from "react";
import type { Severity } from "../api.ts";
import { SEVERITY_TEXT, SignalShape, severityShape } from "../ui/marks.tsx";
import type { DayCounts } from "./history.ts";

/** A 7-point trend line for a table cell; the last value is marked and stated in text. */
export function Sparkline({ values, label }: { values: number[]; label: string }) {
  const w = 96;
  const h = 24;
  const max = Math.max(1, ...values);
  const x = (i: number) => 3 + (i * (w - 6)) / Math.max(1, values.length - 1);
  const y = (v: number) => h - 3 - (v / max) * (h - 6);
  const total = values.reduce((a, b) => a + b, 0);
  const last = values.at(-1) ?? 0;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
      <svg className="spark" width={w} height={h} role="img" aria-label={`${label}: ${values.join(", ")}`}>
        <polyline points={values.map((v, i) => `${x(i)},${y(v)}`).join(" ")} />
        <circle cx={x(values.length - 1)} cy={y(last)} r={3} />
      </svg>
      <span className="mono small">{total}</span>
    </span>
  );
}

const ORDER: Severity[] = ["high", "warn", "info"];

/** Clashes opened per day, stacked by severity (high at the baseline), with a hover/focus tooltip per day. */
export function SeverityBars({ days }: { days: DayCounts[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const w = 720;
  const h = 200;
  const pad = { l: 32, r: 8, t: 12, b: 24 };
  const max = Math.max(4, ...days.map((d) => d.total));
  const step = Math.ceil(max / 4);
  const top = step * 4;
  const band = (w - pad.l - pad.r) / days.length;
  const bar = Math.min(24, Math.max(3, band - 4));
  const y = (v: number) => pad.t + (h - pad.t - pad.b) * (1 - v / top);
  const labelEvery = Math.ceil(days.length / 8);
  const d = hover === null ? null : days[hover];
  return (
    <figure style={{ margin: 0, position: "relative", maxWidth: w }}>
      <svg
        className="chart"
        viewBox={`0 0 ${w} ${h}`}
        width="100%"
        role="img"
        aria-label="Clashes opened per day by severity; the table below has the numbers."
      >
        {[0, 1, 2, 3, 4].map((i) => (
          <g key={i}>
            <line className="grid" x1={pad.l} x2={w - pad.r} y1={y(i * step)} y2={y(i * step)} />
            <text x={pad.l - 6} y={y(i * step) + 4} textAnchor="end">
              {i * step}
            </text>
          </g>
        ))}
        {days.map((day, i) => {
          const cx = pad.l + band * i + band / 2;
          let base = 0;
          const segs = ORDER.filter((s) => day[s] > 0).map((s, k, all) => {
            const y0 = y(base);
            base += day[s];
            const y1 = y(base);
            // 2px surface gap between stacked segments; the top segment gets the rounded data end.
            const gap = k > 0 ? 2 : 0;
            const height = Math.max(1, y0 - y1 - gap);
            const isTop = k === all.length - 1;
            return (
              <path
                key={s}
                className={`bar-${s}`}
                d={roundedTop(cx - bar / 2, y1, bar, height, isTop ? Math.min(4, height / 2, bar / 2) : 0)}
              />
            );
          });
          return (
            <g key={day.day}>
              {segs}
              {i % labelEvery === 0 ? (
                <text x={cx} y={h - 6} textAnchor="middle">
                  {day.day.slice(5)}
                </text>
              ) : null}
              {/* biome-ignore lint/a11y/noInteractiveElementToNoninteractiveRole: a focusable picture of one day; focus only shows its tooltip. */}
              <rect
                className="hover"
                x={pad.l + band * i}
                y={pad.t}
                width={band}
                height={h - pad.t - pad.b}
                tabIndex={0}
                role="img"
                aria-label={`${day.day}: ${day.total} clashes, ${day.high} high, ${day.warn} warn, ${day.info} info`}
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover(null)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
              />
            </g>
          );
        })}
      </svg>
      {d && hover !== null ? (
        <div
          className="tooltip"
          style={{
            left: `${((pad.l + band * hover + band / 2) / w) * 100}%`,
            top: `${(y(d.total) / h) * 100}%`,
          }}
        >
          {d.day}: {d.total} ({d.high} high, {d.warn} warn, {d.info} info)
        </div>
      ) : null}
      <figcaption className="legend">
        {ORDER.map((s) => (
          <span key={s}>
            <SignalShape kind={severityShape(s)} size={12} />
            {SEVERITY_TEXT[s]}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}

function roundedTop(x: number, y: number, w: number, h: number, r: number): string {
  if (r <= 0) return `M${x},${y}h${w}v${h}h${-w}z`;
  return `M${x},${y + h}v${-(h - r)}q0,${-r} ${r},${-r}h${w - 2 * r}q${r},0 ${r},${r}v${h - r}z`;
}
