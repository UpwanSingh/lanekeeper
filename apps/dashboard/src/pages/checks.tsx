// PR checks: the latest Lanekeeper Action report per pull request.
import { useState } from "react";
import { z } from "zod";
import { api, CiReport } from "../api.ts";
import { link } from "../app.tsx";
import { useResource } from "../data.ts";
import { Ago, RuleBadge, TierLine, VerdictLine } from "../ui/marks.tsx";
import { Empty, Load, SkeletonRows } from "../ui/states.tsx";
import { TriagePanel } from "../ui/triage.tsx";

export function ChecksTab({ repoId, orgSlug }: { repoId: string; orgSlug: string }) {
  const reports = useResource(
    () => api(z.object({ reports: z.array(CiReport) }), `/repos/${repoId}/ci-reports`),
    [repoId],
  );
  const [open, setOpen] = useState<number | null>(null);
  return (
    <Load resource={reports} skeleton={<SkeletonRows rows={4} cols={6} />}>
      {({ reports }) =>
        reports.length === 0 ? (
          <Empty command="lk init --ci">
            No pull request has been checked yet. Add the Lanekeeper Action with this command, then set its
            <code>cloud-api-url</code> input to this server's API address and <code>cloud-token</code> to an
            API token with the <code>ci</code> scope (Settings, API tokens):
          </Empty>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Pull request</th>
                  <th scope="col">Verdict</th>
                  <th scope="col">Review</th>
                  <th scope="col">Summary</th>
                  <th scope="col">Commit</th>
                  <th scope="col">Checked</th>
                </tr>
              </thead>
              <tbody>
                {reports.map((r) => (
                  <Row
                    key={r.pr_number}
                    r={r}
                    open={open === r.pr_number}
                    toggle={() => setOpen(open === r.pr_number ? null : r.pr_number)}
                    prBase={`/${orgSlug}/repos/${repoId}`}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )
      }
    </Load>
  );
}

function Row({
  r,
  open,
  toggle,
  prBase,
}: {
  r: CiReport;
  open: boolean;
  toggle: () => void;
  prBase: string;
}) {
  const clashes = r.report.clashes ?? [];
  const details = [
    r.triage ? "blast radius" : "",
    clashes.length ? `${clashes.length} ${clashes.length === 1 ? "clash" : "clashes"}` : "",
  ].filter(Boolean);
  return (
    <>
      <tr>
        <td className="mono">
          <a href={`${prBase}/pr/${r.pr_number}`} onClick={link(`${prBase}/pr/${r.pr_number}`)}>
            #{r.pr_number}
          </a>
        </td>
        <td>
          <VerdictLine verdict={r.verdict} tier={r.triage?.tier} />
        </td>
        <td>{r.triage ? <TierLine tier={r.triage.tier} /> : <span className="muted">—</span>}</td>
        <td>
          {r.report.summary ?? ""}
          {details.length ? (
            <>
              {" "}
              <button type="button" className="btn-link small" aria-expanded={open} onClick={toggle}>
                {open ? "Hide" : "Show"} {details.join(" and ")}
              </button>
            </>
          ) : null}
        </td>
        <td className="mono small">{r.head_sha.slice(0, 7)}</td>
        <td className="small">
          <Ago at={r.created_at} />
        </td>
      </tr>
      {open ? (
        <tr>
          <td />
          <td colSpan={5}>
            {r.triage ? <TriagePanel triage={r.triage} /> : null}
            <ul
              style={{
                margin: r.triage && clashes.length ? "12px 0 0" : 0,
                paddingLeft: 0,
                listStyle: "none",
                display: "grid",
                gap: 8,
              }}
            >
              {clashes.map((c) => (
                <li
                  key={`${c.rule}-${c.summary}`}
                  style={{ display: "flex", gap: 12, alignItems: "baseline" }}
                >
                  <RuleBadge rule={c.rule} severity={c.severity} />
                  <span>
                    {c.summary}
                    {c.with?.length ? (
                      <span className="muted"> (with {c.with.map((n) => `#${n}`).join(", ")})</span>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          </td>
        </tr>
      ) : null}
    </>
  );
}
