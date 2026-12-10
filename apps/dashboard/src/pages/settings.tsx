// Settings: members and invites, API tokens, single sign-on, Slack, billing, deleting the organization. Owners and
// admins manage; members see.
// Single sign-on, verified domains and SCIM decide who can sign in as whom, so only owners change them.
import { useState } from "react";
import { z } from "zod";
import { API_URL, api, Billing, errorText, Invite, Member, Ok, type Org, Slack, Sso, Token } from "../api.ts";
import { useSession } from "../app.tsx";
import { useResource } from "../data.ts";
import { navigate } from "../router.ts";
import { Action } from "../ui/action.tsx";
import { Ago } from "../ui/marks.tsx";
import { Load, SkeletonRows } from "../ui/states.tsx";
import { TypedConfirm } from "../ui/typed-confirm.tsx";

export function SettingsPage({ org }: { org: Org }) {
  const manage = org.role === "owner" || org.role === "admin";
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Settings</h1>
          <p className="muted">
            {org.name}. You're{" "}
            {org.role === "owner" ? "an owner" : org.role === "admin" ? "an admin" : "a member"}
            {manage ? "." : "; owners and admins change these settings."}
          </p>
        </div>
      </div>
      <Members org={org} manage={manage} />
      <Tokens org={org} />
      <SsoSettings org={org} manage={org.role === "owner"} />
      {org.role === "owner" ? <DomainSettings org={org} /> : null}
      {org.role === "owner" ? <ScimSettings org={org} /> : null}
      {manage ? <GithubActionsSettings org={org} /> : null}
      <SlackSettings org={org} manage={manage} />
      <BillingSettings org={org} manage={manage} />
      {org.role === "owner" ? <DeleteOrg org={org} /> : null}
    </>
  );
}

/** Owners change anyone's role; admins move people between member and admin (never owners). */
const canChangeRole = (mine: Org["role"], theirs: string) =>
  mine === "owner" || (mine === "admin" && theirs !== "owner");

function RoleSelect({
  org,
  member,
  ownerChoice,
  onChange,
}: {
  org: Org;
  member: { id: string; login: string; role: string };
  ownerChoice: boolean;
  onChange: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <select
        aria-label={`Role for ${member.login}`}
        value={member.role}
        onChange={async (e) => {
          setError(null);
          try {
            await api(Ok, `/orgs/${org.slug}/members/${member.id}`, {
              method: "PATCH",
              body: { role: e.target.value },
            });
            onChange();
          } catch (err) {
            setError(errorText(err));
          }
        }}
      >
        {ownerChoice ? <option value="owner">owner</option> : null}
        <option value="admin">admin</option>
        <option value="member">member</option>
      </select>
      {error ? (
        <span className="form-error" role="alert">
          {" "}
          {error}
        </span>
      ) : null}
    </>
  );
}

function Members({ org, manage }: { org: Org; manage: boolean }) {
  const { me } = useSession();
  const members = useResource(
    () => api(z.object({ members: z.array(Member) }), `/orgs/${org.slug}/members`),
    [org.slug],
  );
  const invites = useResource(
    () =>
      manage
        ? api(z.object({ invites: z.array(Invite) }), `/orgs/${org.slug}/invites`)
        : Promise.resolve({ invites: [] }),
    [org.slug, manage],
  );
  const [login, setLogin] = useState("");
  const [role, setRole] = useState<"member" | "admin">("member");
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <section className="section" aria-labelledby="members-h">
      <h2 id="members-h">Members</h2>
      <Load resource={members} skeleton={<SkeletonRows rows={2} cols={3} />}>
        {({ members: list }) => (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">GitHub login</th>
                  <th scope="col">Role</th>
                  <th scope="col">
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.map((m) => (
                  <tr key={m.id}>
                    <td>{m.login}</td>
                    <td>
                      {canChangeRole(org.role, m.role) && m.id !== me.user.id ? (
                        <RoleSelect
                          org={org}
                          member={m}
                          ownerChoice={org.role === "owner"}
                          onChange={members.reload}
                        />
                      ) : (
                        m.role
                      )}
                    </td>
                    <td style={{ textAlign: "right" }}>
                      {(manage && (org.role === "owner" || m.role !== "owner")) || m.id === me.user.id ? (
                        <Action
                          label={m.id === me.user.id ? "Leave" : "Remove"}
                          className="btn btn-small btn-danger"
                          confirm={
                            m.id === me.user.id ? `Leave ${org.name}?` : `Remove ${m.login} from ${org.name}?`
                          }
                          run={async () => {
                            await api(Ok, `/orgs/${org.slug}/members/${m.id}`, { method: "DELETE" });
                            if (m.id === me.user.id) window.location.assign("/");
                            else members.reload();
                          }}
                        />
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Load>
      {manage ? (
        <>
          <h3 style={{ marginTop: 32, marginBottom: 12 }}>Invite someone</h3>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setError(null);
              try {
                const r = await api(z.object({ url: z.string() }), `/orgs/${org.slug}/invites`, {
                  method: "POST",
                  body: { githubLogin: login, role },
                });
                setLink(r.url);
                setLogin("");
                invites.reload();
              } catch (err) {
                setError(errorText(err));
              }
            }}
          >
            <div className="form-row">
              <label>
                Their GitHub login
                <input
                  required
                  pattern="[A-Za-z0-9-]{1,39}"
                  value={login}
                  onChange={(e) => setLogin(e.target.value)}
                />
              </label>
              <label>
                Role
                <select
                  value={role}
                  onChange={(e) => setRole(e.target.value === "admin" ? "admin" : "member")}
                >
                  <option value="member">Member</option>
                  <option value="admin">Admin</option>
                </select>
              </label>
              <button type="submit" className="btn btn-primary">
                Create invite link
              </button>
            </div>
            {error ? (
              <p className="form-error" role="alert">
                {error}
              </p>
            ) : null}
          </form>
          {link ? (
            <div style={{ marginTop: 16, display: "grid", gap: 8 }} role="status">
              <p>Send this link to them. It works once, for that GitHub account, for 14 days.</p>
              <code className="secret">{link}</code>
            </div>
          ) : null}
          {invites.state === "ready" && invites.data.invites.length ? (
            <div className="table-wrap" style={{ marginTop: 24 }}>
              <table>
                <caption className="visually-hidden">Pending invites</caption>
                <thead>
                  <tr>
                    <th scope="col">Invited</th>
                    <th scope="col">Role</th>
                    <th scope="col">Expires</th>
                    <th scope="col">
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {invites.data.invites.map((i) => (
                    <tr key={i.id}>
                      <td>{i.github_login}</td>
                      <td>{i.role}</td>
                      <td className="small">
                        <Ago at={i.expires_at} />
                      </td>
                      <td style={{ textAlign: "right" }}>
                        <Action
                          label="Withdraw"
                          className="btn btn-small btn-danger"
                          confirm={`Withdraw the invite for ${i.github_login}? The link stops working.`}
                          run={async () => {
                            await api(Ok, `/orgs/${org.slug}/invites/${i.id}`, { method: "DELETE" });
                            invites.reload();
                          }}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

const SCOPES = [
  ["sync", "Sync lanes (the daemon)"],
  ["ci", "Report PR checks (the GitHub Action)"],
  ["read", "Read data"],
  ["admin", "Everything"],
] as const;

function Tokens({ org }: { org: Org }) {
  const tokens = useResource(() => api(z.object({ tokens: z.array(Token) }), "/tokens"), []);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["ci"]);
  const [created, setCreated] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <section className="section" aria-labelledby="tokens-h">
      <h2 id="tokens-h">API tokens</h2>
      <p>
        Tokens let the GitHub Action and scripts act as you. A token made here only works in {org.name}.{" "}
        <code>lk login</code> makes its own.
      </p>
      <Load resource={tokens} skeleton={<SkeletonRows rows={2} cols={4} />}>
        {({ tokens: list }) =>
          list.length === 0 ? (
            <p className="muted">You have no tokens.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Can</th>
                    <th scope="col">Last used</th>
                    <th scope="col">
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((t) => (
                    <tr key={t.id}>
                      <td>{t.name}</td>
                      <td className="mono small">{t.scopes}</td>
                      <td className="small">{t.last_used_at ? <Ago at={t.last_used_at} /> : "Never"}</td>
                      <td style={{ textAlign: "right" }}>
                        <Action
                          label="Revoke"
                          className="btn btn-small btn-danger"
                          confirm={`Revoke ${t.name}? Anything using it stops working.`}
                          run={async () => {
                            await api(Ok, `/tokens/${t.id}`, { method: "DELETE" });
                            tokens.reload();
                          }}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </Load>
      <form
        style={{ marginTop: 24, display: "grid", gap: 12 }}
        onSubmit={async (e) => {
          e.preventDefault();
          setError(null);
          try {
            const r = await api(z.object({ token: z.string() }), "/tokens", {
              method: "POST",
              body: { name, scopes, org: org.slug },
            });
            setCreated(r.token);
            setName("");
            tokens.reload();
          } catch (err) {
            setError(errorText(err));
          }
        }}
      >
        <label style={{ maxWidth: 360 }}>
          Token name
          <input
            required
            maxLength={100}
            value={name}
            placeholder="GitHub Action"
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 6 }}>
          <legend className="small" style={{ fontWeight: 600, marginBottom: 6 }}>
            What it can do
          </legend>
          {SCOPES.map(([s, text]) => (
            <label key={s} className="check">
              <input
                type="checkbox"
                checked={scopes.includes(s)}
                onChange={(e) => setScopes(e.target.checked ? [...scopes, s] : scopes.filter((x) => x !== s))}
              />
              {text}
            </label>
          ))}
        </fieldset>
        <p>
          <button type="submit" className="btn btn-primary" disabled={scopes.length === 0}>
            Create token
          </button>
        </p>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
      {created ? (
        <div style={{ marginTop: 16, display: "grid", gap: 8 }} role="status">
          <p>Copy it now; it isn't shown again.</p>
          <code className="secret">{created}</code>
        </div>
      ) : null}
    </section>
  );
}

const Domains = z.object({
  domains: z.array(
    z.object({
      domain: z.string(),
      verifiedAt: z.string().nullable(),
      record: z.object({ name: z.string(), type: z.string(), value: z.string() }),
    }),
  ),
});

/** Domains the org proves it controls with a DNS TXT record; people with an email there can start SSO by email. */
function DomainSettings({ org }: { org: Org }) {
  const domains = useResource(() => api(Domains, `/orgs/${org.slug}/domains`), [org.slug]);
  const [domain, setDomain] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <section className="section" aria-labelledby="domains-h">
      <h2 id="domains-h">Verified domains</h2>
      <p>
        Prove {org.name} controls a domain by adding a DNS TXT record. People with an email address there can
        then start single sign-on with their email instead of the organization's short name.
      </p>
      <Load resource={domains} skeleton={<SkeletonRows rows={1} cols={3} />}>
        {({ domains: list }) =>
          list.length === 0 ? (
            <p className="muted">No domains yet.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Domain</th>
                    <th scope="col">TXT record</th>
                    <th scope="col">Status</th>
                    <th scope="col">
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((d) => (
                    <tr key={d.domain}>
                      <td>{d.domain}</td>
                      <td className="small mono">
                        {d.record.name}
                        <br />
                        {d.record.value}
                      </td>
                      <td className="small">
                        {d.verifiedAt ? (
                          <>
                            Verified <Ago at={d.verifiedAt} />
                          </>
                        ) : (
                          "Not verified"
                        )}
                      </td>
                      <td style={{ textAlign: "right" }}>
                        {d.verifiedAt ? null : (
                          <Action
                            label="Verify"
                            run={async () => {
                              await api(z.looseObject({}), `/orgs/${org.slug}/domains/${d.domain}/verify`, {
                                method: "POST",
                              });
                              domains.reload();
                            }}
                          />
                        )}{" "}
                        <Action
                          label="Remove"
                          className="btn btn-small btn-danger"
                          confirm={`Remove ${d.domain}?`}
                          run={async () => {
                            await api(Ok, `/orgs/${org.slug}/domains/${d.domain}`, { method: "DELETE" });
                            domains.reload();
                          }}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </Load>
      <form
        className="form-row"
        style={{ marginTop: 16 }}
        onSubmit={async (e) => {
          e.preventDefault();
          setError(null);
          try {
            await api(z.looseObject({}), `/orgs/${org.slug}/domains`, { method: "POST", body: { domain } });
            setDomain("");
            domains.reload();
          } catch (err) {
            setError(errorText(err));
          }
        }}
      >
        <label>
          Domain
          <input required value={domain} placeholder="acme.com" onChange={(e) => setDomain(e.target.value)} />
        </label>
        <button type="submit" className="btn">
          Add domain
        </button>
        {error ? (
          <span className="form-error" role="alert">
            {error}
          </span>
        ) : null}
      </form>
    </section>
  );
}

const ScimStatus = z.object({
  enabled: z.boolean(),
  baseUrl: z.string(),
  createdAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
});

/** SCIM directory sync: the base URL and a token for the IdP's provisioning settings (owners only). */
function ScimSettings({ org }: { org: Org }) {
  const status = useResource(() => api(ScimStatus, `/orgs/${org.slug}/scim`), [org.slug]);
  const [token, setToken] = useState<string | null>(null);
  return (
    <section className="section" aria-labelledby="scim-h">
      <h2 id="scim-h">Directory sync (SCIM)</h2>
      <p>
        Let your identity provider (Okta, Entra ID, …) add people to {org.name} and remove them when they
        leave. People it deactivates lose access here and can't sign in with single sign-on.
      </p>
      <Load resource={status} skeleton={<SkeletonRows rows={1} cols={2} />}>
        {(s) => (
          <>
            <dl className="facts">
              <dt>Base URL</dt>
              <dd>
                <code>{s.baseUrl}</code>
              </dd>
              <dt>Status</dt>
              <dd>
                {s.enabled ? (
                  <>
                    On since <Ago at={s.createdAt ?? ""} />
                    {s.lastUsedAt ? (
                      <>
                        ; last used <Ago at={s.lastUsedAt} />
                      </>
                    ) : (
                      "; not used yet"
                    )}
                  </>
                ) : (
                  "Off"
                )}
              </dd>
            </dl>
            <p className="form-row">
              <Action
                label={s.enabled ? "Replace the token" : "Turn on and create a token"}
                confirm={s.enabled ? "Replace the SCIM token? The old one stops working at once." : undefined}
                run={async () => {
                  const r = await api(z.object({ token: z.string() }), `/orgs/${org.slug}/scim/token`, {
                    method: "POST",
                  });
                  setToken(r.token);
                  status.reload();
                }}
              />
              {s.enabled ? (
                <Action
                  label="Turn off"
                  className="btn btn-small btn-danger"
                  confirm="Turn off directory sync? Your identity provider's requests start failing; nobody loses access."
                  run={async () => {
                    await api(Ok, `/orgs/${org.slug}/scim`, { method: "DELETE" });
                    setToken(null);
                    status.reload();
                  }}
                />
              ) : null}
            </p>
            {token ? (
              <div style={{ display: "grid", gap: 8 }} role="status">
                <p>Paste this into your identity provider as the bearer token. It isn't shown again.</p>
                <code className="secret">{token}</code>
              </div>
            ) : null}
          </>
        )}
      </Load>
    </section>
  );
}

function SsoSettings({ org, manage }: { org: Org; manage: boolean }) {
  const sso = useResource(() => api(Sso, `/orgs/${org.slug}/sso`), [org.slug]);
  return (
    <section className="section" aria-labelledby="sso-h">
      <h2 id="sso-h">Single sign-on</h2>
      <p>
        Let people sign in through your identity provider (OpenID Connect). Members who sign in this way join{" "}
        {org.name} automatically. Owners can always sign in with GitHub, so requiring SSO can't lock the
        organization out.
      </p>
      <Load resource={sso} skeleton={<SkeletonRows rows={1} cols={2} />}>
        {(s) =>
          !s.available ? (
            <p className="muted">Single sign-on isn't set up on this server (SECRETS_KEY).</p>
          ) : (
            <div style={{ display: "grid", gap: 16, maxWidth: "var(--measure)" }}>
              <p role="status">
                {s.configured ? (
                  <>
                    Signing in through <strong>{s.issuer}</strong>
                    {s.enforced ? ", required for admins and members" : ""}.
                  </>
                ) : (
                  "Not configured."
                )}
              </p>
              {manage ? (
                <SsoForm org={org} s={s} reload={sso.reload} />
              ) : (
                <p className="muted">Only owners change single sign-on.</p>
              )}
              {manage && s.configured ? <SsoRoles org={org} /> : null}
            </div>
          )
        }
      </Load>
    </section>
  );
}

function SsoForm({ org, s, reload }: { org: Org; s: Sso; reload: () => void }) {
  const [kind, setKind] = useState<"oidc" | "workos">(s.kind ?? "oidc");
  const [issuer, setIssuer] = useState(s.issuer ?? "");
  const [organization, setOrganization] = useState(s.organization ?? "");
  const [clientId, setClientId] = useState(s.clientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [domains, setDomains] = useState((s.allowedDomains ?? []).join(", "));
  const [enforced, setEnforced] = useState(s.enforced ?? false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  return (
    <form
      style={{ display: "grid", gap: 12 }}
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        setSaved(false);
        try {
          const allowedDomains = domains
            .split(",")
            .map((d) => d.trim())
            .filter(Boolean);
          await api(Ok, `/orgs/${org.slug}/sso`, {
            method: "PUT",
            body:
              kind === "workos"
                ? { kind, organization, clientId, clientSecret, allowedDomains, enforced }
                : { kind, issuer, clientId, clientSecret, allowedDomains, enforced },
          });
          setClientSecret("");
          setSaved(true);
          reload();
        } catch (err) {
          setError(errorText(err));
        }
      }}
    >
      <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 6 }}>
        <legend className="small" style={{ fontWeight: 600, marginBottom: 6 }}>
          How your identity provider connects
        </legend>
        <label className="check">
          <input type="radio" name="sso-kind" checked={kind === "oidc"} onChange={() => setKind("oidc")} />
          OpenID Connect, directly (Okta, Entra ID, Google Workspace, Keycloak, …)
        </label>
        <label className="check">
          <input
            type="radio"
            name="sso-kind"
            checked={kind === "workos"}
            onChange={() => setKind("workos")}
          />
          SAML or another protocol, through WorkOS
        </label>
      </fieldset>
      <p className="small">
        Register this redirect URI with {kind === "workos" ? "WorkOS" : "your identity provider"}:
      </p>
      <code className="secret">{s.redirectUri}</code>
      {kind === "workos" ? (
        <label>
          WorkOS organization ID
          <input
            required
            pattern="org_[0-9A-Za-z]{1,64}"
            value={organization}
            placeholder="org_01H…"
            onChange={(e) => setOrganization(e.target.value.trim())}
          />
        </label>
      ) : (
        <label>
          Issuer URL
          <input
            type="url"
            required
            value={issuer}
            placeholder="https://idp.example.com"
            onChange={(e) => setIssuer(e.target.value)}
          />
        </label>
      )}
      <label>
        {kind === "workos" ? "WorkOS client ID" : "Client ID"}
        <input required value={clientId} onChange={(e) => setClientId(e.target.value)} />
      </label>
      <label>
        {kind === "workos" ? "WorkOS API key" : "Client secret"}
        <input
          type="password"
          required
          autoComplete="off"
          value={clientSecret}
          placeholder={s.configured ? "Enter it again to save changes" : ""}
          onChange={(e) => setClientSecret(e.target.value)}
        />
      </label>
      <label>
        Allowed email domains
        <input
          required
          value={domains}
          placeholder="acme.com, acme.co.uk"
          aria-describedby="sso-domains-help"
          onChange={(e) => setDomains(e.target.value)}
        />
      </label>
      <p id="sso-domains-help" className="small muted">
        Only people whose verified email is in one of these domains can join or sign in, even if your identity
        provider lets others sign up.
      </p>
      <label className="check">
        <input type="checkbox" checked={enforced} onChange={(e) => setEnforced(e.target.checked)} />
        Require SSO for admins and members (and the API tokens they create)
      </label>
      <div className="form-row">
        <button type="submit" className="btn btn-primary">
          Save SSO settings
        </button>
        {s.configured ? (
          <Action
            label="Remove SSO"
            className="btn btn-danger"
            confirm="Remove single sign-on? Members who only sign in through it lose browser access until it's set up again."
            run={async () => {
              await api(Ok, `/orgs/${org.slug}/sso`, { method: "DELETE" });
              reload();
            }}
          />
        ) : null}
      </div>
      {saved ? <p role="status">Saved SSO settings.</p> : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

const RoleMapping = z.object({ group: z.string(), role: z.enum(["admin", "member"]) });
const SsoRoleConfig = z.object({
  config: z
    .object({ claim: z.string(), authoritative: z.boolean(), mappings: z.array(RoleMapping) })
    .nullable(),
});

/** Roles from the identity provider's groups (ADR 0039): applied at each SSO sign-in. Owners only. */
function SsoRoles({ org }: { org: Org }) {
  const roles = useResource(() => api(SsoRoleConfig, `/orgs/${org.slug}/sso/roles`), [org.slug]);
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <h3 id="sso-roles-h">Roles from your identity provider's groups</h3>
      <p className="small">
        At each sign-in, someone in a group you map to admin becomes an admin. Owners never change, and a
        sign-in that carries no groups changes nothing. Okta sends groups once its app has a groups claim;
        Entra ID sends group object IDs (up to 200 per person).
      </p>
      <Load resource={roles} skeleton={<SkeletonRows rows={2} cols={2} />}>
        {({ config }) => <SsoRolesForm org={org} config={config} reload={roles.reload} />}
      </Load>
    </div>
  );
}

function SsoRolesForm({
  org,
  config,
  reload,
}: {
  org: Org;
  config: z.infer<typeof SsoRoleConfig>["config"];
  reload: () => void;
}) {
  const [claim, setClaim] = useState(config?.claim ?? "groups");
  const [authoritative, setAuthoritative] = useState(config?.authoritative ?? false);
  const [rows, setRows] = useState<z.infer<typeof RoleMapping>[]>(
    config?.mappings ?? [{ group: "", role: "admin" }],
  );
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const setRow = (i: number, row: z.infer<typeof RoleMapping>) =>
    setRows(rows.map((r, j) => (j === i ? row : r)));
  return (
    <form
      aria-labelledby="sso-roles-h"
      style={{ display: "grid", gap: 12 }}
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        setSaved(false);
        try {
          const mappings = rows.map((r) => ({ group: r.group.trim(), role: r.role })).filter((r) => r.group);
          await api(Ok, `/orgs/${org.slug}/sso/roles`, {
            method: "PUT",
            body: { claim: claim.trim() || "groups", authoritative, mappings },
          });
          setSaved(true);
          reload();
        } catch (err) {
          setError(errorText(err));
        }
      }}
    >
      {rows.map((r, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity until saved; the index is their order
        <div className="form-row" key={i}>
          <label>
            Group
            <input
              value={r.group}
              maxLength={256}
              placeholder="eng-leads, or an Entra group ID"
              onChange={(e) => setRow(i, { ...r, group: e.target.value })}
            />
          </label>
          <label>
            Role
            <select
              value={r.role}
              onChange={(e) => setRow(i, { ...r, role: e.target.value === "member" ? "member" : "admin" })}
            >
              <option value="admin">Admin</option>
              <option value="member">Member</option>
            </select>
          </label>
          {rows.length > 1 ? (
            <button
              type="button"
              className="btn btn-small"
              aria-label={`Remove ${r.group || "this group"}`}
              onClick={() => setRows(rows.filter((_, j) => j !== i))}
            >
              Remove
            </button>
          ) : null}
        </div>
      ))}
      <div>
        <button
          type="button"
          className="btn btn-small"
          disabled={rows.length >= 100}
          onClick={() => setRows([...rows, { group: "", role: "member" }])}
        >
          Add a group
        </button>
      </div>
      <label>
        Claim that lists the groups
        <input value={claim} maxLength={100} onChange={(e) => setClaim(e.target.value)} />
      </label>
      <label className="check">
        <input type="checkbox" checked={authoritative} onChange={(e) => setAuthoritative(e.target.checked)} />
        The groups decide both ways: someone in no admin group becomes a member
      </label>
      <div className="form-row">
        <button type="submit" className="btn btn-primary">
          Save group roles
        </button>
        {config ? (
          <Action
            label="Stop using groups"
            className="btn btn-danger"
            confirm="Stop setting roles from groups? Everyone keeps the role they have now."
            run={async () => {
              await api(Ok, `/orgs/${org.slug}/sso/roles`, { method: "DELETE" });
              reload();
            }}
          />
        ) : null}
      </div>
      {saved ? <p role="status">Saved group roles.</p> : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

function SlackSettings({ org, manage }: { org: Org; manage: boolean }) {
  const slack = useResource(() => api(Slack, `/orgs/${org.slug}/slack`), [org.slug]);
  const connected = new URLSearchParams(window.location.search).get("slack") === "connected";
  return (
    <section className="section" aria-labelledby="slack-h">
      <h2 id="slack-h">Slack</h2>
      <p>
        Post new high clashes and pull requests that break to a channel. Messages carry names and links, never
        code.
      </p>
      <Load resource={slack} skeleton={<SkeletonRows rows={1} cols={2} />}>
        {(s) =>
          !s.available ? (
            <p className="muted">Slack isn't set up on this server (SLACK_CLIENT_ID and SECRETS_KEY).</p>
          ) : !s.installed ? (
            manage ? (
              <a className="btn btn-primary" href={`${API_URL}/v1/orgs/${org.slug}/slack/install`}>
                Connect Slack
              </a>
            ) : (
              <p className="muted">Not connected. An owner or admin can connect it.</p>
            )
          ) : (
            <SlackConnected org={org} s={s} manage={manage} reload={slack.reload} justConnected={connected} />
          )
        }
      </Load>
    </section>
  );
}

function SlackConnected({
  org,
  s,
  manage,
  reload,
  justConnected,
}: {
  org: Org;
  s: Slack;
  manage: boolean;
  reload: () => void;
  justConnected: boolean;
}) {
  const channels = useResource(
    () =>
      api(
        z.object({ channels: z.array(z.object({ id: z.string(), name: z.string() })) }),
        `/orgs/${org.slug}/slack/channels`,
      ),
    [org.slug],
  );
  const [error, setError] = useState<string | null>(null);
  const patch = async (body: unknown) => {
    setError(null);
    try {
      await api(Ok, `/orgs/${org.slug}/slack`, { method: "PATCH", body });
      reload();
    } catch (err) {
      setError(errorText(err));
    }
  };
  const settings = s.settings ?? {
    highClashes: true,
    ciBreaks: true,
    budgets: true,
    landing: true,
    digest: true,
  };
  return (
    <div style={{ display: "grid", gap: 16, maxWidth: "var(--measure)" }}>
      <p role={justConnected ? "status" : undefined}>
        Connected to the <strong>{s.team}</strong> workspace
        {s.channel ? (
          <>
            , posting to <strong>#{s.channel.name}</strong>
          </>
        ) : (
          ". Pick a channel to start posting"
        )}
        .
      </p>
      <label style={{ maxWidth: 320 }}>
        Channel
        <select
          disabled={!manage || channels.state !== "ready"}
          value={s.channel?.id ?? ""}
          onChange={(e) => {
            const c =
              channels.state === "ready" ? channels.data.channels.find((x) => x.id === e.target.value) : null;
            if (c) void patch({ channel: c });
          }}
        >
          <option value="" disabled>
            {channels.state === "loading" ? "Loading channels…" : "Choose a channel"}
          </option>
          {channels.state === "ready"
            ? channels.data.channels.map((c) => (
                <option key={c.id} value={c.id}>
                  #{c.name}
                </option>
              ))
            : null}
        </select>
      </label>
      {channels.state === "error" ? <p className="form-error">{channels.error.message}</p> : null}
      <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 6 }}>
        <legend className="small" style={{ fontWeight: 600, marginBottom: 6 }}>
          Post when
        </legend>
        <label className="check">
          <input
            type="checkbox"
            disabled={!manage}
            checked={settings.highClashes}
            onChange={(e) => void patch({ settings: { ...settings, highClashes: e.target.checked } })}
          />
          A new high-severity clash opens
        </label>
        <label className="check">
          <input
            type="checkbox"
            disabled={!manage}
            checked={settings.ciBreaks}
            onChange={(e) => void patch({ settings: { ...settings, ciBreaks: e.target.checked } })}
          />
          A pull request's check turns to "breaks"
        </label>
        <label className="check">
          <input
            type="checkbox"
            disabled={!manage}
            checked={settings.budgets}
            onChange={(e) => void patch({ settings: { ...settings, budgets: e.target.checked } })}
          />
          A monthly budget passes 80% or 100%
        </label>
        <label className="check">
          <input
            type="checkbox"
            disabled={!manage}
            checked={settings.landing}
            onChange={(e) => void patch({ settings: { ...settings, landing: e.target.checked } })}
          />
          A pull request lands, or the landing queue takes one out
        </label>
        <label className="check">
          <input
            type="checkbox"
            disabled={!manage}
            checked={settings.digest}
            onChange={(e) => void patch({ settings: { ...settings, digest: e.target.checked } })}
          />
          Every Monday, a summary of last week; and before a Team trial ends, what it did
        </label>
      </fieldset>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {manage ? (
        <p>
          <Action
            label="Disconnect Slack"
            className="btn btn-small btn-danger"
            confirm="Disconnect Slack? Lanekeeper stops posting and forgets the workspace's token."
            run={async () => {
              await api(Ok, `/orgs/${org.slug}/slack`, { method: "DELETE" });
              reload();
            }}
          />
        </p>
      ) : null}
    </div>
  );
}

const PLAN_TEXT: Record<string, string> = { free: "Free", team: "Team", enterprise: "Enterprise" };

/** The public site, where the terms and the refund policy live (one site for every dashboard). */
const SITE = "https://lanekeeper.dev";

/**
 * The terms next to the billing buttons: who sells the subscription, what subscribing accepts, and (once paying) how
 * cancelling works, with links to the terms of service and the refund policy.
 */
export function BillingTerms({ paid }: { paid: boolean }) {
  const terms = <a href={`${SITE}/terms`}>terms of service</a>;
  const refunds = <a href={`${SITE}/refunds`}>refund policy</a>;
  return (
    <p className="muted small">
      {paid ? (
        <>
          Cancel any time in Manage billing; Team stays on until the end of the period you paid for. See the{" "}
          {refunds} and the {terms}.
        </>
      ) : (
        <>
          Paddle sells the subscription as our reseller and handles payment. Subscribing accepts the {terms}{" "}
          and the {refunds}.
        </>
      )}
    </p>
  );
}
const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });

function BillingSettings({ org, manage }: { org: Org; manage: boolean }) {
  const billing = useResource(
    () => api(z.object({ billing: Billing }), `/orgs/${org.slug}/billing`),
    [org.slug],
  );
  const go = async (path: string, body?: unknown) => {
    const r = await api(z.object({ url: z.string().url() }), path, {
      method: "POST",
      ...(body ? { body } : {}),
    });
    window.location.assign(r.url);
  };
  return (
    <section className="section" id="billing" aria-labelledby="billing-h">
      <h2 id="billing-h">Billing</h2>
      <Load resource={billing} skeleton={<SkeletonRows rows={2} cols={2} />}>
        {({ billing: b }) => {
          const now = new Date().toISOString();
          const trial = b.status === "trialing" && b.trialEndsAt && b.trialEndsAt > now;
          const paid = b.status === "active" || b.status === "past_due";
          return (
            <div className="plan-box">
              <p>
                <strong>{PLAN_TEXT[b.effectivePlan] ?? b.effectivePlan}</strong>
                {trial && b.trialEndsAt ? <> trial, until {day(b.trialEndsAt)}</> : null}
                {b.status === "past_due" && b.graceUntil ? (
                  <>. The last payment failed; Team features stay on until {day(b.graceUntil)}</>
                ) : null}
                {b.effectivePlan === "free" ? (
                  <>. Team sync, Slack and long history are off; local tools keep working</>
                ) : null}
                .
              </p>
              <p className="muted small">
                {b.activeDevelopers} active {b.activeDevelopers === 1 ? "developer" : "developers"} this month
                {paid ? `, ${b.seats} ${b.seats === 1 ? "seat" : "seats"} billed` : ""}
                {b.currentPeriodEnd ? `, renews ${day(b.currentPeriodEnd)}` : ""}.
              </p>
              {manage ? (
                <div className="form-row">
                  {paid ? (
                    <Action
                      label="Manage billing"
                      className="btn"
                      run={() => go(`/orgs/${org.slug}/billing/portal`)}
                    />
                  ) : (
                    <>
                      <Action
                        label="Subscribe monthly"
                        className="btn btn-primary"
                        run={() => go(`/orgs/${org.slug}/billing/checkout`, { interval: "month" })}
                      />
                      <Action
                        label="Subscribe yearly"
                        className="btn"
                        run={() => go(`/orgs/${org.slug}/billing/checkout`, { interval: "year" })}
                      />
                    </>
                  )}
                </div>
              ) : null}
              {manage ? <BillingTerms paid={paid} /> : null}
            </div>
          );
        }}
      </Load>
    </section>
  );
}

/** Owners delete the organization and everything stored for it; the API refuses while a subscription bills. */
function DeleteOrg({ org }: { org: Org }) {
  const { reload } = useSession();
  return (
    <section className="section" id="delete" aria-labelledby="delete-h">
      <h2 id="delete-h">Delete this organization</h2>
      <p>
        Removes its repositories' lanes and history, members, invitations, tokens, settings and audit log.
        Members keep their accounts and their local tools. If it has a subscription, cancel it in Manage
        billing first and delete once it has ended. This can't be undone.
      </p>
      <TypedConfirm
        expected={org.slug}
        prompt="To confirm, type the organization's short name"
        label="Delete organization"
        run={async () => {
          await api(Ok, `/orgs/${org.slug}`, { method: "DELETE", body: { confirm: org.slug } });
          reload();
          navigate("/", { replace: true });
        }}
      />
    </section>
  );
}

const GithubActions = z.object({
  approved: z.array(
    z.object({
      github_repository_id: z.string(),
      repository: z.string(),
      repo_id: z.string(),
      created_at: z.string(),
    }),
  ),
  pending: z.array(
    z.object({
      github_repository_id: z.string(),
      github_owner_id: z.string(),
      repository: z.string(),
      repo_id: z.string(),
      workflow: z.string().nullable(),
      last_at: z.string(),
    }),
  ),
});

/**
 * Repositories whose GitHub Actions may sign in with their run's OIDC token instead of a pasted API token (ADR
 * 0038): requests to approve once, and the approved ones. Owners and admins.
 */
function GithubActionsSettings({ org }: { org: Org }) {
  const state = useResource(() => api(GithubActions, `/orgs/${org.slug}/github-actions`), [org.slug]);
  return (
    <section className="section" id="github-actions" aria-labelledby="gha-h">
      <h2 id="gha-h">GitHub Actions</h2>
      <p>
        Instead of pasting an API token into a repository's secrets, its workflow can sign in with GitHub's
        own token: set <code>cloud-org: {org.slug}</code> and <code>permissions: id-token: write</code>. The
        first run asks here; allow it once, and later runs sign in on their own.
      </p>
      <Load resource={state} skeleton={<SkeletonRows rows={1} cols={3} />}>
        {({ approved, pending }) => (
          <>
            {pending.length ? (
              <div className="table-wrap">
                <table aria-label="Asking to sign in">
                  <thead>
                    <tr>
                      <th scope="col">Asking to sign in</th>
                      <th scope="col">Workflow</th>
                      <th scope="col">Last asked</th>
                      <th scope="col">
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {pending.map((r) => (
                      <tr key={r.github_repository_id}>
                        <td>
                          {r.repository}
                          <span className="muted small">
                            {" "}
                            (GitHub ids: repository {r.github_repository_id}, owner {r.github_owner_id})
                          </span>
                        </td>
                        <td className="small">{r.workflow ?? "—"}</td>
                        <td className="small">
                          <Ago at={r.last_at} />
                        </td>
                        <td style={{ textAlign: "right" }}>
                          <Action
                            label="Allow"
                            className="btn btn-small btn-primary"
                            run={async () => {
                              await api(
                                GithubActions,
                                `/orgs/${org.slug}/github-actions/${r.github_repository_id}/approve`,
                                {
                                  method: "POST",
                                },
                              );
                              state.reload();
                            }}
                          />{" "}
                          <Action
                            label="Dismiss"
                            run={async () => {
                              await api(
                                GithubActions,
                                `/orgs/${org.slug}/github-actions/${r.github_repository_id}`,
                                {
                                  method: "DELETE",
                                },
                              );
                              state.reload();
                            }}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            {approved.length ? (
              <div className="table-wrap">
                <table aria-label="Allowed to sign in">
                  <thead>
                    <tr>
                      <th scope="col">Allowed to sign in</th>
                      <th scope="col">Since</th>
                      <th scope="col">
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {approved.map((r) => (
                      <tr key={r.github_repository_id}>
                        <td>{r.repository}</td>
                        <td className="small">
                          <Ago at={r.created_at} />
                        </td>
                        <td style={{ textAlign: "right" }}>
                          <Action
                            label="Remove"
                            className="btn btn-small btn-danger"
                            confirm={`Stop ${r.repository}'s GitHub Actions from signing in? Runs signed in now stop at once.`}
                            run={async () => {
                              await api(
                                GithubActions,
                                `/orgs/${org.slug}/github-actions/${r.github_repository_id}`,
                                {
                                  method: "DELETE",
                                },
                              );
                              state.reload();
                            }}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            {!pending.length && !approved.length ? (
              <p className="muted">No repository has asked yet.</p>
            ) : null}
          </>
        )}
      </Load>
    </section>
  );
}
