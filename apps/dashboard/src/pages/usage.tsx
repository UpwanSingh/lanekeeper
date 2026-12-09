// Usage and cost (PLAN.md §25): one month of agents' estimated spend across the org, grouped by repository, model,
// agent, day or (for owners and admins) developer, and the monthly budgets that alert Slack at 80% and 100%.
import { useState } from "react";
import { z } from "zod";
import { ApiError, api, type Budget, errorText, type Org, ReposList, UsageReport } from "../api.ts";
import { useResource } from "../data.ts";
import { Empty, Load, SkeletonRows } from "../ui/states.tsx";

const GROUPS = [
  ["repo", "Repository"],
  ["model", "Model"],
  ["agent", "Agent"],
  ["day", "Day"],
  ["user", "Developer"],
] as const;
type Group = (typeof GROUPS)[number][0];

const usd = (n: number) => `$${n.toFixed(2)}`;
const tokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);

/** The last six months, newest first, as YYYY-MM. */
function recentMonths(): string[] {
  const now = new Date();
  return Array.from({ length: 6 }, (_, i) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7),
  );
}

const monthName = (m: string) =>
  new Date(`${m}-01T00:00:00Z`).toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

export function UsagePage({ org }: { org: Org }) {
  const manage = org.role === "owner" || org.role === "admin";
  const months = recentMonths();
  const [month, setMonth] = useState(months[0]!);
  const [by, setBy] = useState<Group>("repo");
  const report = useResource(
    () => api(UsageReport, `/orgs/${org.slug}/usage?month=${month}&by=${by}`),
    [org.slug, month, by],
  );
  // Below the plan, the month and grouping would change nothing: show only what the page needs (the plan notice).
  const gated =
    report.state === "error" && report.error instanceof ApiError && report.error.code === "plan_required";
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Usage and cost</h1>
          <p className="muted">
            Estimated from agents' token usage at each repository's configured rates. Your provider's invoice
            is the bill.
          </p>
        </div>
        {gated ? null : (
          <label className="small">
            Month{" "}
            <select value={month} onChange={(e) => setMonth(e.target.value)}>
              {months.map((m) => (
                <option key={m} value={m}>
                  {monthName(m)}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {gated ? null : (
        <fieldset className="form-row" style={{ border: 0, padding: 0, margin: "0 0 24px" }}>
          <legend className="visually-hidden">Group by</legend>
          {GROUPS.filter(([g]) => g !== "user" || manage).map(([g, label]) => (
            <button
              key={g}
              type="button"
              className={`btn btn-small${g === by ? " btn-primary" : ""}`}
              aria-pressed={g === by}
              onClick={() => setBy(g)}
            >
              {label}
            </button>
          ))}
        </fieldset>
      )}
      <Load resource={report} skeleton={<SkeletonRows rows={4} cols={5} />}>
        {(r) => (
          <>
            {r.rows.length === 0 ? (
              <Empty command={`lk sync on --org ${org.slug}`}>
                No usage for {monthName(r.month)} yet. Machines with team sync on upload their agents' daily
                token usage; Claude Code transcripts are read when a session stops.
              </Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <caption className="visually-hidden">
                    Estimated cost by {GROUPS.find(([g]) => g === r.by)?.[1].toLowerCase()} in{" "}
                    {monthName(r.month)}
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">{GROUPS.find(([g]) => g === r.by)?.[1]}</th>
                      <th scope="col" className="num">
                        Input
                      </th>
                      <th scope="col" className="num">
                        Output
                      </th>
                      <th scope="col" className="num">
                        Cache read / write
                      </th>
                      <th scope="col" className="num">
                        Est. cost
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.rows.map((row) => (
                      <tr key={row.key}>
                        <th scope="row" className={r.by === "model" || r.by === "day" ? "mono" : undefined}>
                          {row.label}
                        </th>
                        <td className="num">{tokens(row.inputTokens)}</td>
                        <td className="num">{tokens(row.outputTokens)}</td>
                        <td className="num">
                          {tokens(row.cacheRead)} / {tokens(row.cacheWrite)}
                        </td>
                        <td className="num">{usd(row.costUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <th scope="row">Total</th>
                      <td className="num">{tokens(r.total.inputTokens)}</td>
                      <td className="num">{tokens(r.total.outputTokens)}</td>
                      <td className="num">
                        {tokens(r.total.cacheRead)} / {tokens(r.total.cacheWrite)}
                      </td>
                      <td className="num">{usd(r.total.costUsd)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
            <Budgets org={org} manage={manage} budgets={r.budgets} month={r.month} reload={report.reload} />
          </>
        )}
      </Load>
    </>
  );
}

function Budgets({
  org,
  manage,
  budgets,
  month,
  reload,
}: {
  org: Org;
  manage: boolean;
  budgets: Budget[];
  month: string;
  reload: () => void;
}) {
  return (
    <section className="section" aria-labelledby="budgets-h">
      <h2 id="budgets-h">Monthly budgets</h2>
      <p>
        When a budget passes 80% and again at 100% in a month, Lanekeeper posts to your Slack channel
        (Settings, Slack).
      </p>
      {budgets.length === 0 ? (
        <p className="muted">No budgets set.</p>
      ) : (
        <ul className="budgets">
          {budgets.map((b) => {
            const share = b.monthlyUsd > 0 ? b.spentUsd / b.monthlyUsd : 0;
            return (
              <li key={b.repoId ?? "org"}>
                <div className="budget-line">
                  <span>{b.repoName ?? `${org.name} (all repositories)`}</span>
                  <span className="mono small">
                    {usd(b.spentUsd)} of {usd(b.monthlyUsd)} in {monthName(month)}
                  </span>
                </div>
                <meter
                  className="budget-meter"
                  min={0}
                  max={b.monthlyUsd}
                  low={b.monthlyUsd * 0.8}
                  high={b.monthlyUsd * 0.8}
                  optimum={0}
                  value={Math.min(b.spentUsd, b.monthlyUsd)}
                  aria-label={`${b.repoName ?? org.name}: ${Math.round(share * 100)}% of the budget used`}
                />
                {manage ? (
                  <RemoveBudget org={org} repoId={b.repoId} label={b.repoName ?? org.name} reload={reload} />
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {manage ? <BudgetForm org={org} reload={reload} /> : null}
    </section>
  );
}

function RemoveBudget({
  org,
  repoId,
  label,
  reload,
}: {
  org: Org;
  repoId: string | null;
  label: string;
  reload: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  return (
    <p className="small">
      <button
        type="button"
        className="btn btn-small"
        onClick={async () => {
          try {
            await api(z.looseObject({}), `/orgs/${org.slug}/budgets`, {
              method: "PUT",
              body: { repoId, monthlyUsd: null },
            });
            reload();
          } catch (err) {
            setError(errorText(err));
          }
        }}
      >
        Remove the budget for {label}
      </button>
      {error ? (
        <span className="form-error" role="alert">
          {" "}
          {error}
        </span>
      ) : null}
    </p>
  );
}

function BudgetForm({ org, reload }: { org: Org; reload: () => void }) {
  const repos = useResource(() => api(ReposList, `/orgs/${org.slug}/repos`), [org.slug]);
  const [scope, setScope] = useState("");
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      style={{ marginTop: 24, display: "grid", gap: 12, maxWidth: 420 }}
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        try {
          await api(z.looseObject({}), `/orgs/${org.slug}/budgets`, {
            method: "PUT",
            body: { repoId: scope || null, monthlyUsd: Number(amount) },
          });
          setAmount("");
          reload();
        } catch (err) {
          setError(errorText(err));
        }
      }}
    >
      <label>
        Budget for
        <select value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="">{org.name} (all repositories)</option>
          {repos.state === "ready"
            ? repos.data.repos.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.display_name}
                </option>
              ))
            : null}
        </select>
      </label>
      <label>
        Monthly amount (USD)
        <input
          required
          type="number"
          min={1}
          step="any"
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </label>
      <p>
        <button type="submit" className="btn btn-primary">
          Set budget
        </button>
      </p>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
