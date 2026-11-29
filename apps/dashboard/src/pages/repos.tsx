// Repositories: the linked ones, and linking another from its git remote (the key is the same hash `lk sync on`
// sends, so the CLI and the dashboard name the repository the same way).
import { normalizeRemote, repoIdFromRemote } from "@lanekeeper/protocol/ids";
import { useState } from "react";
import { z } from "zod";
import { api, errorText, type Org, Repo, ReposList } from "../api.ts";
import { A } from "../app.tsx";
import { useResource } from "../data.ts";
import { navigate } from "../router.ts";
import { Ago } from "../ui/marks.tsx";
import { Command, Load, SkeletonRows } from "../ui/states.tsx";

export function ReposPage({ org }: { org: Org }) {
  const repos = useResource(() => api(ReposList, `/orgs/${org.slug}/repos`), [org.slug]);
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Repositories</h1>
          <p className="muted">Repositories whose lanes sync to {org.name}.</p>
        </div>
      </div>
      <Load resource={repos} skeleton={<SkeletonRows rows={3} cols={2} />}>
        {({ repos }) =>
          repos.length === 0 ? (
            <p>None yet. Link one below, or from a terminal in the repository.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Repository</th>
                    <th scope="col">Linked</th>
                  </tr>
                </thead>
                <tbody>
                  {repos.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <A to={`/${org.slug}/repos/${r.id}`}>{r.display_name}</A>
                      </td>
                      <td>
                        <Ago at={r.created_at} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </Load>
      <section className="section" aria-labelledby="link-h">
        <h2 id="link-h">Link a repository</h2>
        <p>
          From a terminal in the repository, on a machine signed in with <code>lk login</code>:
        </p>
        <Command command={`lk sync on --org ${org.slug}`} />
        <p style={{ marginTop: 24 }}>
          Or paste its git remote. Only a hash of the normalized URL is stored as its key.
        </p>
        <LinkForm org={org} />
      </section>
    </>
  );
}

function LinkForm({ org }: { org: Org }) {
  const [remote, setRemote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          const name = normalizeRemote(remote).split("/").slice(-2).join("/");
          const r = await api(z.object({ repo: Repo }), `/orgs/${org.slug}/repos`, {
            method: "POST",
            body: { repoKey: repoIdFromRemote(remote), displayName: name },
          });
          navigate(`/${org.slug}/repos/${r.repo.id}`);
        } catch (err) {
          setError(errorText(err));
          setBusy(false);
        }
      }}
    >
      <div className="form-row">
        <label style={{ flex: "1 1 320px" }}>
          Git remote URL
          <input
            name="remote"
            required
            placeholder="git@github.com:acme/app.git"
            value={remote}
            onChange={(e) => setRemote(e.target.value)}
          />
        </label>
        <button className="btn btn-primary" type="submit" disabled={busy || !remote.trim()}>
          Link repository
        </button>
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
