// Clash counts per day for the history chart and the overview sparklines.
import type { History, Severity } from "../api.ts";

export type DayCounts = { day: string } & Record<Severity, number> & { total: number };

/** One entry per day of the window ending `today` (YYYY-MM-DD, UTC), zeros where nothing opened. */
export function stackDays(perDay: History["perDay"], days: number, today: string): DayCounts[] {
  const end = Date.parse(`${today}T00:00:00Z`);
  const out: DayCounts[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(end - i * 86_400_000).toISOString().slice(0, 10);
    out.push({ day, high: 0, warn: 0, info: 0, total: 0 });
  }
  const byDay = new Map(out.map((d) => [d.day, d]));
  for (const r of perDay) {
    const d = byDay.get(r.day);
    if (!d) continue;
    d[r.severity] += r.count;
    d.total += r.count;
  }
  return out;
}
