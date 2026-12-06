// Create an organization (the first thing a new user does). Orgs start a 14-day Team trial.
import { useState } from "react";
import { z } from "zod";
import { api, errorText, Org } from "../api.ts";
import { A, useSession } from "../app.tsx";
import { navigate } from "../router.ts";
import { LaneDivider } from "../ui/marks.tsx";

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 39);

export function NewOrgPage() {
  const { me, reload } = useSession();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const effective = touched ? slug : slugify(name);
  return (
    <main className="solo" id="main">
      <h1>Create an organization</h1>
      <p className="muted">
        An organization holds your team's repositories, members and billing. It starts with 14 days of the
        Team plan.
      </p>
      <LaneDivider />
      <form
        style={{ display: "grid", gap: 16 }}
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            const r = await api(z.object({ org: Org }), "/orgs", {
              method: "POST",
              body: { slug: effective, name },
            });
            reload();
            navigate(`/${r.org.slug}/repos`, { replace: true });
          } catch (err) {
            setError(errorText(err));
            setBusy(false);
          }
        }}
      >
        <label>
          Name
          <input
            name="name"
            required
            maxLength={100}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          {/* One span: the label stacks its children, so bare text and <code> would land on separate lines. */}
          <span>
            Short name (used in links and in <code>lk sync on --org &lt;name&gt;</code>)
          </span>
          <input
            name="slug"
            required
            pattern="[a-z0-9]([a-z0-9-]{0,37}[a-z0-9])?"
            value={effective}
            onChange={(e) => {
              setTouched(true);
              setSlug(e.target.value);
            }}
          />
        </label>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="form-row">
          <button className="btn btn-primary" type="submit" disabled={busy}>
            Create organization
          </button>
          {me.orgs[0] ? <A to={`/${me.orgs[0].slug}`}>Cancel</A> : null}
          <A to="/account">Your account</A>
        </div>
      </form>
    </main>
  );
}
