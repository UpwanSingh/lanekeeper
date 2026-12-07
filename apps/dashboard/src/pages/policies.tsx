// Policies (PLAN.md §23): the organization's policy, in the same YAML as a repository's .lanekeeper/policy.yml.
// Machines with team sync enforce it ahead of each repository's own rules. Anyone in the org can read and test it;
// owners and admins change it. The org policy is Enterprise: below it the API answers no policy (so machines fail
// open), and the page says what the feature needs instead of offering an editor whose saves would be refused.
import { useState } from "react";
import { z } from "zod";
import { api, Billing, errorText, type Org } from "../api.ts";
import { useResource } from "../data.ts";
import { Load, PlanNotice, SkeletonRows } from "../ui/states.tsx";

const OrgPolicy = z.object({ yaml: z.string().nullable(), updatedAt: z.string().nullable() });
const TestResult = z.object({
  decisions: z.array(z.object({ ruleId: z.string(), effect: z.enum(["deny", "warn"]), message: z.string() })),
  ci: z.object({ requireCombinedCheck: z.boolean(), rules: z.array(z.string()) }),
});
type TestResult = z.infer<typeof TestResult>;

const AGENTS = ["claude-code", "cursor", "codex", "copilot", "devin", "human", "other"] as const;

const EXAMPLE = `version: 1
rules:
  - id: no-agent-secrets
    match: { paths: ["**/.env*", "infra/secrets/**"] }
    agents: { kinds: ["claude-code", "cursor", "codex", "other"] }
    effect: deny
    message: "Agents may not edit secrets. Ask a human."
  - id: protect-migrations
    match: { paths: ["db/migrations/**"] }
    require: { claim: exclusive }
`;

export function PoliciesPage({ org }: { org: Org }) {
  const manage = org.role === "owner" || org.role === "admin";
  const current = useResource(async () => {
    const [policy, { billing }] = await Promise.all([
      api(OrgPolicy, `/orgs/${org.slug}/policy`),
      api(z.object({ billing: Billing }), `/orgs/${org.slug}/billing`),
    ]);
    return { ...policy, enterprise: billing.effectivePlan === "enterprise" };
  }, [org.slug]);
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Policies</h1>
          <p className="muted">
            Rules every machine in {org.name} enforces ahead of each repository's own{" "}
            <code>.lanekeeper/policy.yml</code>. A repository rule with the same id as one here is ignored.
          </p>
        </div>
      </div>
      <Load resource={current} skeleton={<SkeletonRows rows={6} cols={1} />}>
        {(p) =>
          p.enterprise ? (
            <Editor org={org} manage={manage} saved={p.yaml} reload={current.reload} />
          ) : (
            <PlanNotice
              plan="enterprise"
              message="Organization policies are part of the Enterprise plan. Each repository's own policy.yml keeps working on every plan."
              orgSlug={org.slug}
            />
          )
        }
      </Load>
    </>
  );
}

function Editor({
  org,
  manage,
  saved,
  reload,
}: {
  org: Org;
  manage: boolean;
  saved: string | null;
  reload: () => void;
}) {
  const [yaml, setYaml] = useState(saved ?? "");
  const [status, setStatus] = useState<{ kind: "error" | "ok"; text: string } | null>(null);
  const [file, setFile] = useState(".env.local");
  const [agent, setAgent] = useState<(typeof AGENTS)[number]>("claude-code");
  const [result, setResult] = useState<TestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  return (
    <>
      <section className="section" aria-labelledby="policy-h">
        <h2 id="policy-h">Organization policy</h2>
        {saved === null && !yaml ? (
          <p>
            No organization policy yet.{" "}
            {manage ? (
              <button type="button" className="btn btn-small" onClick={() => setYaml(EXAMPLE)}>
                Start from an example
              </button>
            ) : null}
          </p>
        ) : null}
        <form
          style={{ display: "grid", gap: 12 }}
          onSubmit={async (e) => {
            e.preventDefault();
            setStatus(null);
            try {
              const r = await api(z.object({ rules: z.array(z.string()) }), `/orgs/${org.slug}/policy`, {
                method: "PUT",
                body: { yaml },
              });
              setStatus({
                kind: "ok",
                text: `Saved ${r.rules.length} rule${r.rules.length === 1 ? "" : "s"}. Machines pick it up within 10 minutes.`,
              });
              reload();
            } catch (err) {
              setStatus({ kind: "error", text: errorText(err) });
            }
          }}
        >
          <label>
            Policy (YAML)
            <textarea
              className="policy-yaml"
              rows={16}
              spellCheck={false}
              readOnly={!manage}
              value={yaml}
              onChange={(e) => setYaml(e.target.value)}
            />
          </label>
          {manage ? (
            <p className="form-row">
              <button type="submit" className="btn btn-primary" disabled={!yaml.trim()}>
                Save policy
              </button>
              {saved !== null ? (
                <button
                  type="button"
                  className="btn btn-small btn-danger"
                  onClick={async () => {
                    if (!window.confirm("Remove the organization policy? Repositories keep their own rules."))
                      return;
                    try {
                      await api(z.looseObject({}), `/orgs/${org.slug}/policy`, { method: "DELETE" });
                      setYaml("");
                      setStatus({ kind: "ok", text: "Removed the organization policy." });
                      reload();
                    } catch (err) {
                      setStatus({ kind: "error", text: errorText(err) });
                    }
                  }}
                >
                  Remove policy
                </button>
              ) : null}
            </p>
          ) : null}
          {status ? (
            <p
              className={status.kind === "error" ? "form-error" : undefined}
              role={status.kind === "error" ? "alert" : "status"}
            >
              {status.text}
            </p>
          ) : null}
        </form>
      </section>

      <section className="section" aria-labelledby="test-h">
        <h2 id="test-h">Test an edit</h2>
        <p>
          What an agent editing a file would be told under the policy above (as typed, saved or not). Claims
          and other lanes live on developers' machines, so here an edit holds no claim and no other lane
          touches the path.
        </p>
        <form
          className="form-row"
          onSubmit={async (e) => {
            e.preventDefault();
            setTestError(null);
            try {
              setResult(
                await api(TestResult, `/orgs/${org.slug}/policy/test`, {
                  method: "POST",
                  body: { yaml: yaml || undefined, file, agentKind: agent },
                }),
              );
            } catch (err) {
              setResult(null);
              setTestError(errorText(err));
            }
          }}
        >
          <label>
            File path
            <input required value={file} onChange={(e) => setFile(e.target.value)} />
          </label>
          <label>
            Agent
            <select value={agent} onChange={(e) => setAgent(e.target.value as (typeof AGENTS)[number])}>
              {AGENTS.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="btn">
            Test
          </button>
        </form>
        {testError ? (
          <p className="form-error" role="alert">
            {testError}
          </p>
        ) : null}
        {result ? (
          <div role="status" style={{ marginTop: 16 }}>
            {result.decisions.length === 0 ? (
              <p>Allowed: no rule applies to {file}.</p>
            ) : (
              <ul className="decisions">
                {result.decisions.map((d) => (
                  <li key={d.ruleId} className={d.effect === "deny" ? "decision-deny" : "decision-warn"}>
                    <strong>{d.effect === "deny" ? "Denied" : "Warned"}</strong> by <code>{d.ruleId}</code>:{" "}
                    {d.message}
                  </li>
                ))}
              </ul>
            )}
            {result.ci.requireCombinedCheck ? (
              <p className="small muted">
                Pull requests also need the GitHub Action's combined check ({result.ci.rules.join(", ")}).
              </p>
            ) : null}
          </div>
        ) : null}
      </section>
    </>
  );
}
