// A repository: the live view (the hero screen), merge plan, PR checks, landing queue and history. The room connection lives
// here so switching between the live view and the merge plan keeps it.
import { z } from "zod";
import { api, type Org, Repo } from "../api.ts";
import { A } from "../app.tsx";
import { useResource } from "../data.ts";
import { useRoom } from "../room.ts";
import { Load, Skeleton } from "../ui/states.tsx";
import { ChecksTab } from "./checks.tsx";
import { HistoryTab } from "./history.tsx";
import { LandingTab } from "./landing.tsx";
import { LiveTab } from "./live.tsx";
import { PlanTab } from "./plan.tsx";

const TABS = [
  ["live", "Live", ""],
  ["plan", "Merge plan", "/plan"],
  ["checks", "PR checks", "/checks"],
  ["landing", "Landing", "/landing"],
  ["history", "History", "/history"],
] as const;

export function RepoPage({ org, repoId, tab }: { org: Org; repoId: string; tab: string }) {
  const repo = useResource(() => api(z.object({ repo: Repo }), `/repos/${repoId}`), [repoId]);
  const room = useRoom(repoId);
  const base = `/${org.slug}/repos/${repoId}`;
  return (
    <Load
      resource={repo}
      skeleton={
        <div role="status" aria-label="Loading" style={{ display: "grid", gap: 16 }}>
          <Skeleton height={32} width={280} />
          <Skeleton height={320} />
        </div>
      }
    >
      {({ repo: r }) => (
        <>
          <div className="page-head">
            <div>
              <h1>{r.display_name}</h1>
            </div>
          </div>
          <nav className="tabs" aria-label="Repository">
            {TABS.map(([key, label, path]) => (
              <A key={key} to={base + path}>
                {label}
              </A>
            ))}
          </nav>
          {tab === "live" ? <LiveTab room={room} orgSlug={org.slug} /> : null}
          {tab === "plan" ? <PlanTab room={room} orgSlug={org.slug} /> : null}
          {tab === "checks" ? <ChecksTab repoId={repoId} orgSlug={org.slug} /> : null}
          {tab === "landing" ? <LandingTab repoId={repoId} org={org} /> : null}
          {tab === "history" ? <HistoryTab repoId={repoId} orgSlug={org.slug} /> : null}
          {TABS.some(([key]) => key === tab) ? null : <p>This page doesn't exist.</p>}
        </>
      )}
    </Load>
  );
}
