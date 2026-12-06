// The weekly team report (M19, PLAN-V3 F5): one ISO week of clashes caught, pull requests landed and checked, per
// repository, and the hours-saved estimate always shown next to its formula and inputs. Team plan.
import { useState } from "react";
import { ApiError, api, type Org, type WeeklyReport, WeeklyReportSchema } from "../api.ts";
import { A, link } from "../app.tsx";
import { useResource } from "../data.ts";
import { useLocation } from "../router.ts";
import { Empty, Load, Skeleton } from "../ui/states.tsx";

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const utc = (date: string) => new Date(`${date}T00:00:00Z`);

/** The ISO week (YYYY-Www) of the week starting `from` (a Monday), moved by `delta` weeks. */
export function shiftWeek(from: string, delta: number): string {
  const start = new Date(utc(from).getTime() + delta * 7 * DAY_MS);
  const thursday = new Date(start.getTime() + 3 * DAY_MS);
  const year = thursday.getUTCFullYear();
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const firstMonday = new Date(jan4.getTime() - ((jan4.getUTCDay() + 6) % 7) * DAY_MS);
  const n = Math.round((start.getTime() - firstMonday.getTime()) / (7 * DAY_MS)) + 1;
  return `${year}-W${String(n).padStart(2, "0")}`;
}

/** "23 Nov – 29 Nov 2026": the week's days, the last one inclusive (the API's `to` is exclusive). */
export function weekLabel(r: Pick<WeeklyReport, "from" | "to">): string {
  const first = utc(r.from);
  const last = new Date(utc(r.to).getTime() - DAY_MS);
  const day = (d: Date) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  const year = first.getUTCFullYear() === last.getUTCFullYear() ? "" : ` ${first.getUTCFullYear()}`;
  return `${day(first)}${year} – ${day(last)} ${last.getUTCFullYear()}`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const WHY: Record<keyof WeeklyReport["landing"]["removedBecause"], string> = {
  failed_together: "failed on the base branch",
  conflicts: "didn't merge cleanly",
  dequeued: "taken out by a person",
  closed: "closed",
  rejected: "turned away",
};

/** The report itself; a pure function of the API's answer, so it renders the same in tests and in the app. */
export function ReportView({ report: r, orgSlug }: { report: WeeklyReport; orgSlug: string }) {
  const quiet = !r.clashes.caught && !r.landing.landed && !r.landing.removed && !r.checks.prsChecked;
  if (quiet && !r.repos.length)
    return <Empty>Nothing to report for this week: no clashes, landings or pull request checks.</Empty>;
  const out = Object.entries(r.landing.removedBecause)
    .filter(([, n]) => n > 0)
    .map(([why, n]) => `${n} ${WHY[why as keyof typeof WHY]}`);
  const h = r.hoursSaved.inputs;
  return (
    <div style={{ display: "grid", gap: 24 }}>
      <div className="stats">
        <div className="stat">
          <span className="value">{r.clashes.caught}</span>
          <span className="muted small">clashes caught</span>
          <span className="small">
            {r.clashes.high} high, {r.clashes.resolved} resolved
          </span>
        </div>
        <div className="stat">
          <span className="value">{r.landing.landed}</span>
          <span className="muted small">pull requests landed by the queue</span>
          <span className="small">
            {r.landing.removed ? `${r.landing.removed} taken out: ${out.join(", ")}` : "none taken out"}
          </span>
        </div>
        <div className="stat">
          <span className="value">{r.hoursSaved.hours}</span>
          <span className="muted small">hours saved, estimated</span>
          <span className="small">
            {plural(h.highClashes, "high clash", "high clashes")} × {h.minutesPerHighClash} min +{" "}
            {plural(h.landed, "landing")} × {h.minutesPerLanding} min = {r.hoursSaved.hours} hours
          </span>
        </div>
      </div>
      <p>
        {plural(r.checks.prsChecked, "pull request")} checked, {r.checks.breaks} broke another.
      </p>
      {r.repos.length ? (
        <div className="table-wrap">
          <table aria-label="By repository">
            <thead>
              <tr>
                <th scope="col">Repository</th>
                <th scope="col" className="num">
                  Clashes caught
                </th>
                <th scope="col" className="num">
                  Landed
                </th>
              </tr>
            </thead>
            <tbody>
              {r.repos.map((x) => (
                <tr key={x.repoId}>
                  <td>
                    <a href={`/${orgSlug}/repos/${x.repoId}`} onClick={link(`/${orgSlug}/repos/${x.repoId}`)}>
                      {x.displayName}
                    </a>
                  </td>
                  <td className="num">{x.caught}</td>
                  <td className="num">{x.landed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <p className="muted small">
        Repairs aren't counted: a repair runs in your own CI and reports on the pull request, and nothing
        about it reaches the team service. The hours are an estimate from the formula above, not a
        measurement.
      </p>
    </div>
  );
}

export function ReportPage({ org }: { org: Org }) {
  // The digest links to its week (`?week=2026-W48`); without one, the API picks the last full week.
  const linked = useLocation().searchParams.get("week");
  const [week, setWeek] = useState<string | undefined>(
    linked && /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/.test(linked) ? linked : undefined,
  );
  const report = useResource(
    () => api(WeeklyReportSchema, `/orgs/${org.slug}/report${week ? `?week=${week}` : ""}`),
    [org.slug, week],
  );
  if (report.state === "error" && report.error instanceof ApiError && report.error.code === "plan_required")
    return (
      <div className="error" role="alert">
        <p>The weekly report is part of the Team plan.</p>
        <A to={`/${org.slug}/settings#billing`}>See billing</A>
      </div>
    );
  const today = new Date().toISOString().slice(0, 10);
  return (
    <Load
      resource={report}
      skeleton={
        <div role="status" aria-label="Loading" style={{ display: "grid", gap: 16 }}>
          <Skeleton height={48} width={320} />
          <Skeleton height={160} />
        </div>
      }
    >
      {(r) => {
        // The week after this one, only once it is over.
        const nextEnds = new Date(utc(r.to).getTime() + 7 * DAY_MS).toISOString().slice(0, 10);
        return (
          <div style={{ display: "grid", gap: 16 }}>
            <div className="page-head">
              <p className="muted">
                Week {Number(r.week.slice(-2))}, {weekLabel(r)}
              </p>
              <span style={{ display: "inline-flex", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() => setWeek(shiftWeek(r.from, -1))}
                >
                  Previous week
                </button>
                {nextEnds <= today ? (
                  <button
                    type="button"
                    className="btn btn-small"
                    onClick={() => setWeek(shiftWeek(r.from, 1))}
                  >
                    Next week
                  </button>
                ) : null}
              </span>
            </div>
            <ReportView report={r} orgSlug={org.slug} />
          </div>
        );
      }}
    </Load>
  );
}
