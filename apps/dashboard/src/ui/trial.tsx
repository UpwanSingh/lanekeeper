// The Team trial in the shell: a quiet line with the days left, and in the last 3 days what Lanekeeper did for the
// team since the trial began (GET /v1/orgs/:org/trial, the weekly report's numbers) with the way to keep it.
import { z } from "zod";
import { navigate } from "../router.ts";

export const Trial = z.object({
  endsAt: z.string(),
  daysLeft: z.number(),
  since: z.string(),
  report: z.object({
    clashes: z.object({ caught: z.number(), high: z.number() }),
    landing: z.object({ landed: z.number() }),
    checks: z.object({ prsChecked: z.number() }),
    hoursSaved: z.object({ hours: z.number() }),
  }),
});
export type Trial = z.infer<typeof Trial>;

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "long", day: "numeric" });
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function TrialBanner({ trial, orgSlug, canBuy }: { trial: Trial; orgSlug: string; canBuy: boolean }) {
  const billing = `/${orgSlug}/settings#billing`;
  const subscribe = canBuy ? (
    <a
      href={billing}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        navigate(billing);
      }}
    >
      Subscribe
    </a>
  ) : (
    <span className="muted">An owner or admin can subscribe.</span>
  );
  const end = day(trial.endsAt);
  if (trial.daysLeft > 3)
    return (
      <div className="banner trial" role="status">
        <span>
          Team trial: {count(trial.daysLeft, "day")} left, until {end}.
        </span>
        {subscribe}
      </div>
    );
  const r = trial.report;
  const active = r.clashes.caught || r.landing.landed || r.checks.prsChecked;
  return (
    <div className="banner trial" role="status">
      <span>
        Your Team trial ends {trial.daysLeft <= 1 ? "within a day" : `in ${trial.daysLeft} days`}, on {end}.{" "}
        {active
          ? `So far Lanekeeper caught ${count(r.clashes.caught, "clash", "clashes")} (${r.clashes.high} high) and landed ${count(r.landing.landed, "pull request")}, about ${r.hoursSaved.hours} hours saved. Team sync, Slack and the landing queue stop when it ends.`
          : "No repository has synced yet: link one and run lk sync on to see what it catches."}
      </span>
      {subscribe}
    </div>
  );
}
