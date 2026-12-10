// Audit log (PLAN.md §24): the organization's recorded events, whether the hash chain still verifies, export as
// JSONL or CSV, and how long events are kept. Owners and admins only; owners set retention.
import { useState } from "react";
import { z } from "zod";
import { API_URL, ApiError, AuditList, AuditVerdict, api, errorText, type Org } from "../api.ts";
import { useResource } from "../data.ts";
import { Ago } from "../ui/marks.tsx";
import { Empty, Load, SkeletonRows } from "../ui/states.tsx";

/** Plain-language names for event types; anything new falls back to the type itself. */
const WHAT: Record<string, string> = {
  "member.invite": "Invited a member",
  "member.invite_revoke": "Withdrew an invite",
  "member.join": "Joined",
  "member.remove": "Removed a member",
  "token.create": "Created a token",
  "token.revoke": "Revoked a token",
  "repo.link": "Linked a repository",
  "oidc.approve": "Let a repository's GitHub Actions sign in",
  "oidc.remove": "Removed a repository's GitHub Actions sign-in",
  "slack.connect": "Connected Slack",
  "slack.update": "Changed Slack settings",
  "slack.disconnect": "Disconnected Slack",
  "sso.update": "Changed single sign-on",
  "sso.roles_update": "Changed the roles set from SSO groups",
  "sso.roles_remove": "Stopped setting roles from SSO groups",
  "sso.remove": "Removed single sign-on",
  "budget.update": "Changed a budget",
  "billing.update": "Billing changed",
  "ci.verdict": "Pull request checked",
  "clash.open": "Clash opened",
  "clash.ack": "Clash acknowledged",
  "clash.resolve": "Clash resolved",
  "audit.retention": "Changed audit retention",
};

/** The whole chain's verdict: the API checks a page per request, so follow `next` to the end, adding up the counts. */
async function verifyAll(slug: string): Promise<z.infer<typeof AuditVerdict>> {
  let v = await api(AuditVerdict, `/orgs/${slug}/audit/verify`);
  let count = v.count;
  while (v.ok && v.next) {
    v = await api(AuditVerdict, `/orgs/${slug}/audit/verify?after=${v.next.after}&hash=${v.next.hash}`);
    count += v.count;
  }
  return { ...v, count };
}

const details = (data: Record<string, unknown>) =>
  Object.entries(data)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("; ");

export function AuditPage({ org }: { org: Org }) {
  const manage = org.role === "owner" || org.role === "admin";
  const list = useResource(() => api(AuditList, `/orgs/${org.slug}/audit?limit=500`), [org.slug]);
  const verdict = useResource(() => verifyAll(org.slug), [org.slug]);
  // Below Enterprise one plan notice says it all: no exports to refuse, no second notice from the chain check. Both
  // wait for the list, so they don't flash up while it loads and then vanish when it says the plan is required.
  const open = list.state === "ready";
  if (!manage)
    return (
      <>
        <div className="page-head">
          <h1>Audit log</h1>
        </div>
        <p>Only owners and admins see the audit log.</p>
      </>
    );
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Audit log</h1>
          <p className="muted">
            Each event is chained to the one before it by its hash, so an edited or missing event shows up
            below.
          </p>
        </div>
        {open ? (
          <p className="form-row" style={{ margin: 0 }}>
            <Download org={org} format="jsonl" />
            <Download org={org} format="csv" />
          </p>
        ) : null}
      </div>
      {open ? (
        <Load resource={verdict} skeleton={<SkeletonRows rows={1} cols={1} />}>
          {(v) =>
            v.ok ? (
              <p className="verdict-line verdict-ok" role="status">
                The log is intact: {v.count} event{v.count === 1 ? "" : "s"} verified
                {v.anchorSeq
                  ? `, from event ${v.anchorSeq + 1} (older ones passed the retention period)`
                  : ""}
                .
              </p>
            ) : (
              <p className="verdict-line verdict-broken" role="alert">
                The log doesn't verify at event {v.brokenAt}: {v.reason}. Export it and compare with your
                archive.
              </p>
            )
          }
        </Load>
      ) : null}
      <Load resource={list} skeleton={<SkeletonRows rows={6} cols={4} />}>
        {({ events, retentionDays }) => (
          <>
            {events.length === 0 ? (
              <Empty>
                Nothing recorded yet. Membership, tokens, settings, checks and clashes appear here.
              </Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col" className="num">
                        #
                      </th>
                      <th scope="col">When</th>
                      <th scope="col">What</th>
                      <th scope="col">Details</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...events].reverse().map((e) => (
                      <tr key={e.seq}>
                        <td className="num">{e.seq}</td>
                        <td className="small">
                          <Ago at={e.at} />
                        </td>
                        <td>
                          {WHAT[e.type] ?? e.type}
                          <span className="mono small muted"> {e.type}</span>
                        </td>
                        <td className="small mono">{details(e.data)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <Retention org={org} days={retentionDays} reload={list.reload} />
          </>
        )}
      </Load>
    </>
  );
}

/** Downloads the log; a long one comes in parts (the API's X-Next-After), one per click. */
function Download({ org, format }: { org: Org; format: "jsonl" | "csv" }) {
  const [error, setError] = useState<string | null>(null);
  const [after, setAfter] = useState<number | null>(null);
  return (
    <>
      <button
        type="button"
        className="btn btn-small"
        onClick={async () => {
          setError(null);
          try {
            const from = after ? `&after=${after}` : "";
            const res = await fetch(`${API_URL}/v1/orgs/${org.slug}/audit/export?format=${format}${from}`, {
              credentials: "include",
            });
            if (!res.ok) throw new ApiError(res.status, "http", `The API answered ${res.status}.`);
            const url = URL.createObjectURL(await res.blob());
            const a = document.createElement("a");
            a.href = url;
            a.download = `lanekeeper-audit-${org.slug}${after ? `-after-${after}` : ""}.${format}`;
            a.click();
            URL.revokeObjectURL(url);
            const next = res.headers.get("X-Next-After");
            setAfter(next ? Number(next) : null);
          } catch (err) {
            setError(errorText(err));
          }
        }}
      >
        {after ? `Export ${format.toUpperCase()}, from event ${after + 1}` : `Export ${format.toUpperCase()}`}
      </button>
      {error ? (
        <span className="form-error" role="alert">
          {error}
        </span>
      ) : null}
    </>
  );
}

function Retention({ org, days, reload }: { org: Org; days: number; reload: () => void }) {
  const [value, setValue] = useState(String(days));
  const [error, setError] = useState<string | null>(null);
  return (
    <section className="section" aria-labelledby="retention-h">
      <h2 id="retention-h">Retention</h2>
      <p>
        Events are kept for {days} days, then removed; each finished day is archived as a JSONL file first
        when the server has an archive (an R2 bucket, or a directory on a self-hosted server).
      </p>
      {org.role === "owner" ? (
        <form
          className="form-row"
          onSubmit={async (e) => {
            e.preventDefault();
            setError(null);
            try {
              await api(z.looseObject({}), `/orgs/${org.slug}/audit/settings`, {
                method: "PUT",
                body: { retentionDays: Number(value) },
              });
              reload();
            } catch (err) {
              setError(errorText(err));
            }
          }}
        >
          <label>
            Keep events for (days)
            <input
              type="number"
              min={30}
              max={3650}
              required
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          </label>
          <button type="submit" className="btn btn-primary">
            Save retention
          </button>
          {error ? (
            <span className="form-error" role="alert">
              {error}
            </span>
          ) : null}
        </form>
      ) : null}
    </section>
  );
}
