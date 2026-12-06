// The weekly team report (M19, PLAN-V3 F5): one ISO week of what Lanekeeper caught and landed, with the hours-saved
// estimate shown next to its formula and inputs.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type WeeklyReport, WeeklyReportSchema } from "../src/api.ts";
import { ReportView, shiftWeek, weekLabel } from "../src/pages/report.tsx";

const report: WeeklyReport = {
  week: "2026-W48",
  from: "2026-11-23",
  to: "2026-11-30",
  clashes: { caught: 3, high: 2, resolved: 1 },
  landing: {
    landed: 2,
    removed: 1,
    removedBecause: { failed_together: 1, conflicts: 0, dequeued: 0, closed: 0, rejected: 0 },
  },
  checks: { prsChecked: 2, breaks: 1 },
  hoursSaved: {
    hours: 1.3,
    formula: "high clashes × 30 min + landings × 10 min",
    inputs: { highClashes: 2, minutesPerHighClash: 30, landed: 2, minutesPerLanding: 10 },
  },
  repos: [{ repoId: "r1", displayName: "weekly/<app>", caught: 3, landed: 2 }],
};

describe("weeks", () => {
  it("steps a week back and forward across a year boundary", () => {
    expect(shiftWeek("2026-11-23", -1)).toBe("2026-W47");
    expect(shiftWeek("2026-11-23", 1)).toBe("2026-W49");
    // 2026-12-28 is in 2026-W53; the week after starts 2027-01-04, 2027-W01.
    expect(shiftWeek("2026-12-28", 1)).toBe("2027-W01");
  });

  it("names a week by its dates, the last day inclusive", () => {
    expect(weekLabel(report)).toBe("23 Nov – 29 Nov 2026");
  });
});

describe("ReportView", () => {
  it("accepts the API's shape", () => {
    expect(WeeklyReportSchema.parse(report)).toEqual(report);
  });

  it("shows what was caught, landed and checked, and per repository", () => {
    const html = renderToStaticMarkup(<ReportView report={report} orgSlug="acme" />);
    expect(html).toContain("clashes caught");
    expect(html).toContain("2 high, 1 resolved");
    expect(html).toContain("pull requests landed by the queue");
    expect(html).toContain("1 taken out: 1 failed on the base branch");
    expect(html).toContain("2 pull requests checked, 1 broke another");
    // Repository names are the team's own data: rendered as text.
    expect(html).toContain("weekly/&lt;app&gt;");
    expect(html).toContain('href="/acme/repos/r1"');
  });

  it("shows hours saved as an estimate next to its formula and inputs", () => {
    const html = renderToStaticMarkup(<ReportView report={report} orgSlug="acme" />);
    expect(html).toContain("1.3");
    expect(html).toContain("hours saved, estimated");
    expect(html).toContain("2 high clashes × 30 min + 2 landings × 10 min = 1.3 hours");
  });

  it("says what isn't counted", () => {
    const html = renderToStaticMarkup(<ReportView report={report} orgSlug="acme" />);
    expect(html).toMatch(/Repairs aren(&#x27;|')t counted/);
  });

  it("says so plainly when nothing happened that week", () => {
    const quiet: WeeklyReport = {
      ...report,
      clashes: { caught: 0, high: 0, resolved: 0 },
      landing: { landed: 0, removed: 0, removedBecause: report.landing.removedBecause },
      checks: { prsChecked: 0, breaks: 0 },
      hoursSaved: {
        ...report.hoursSaved,
        hours: 0,
        inputs: { ...report.hoursSaved.inputs, highClashes: 0, landed: 0 },
      },
      repos: [],
    };
    const html = renderToStaticMarkup(<ReportView report={quiet} orgSlug="acme" />);
    expect(html).toContain("Nothing to report for this week");
  });
});
