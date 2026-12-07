// The Team trial banner: the days left early on; in the last 3 days what Lanekeeper did since the trial began, or how
// to start when nothing has synced; Subscribe for those who can, a pointer to them for everyone else.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type Trial, TrialBanner } from "../src/ui/trial.tsx";

const trial = (
  daysLeft: number,
  report: Partial<Record<"caught" | "high" | "landed" | "checked", number>> = {},
): Trial => ({
  endsAt: "2026-12-21T10:00:00.000Z",
  daysLeft,
  since: "2026-12-07",
  report: {
    clashes: { caught: report.caught ?? 0, high: report.high ?? 0 },
    landing: { landed: report.landed ?? 0 },
    checks: { prsChecked: report.checked ?? 0 },
    hoursSaved: { hours: 1.2 },
  },
});
const html = (t: Trial, canBuy = true) =>
  renderToStaticMarkup(<TrialBanner trial={t} orgSlug="acme" canBuy={canBuy} />);

describe("TrialBanner", () => {
  it("early in the trial, says the days left and links billing", () => {
    const h = html(trial(9, { caught: 3 }));
    expect(h).toMatch(/Team trial: 9 days left, until (December 21|21 December)\./);
    expect(h).toContain('href="/acme/settings#billing"');
    expect(h).not.toContain("caught");
  });

  it("in the last days, shows what Lanekeeper did and what stops", () => {
    const h = html(trial(3, { caught: 3, high: 2, landed: 1 }));
    expect(h).toMatch(/Your Team trial ends in 3 days, on (December 21|21 December)\./);
    expect(h).toContain(
      "So far Lanekeeper caught 3 clashes (2 high) and landed 1 pull request, about 1.2 hours saved.",
    );
    expect(h).toContain("Team sync, Slack and the landing queue stop when it ends.");
    expect(html(trial(1, { landed: 2 }))).toContain("ends within a day");
  });

  it("says how to start when nothing has synced", () => {
    const h = html(trial(2));
    expect(h).toContain("No repository has synced yet");
    expect(h).not.toContain("hours saved");
  });

  it("points members to an owner or admin instead of a Subscribe link", () => {
    const h = html(trial(2, { caught: 1 }), false);
    expect(h).toContain("An owner or admin can subscribe.");
    expect(h).not.toContain("settings#billing");
  });
});
