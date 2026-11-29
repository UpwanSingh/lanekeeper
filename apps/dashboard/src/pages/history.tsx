// History: clashes opened per day by severity, mean time to resolve, the symbols that clash most, and recent
// clashes. More than 7 days needs the Team plan.

import { parseSymbolId } from "@lanekeeper/protocol/ids";
import { useState } from "react";
import { z } from "zod";
import { ApiError, api, ClashRecord, History } from "../api.ts";
import { A } from "../app.tsx";
import { useResource } from "../data.ts";
import { Ago, RuleBadge } from "../ui/marks.tsx";
import { ErrorState, Load, Skeleton, SkeletonRows } from "../ui/states.tsx";
import { SeverityBars } from "../viz/charts.tsx";
import { stackDays } from "../viz/history.ts";

const RANGES = [7, 30, 90] as const;

function duration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 60 * 48) return `${Math.round(minutes / 6) / 10} h`;
  return `${Math.round(minutes / 144) / 10} days`;
}

export function HistoryTab({ repoId, orgSlug }: { repoId: string; orgSlug: string }) {
  const [days, setDays] = useState<(typeof RANGES)[number]>(7);
  const history = useResource(() => api(History, `/repos/${repoId}/history?days=${days}`), [repoId, days]);
  const recent = useResource(
    () => api(z.object({ clashes: z.array(ClashRecord) }), `/repos/${repoId}/clashes`),
    [repoId],
  );
  return (
    <>
      <fieldset className="form-row" style={{ border: 0, padding: 0, margin: "0 0 24px" }}>
        <legend className="visually-hidden">Time range</legend>
        {RANGES.map((d) => (
          <button
            key={d}
            type="button"
            className={`btn btn-small${d === days ? " btn-primary" : ""}`}
            aria-pressed={d === days}
            onClick={() => setDays(d)}
          >
            Last {d} days
          </button>
        ))}
      </fieldset>
      {history.state === "error" &&
      history.error instanceof ApiError &&
      history.error.code === "plan_required" ? (
        <div className="error" role="alert">
          <p>History beyond 7 days is part of the Team plan.</p>
          <A to={`/${orgSlug}/settings#billing`}>See billing</A>
        </div>
      ) : (
        <Load
          resource={history}
          skeleton={
            <div role="status" aria-label="Loading" style={{ display: "grid", gap: 16 }}>
              <Skeleton height={48} width={320} />
              <Skeleton height={200} />
            </div>
          }
        >
          {(h) => <Stats h={h} />}
        </Load>
      )}
      <section className="section" aria-labelledby="recent-h">
        <h2 id="recent-h">Recent clashes</h2>
        {recent.state === "error" ? <ErrorState error={recent.error} retry={recent.reload} /> : null}
        {recent.state === "loading" ? <SkeletonRows rows={4} cols={4} /> : null}
        {recent.state === "ready" ? (
          recent.data.clashes.length === 0 ? (
            <p className="muted">No clashes recorded yet.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Rule</th>
                    <th scope="col">What</th>
                    <th scope="col">Opened</th>
                    <th scope="col">State</th>
                  </tr>
                </thead>
                <tbody>
                  {recent.data.clashes.slice(0, 50).map((c) => (
                    <tr key={`${c.id}-${c.opened_at}`}>
                      <td>
                        <RuleBadge rule={c.rule} severity={c.severity} />
                      </td>
                      <td>{c.summary}</td>
                      <td className="small">
                        <Ago at={c.opened_at} />
                      </td>
                      <td className="state">
                        {c.state === "resolved" && c.resolved_at ? (
                          <>
                            Resolved after{" "}
                            {duration(
                              Math.max(
                                0,
                                Math.round((Date.parse(c.resolved_at) - Date.parse(c.opened_at)) / 60_000),
                              ),
                            )}
                          </>
                        ) : (
                          c.state[0]!.toUpperCase() + c.state.slice(1)
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : null}
      </section>
    </>
  );
}

function Stats({ h }: { h: History }) {
  const series = stackDays(h.perDay, h.days, new Date().toISOString().slice(0, 10));
  const total = series.reduce((n, d) => n + d.total, 0);
  const high = series.reduce((n, d) => n + d.high, 0);
  return (
    <>
      <div className="stats">
        <div className="stat">
          <span className="value">{total}</span>
          <span className="muted small">clashes opened</span>
        </div>
        <div className="stat">
          <span className="value">{high}</span>
          <span className="muted small">of them high severity</span>
        </div>
        <div className="stat">
          <span className="value">
            {h.meanMinutesToResolve === null ? "None" : duration(h.meanMinutesToResolve)}
          </span>
          <span className="muted small">mean time to resolve</span>
        </div>
      </div>
      {total === 0 ? (
        <p className="muted">No clashes opened in the last {h.days} days.</p>
      ) : (
        <>
          <SeverityBars days={series} />
          <details style={{ marginTop: 12 }}>
            <summary className="small">Show the numbers</summary>
            <div className="table-wrap" style={{ marginTop: 8 }}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">Day</th>
                    <th scope="col" className="num">
                      High
                    </th>
                    <th scope="col" className="num">
                      Warn
                    </th>
                    <th scope="col" className="num">
                      Info
                    </th>
                    <th scope="col" className="num">
                      Total
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {series
                    .filter((d) => d.total > 0)
                    .map((d) => (
                      <tr key={d.day}>
                        <td className="mono">{d.day}</td>
                        <td className="num">{d.high}</td>
                        <td className="num">{d.warn}</td>
                        <td className="num">{d.info}</td>
                        <td className="num">{d.total}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
      {h.topSymbols.length ? (
        <section className="section" aria-labelledby="top-h">
          <h2 id="top-h">Where clashes happen</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Symbol</th>
                  <th scope="col">File</th>
                  <th scope="col" className="num">
                    Clashes
                  </th>
                </tr>
              </thead>
              <tbody>
                {h.topSymbols.map((s) => {
                  const p = parseSymbolId(s.symbol);
                  return (
                    <tr key={s.symbol}>
                      <td>
                        <code>{p?.qualifiedName ?? s.symbol}</code>
                      </td>
                      <td>
                        <code className="small">{p?.file ?? ""}</code>
                      </td>
                      <td className="num">{s.count}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </>
  );
}
