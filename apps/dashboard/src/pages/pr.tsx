// A pull request's own page (M19, PLAN-V3 F5): its latest Lanekeeper check (verdict, blast radius, clashes) and its
// place in the landing queue, from the existing reports and queue routes.
import { type LandingQueue, LandingQueueSchema } from "@lanekeeper/protocol";
import { z } from "zod";
import { ApiError, api, CiReport } from "../api.ts";
import { link } from "../app.tsx";
import { useResource } from "../data.ts";
import { Ago, RuleBadge, TierLine, VerdictLine } from "../ui/marks.tsx";
import { Load, Skeleton } from "../ui/states.tsx";
import { TriagePanel } from "../ui/triage.tsx";
import { holdUps, LIVE } from "./landing.tsx";

const ordinal = (n: number) => {
  const s =
    n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10];
  return `${n}${s ?? "th"}`;
};

const FINAL: Record<string, string> = {
  landed: "It landed through the queue.",
  removed: "It left the landing queue.",
};

/** The page itself; a pure function of the report and the queue (null when the queue isn't available). */
export function PrView({
  pr,
  report,
  queue,
  orgSlug,
  repoId,
}: {
  pr: number;
  report: CiReport | undefined;
  queue: LandingQueue | null;
  orgSlug: string;
  repoId: string;
}) {
  const clashes = report?.report.clashes ?? [];
  const landing = `/${orgSlug}/repos/${repoId}/landing`;
  const live = queue?.entries.filter((e) => LIVE.has(e.state)) ?? [];
  const at = live.findIndex((e) => e.pr === pr);
  const last = queue?.entries.filter((e) => e.pr === pr).at(-1);
  return (
    <div style={{ display: "grid", gap: 24 }}>
      <h2 className="h3">Pull request #{pr}</h2>
      {report ? (
        <section aria-label="Latest check" style={{ display: "grid", gap: 12 }}>
          <p style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "center", margin: 0 }}>
            <VerdictLine verdict={report.verdict} tier={report.triage?.tier} />
            {report.triage ? <TierLine tier={report.triage.tier} /> : null}
            <span className="mono small">{report.head_sha.slice(0, 7)}</span>
            <span className="small muted">
              checked <Ago at={report.created_at} />
            </span>
          </p>
          {report.report.summary ? <p className="small">{report.report.summary}</p> : null}
          {clashes.length ? (
            <div className="table-wrap">
              <table aria-label="Clashes">
                <thead>
                  <tr>
                    <th scope="col">Rule</th>
                    <th scope="col">Clash</th>
                  </tr>
                </thead>
                <tbody>
                  {clashes.map((c) => (
                    <tr key={`${c.rule} ${c.summary}`}>
                      <td>
                        <RuleBadge rule={c.rule} severity={c.severity} />
                      </td>
                      <td className="small">{c.summary}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {report.triage ? <TriagePanel triage={report.triage} /> : null}
        </section>
      ) : (
        <p className="muted">
          Lanekeeper hasn't checked #{pr} yet. The Action reports here after its next run on the pull request.
        </p>
      )}
      {queue ? (
        <section aria-label="Landing" style={{ display: "grid", gap: 8 }}>
          <h3 className="h3">Landing</h3>
          {at >= 0 ? (
            <>
              <p>
                {ordinal(at + 1)} in line to land on <code>{queue.baseRef}</code>.
              </p>
              {holdUps(queue)
                .filter((line) => line.startsWith(`#${pr} `))
                .map((line) => (
                  <p key={line} className="small">
                    {line}
                  </p>
                ))}
            </>
          ) : (
            <p className="muted">{last ? (FINAL[last.state] ?? "") : "Not in the landing queue."}</p>
          )}
          <p className="small">
            <a href={landing} onClick={link(landing)}>
              Open the landing queue
            </a>
          </p>
        </section>
      ) : null}
    </div>
  );
}

export function PrPage({ orgSlug, repoId, pr }: { orgSlug: string; repoId: string; pr: number }) {
  const data = useResource(async () => {
    const { reports } = await api(z.object({ reports: z.array(CiReport) }), `/repos/${repoId}/ci-reports`);
    // The queue is a Team feature; without it the page still shows the check.
    const queue = await api(LandingQueueSchema, `/repos/${repoId}/queue`).catch((err: unknown) => {
      if (err instanceof ApiError && (err.code === "plan_required" || err.status === 404)) return null;
      throw err;
    });
    return { report: reports.find((r) => r.pr_number === pr), queue };
  }, [repoId, pr]);
  return (
    <Load
      resource={data}
      skeleton={
        <div role="status" aria-label="Loading" style={{ display: "grid", gap: 16 }}>
          <Skeleton height={32} width={240} />
          <Skeleton height={160} />
        </div>
      }
    >
      {({ report, queue }) => (
        <PrView pr={pr} report={report} queue={queue} orgSlug={orgSlug} repoId={repoId} />
      )}
    </Load>
  );
}
