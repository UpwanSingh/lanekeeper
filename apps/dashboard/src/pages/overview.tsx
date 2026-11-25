// Org overview: each repository's live counts from its room, and clashes over the last 7 days.
import { api, History, type Org, Overview } from "../api.ts";
import { A } from "../app.tsx";
import { useResource } from "../data.ts";
import { Empty, Load, SkeletonRows } from "../ui/states.tsx";
import { Sparkline } from "../viz/charts.tsx";
import { stackDays } from "../viz/history.ts";

export function OverviewPage({ org }: { org: Org }) {
  const overview = useResource(async () => {
    const { repos } = await api(Overview, `/orgs/${org.slug}/overview`);
    const today = new Date().toISOString().slice(0, 10);
    // Sparklines are extra: a repository whose history fails still shows its live counts.
    const weeks = await Promise.all(
      repos.map((r) =>
        api(History, `/repos/${r.id}/history?days=7`).then(
          (h) => stackDays(h.perDay, 7, today).map((d) => d.total),
          (err: unknown) => {
            console.error(`history for ${r.display_name}`, err);
            return null;
          },
        ),
      ),
    );
    return repos.map((r, i) => ({ ...r, week: weeks[i] ?? null }));
  }, [org.slug]);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{org.name}</h1>
          <p className="muted">Live lanes and clashes in every linked repository.</p>
        </div>
      </div>
      <Load resource={overview} skeleton={<SkeletonRows rows={3} cols={6} />}>
        {(repos) =>
          repos.length === 0 ? (
            <Empty command={`lk sync on --org ${org.slug}`}>
              No repositories are linked yet. Run this in a repository on a machine that's signed in with{" "}
              <code>lk login</code>:
            </Empty>
          ) : (
            <div className="table-wrap">
              <table>
                <caption className="visually-hidden">Repositories with live counts</caption>
                <thead>
                  <tr>
                    <th scope="col">Repository</th>
                    <th scope="col" className="num">
                      Active lanes
                    </th>
                    <th scope="col" className="num">
                      Agents
                    </th>
                    <th scope="col" className="num">
                      High clashes
                    </th>
                    <th scope="col" className="num">
                      Warnings
                    </th>
                    <th scope="col">Clashes, last 7 days</th>
                  </tr>
                </thead>
                <tbody>
                  {repos.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <A to={`/${org.slug}/repos/${r.id}`}>{r.display_name}</A>
                      </td>
                      <td className="num">{r.live.lanes}</td>
                      <td className="num">{r.live.agents}</td>
                      <td className={`num${r.live.openHigh ? " alarm" : ""}`}>{r.live.openHigh}</td>
                      <td className="num">{r.live.openWarn}</td>
                      <td>
                        {r.week ? (
                          <Sparkline values={r.week} label={`Clashes per day in ${r.display_name}`} />
                        ) : (
                          <span className="muted small">Unavailable</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </Load>
    </>
  );
}
