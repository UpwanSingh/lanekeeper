// Your account (the privacy policy's rights): download a copy of your data, or delete the account. Not tied to an
// organization, so it is reachable with none.
import { z } from "zod";
import { api, Ok } from "../api.ts";
import { A, useSession } from "../app.tsx";
import { Action } from "../ui/action.tsx";
import { LaneDivider } from "../ui/marks.tsx";
import { TypedConfirm } from "../ui/typed-confirm.tsx";

/** Saves the account export (GET /v1/me/export) as a JSON file. */
async function downloadExport() {
  const data = await api(z.unknown(), "/me/export");
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "lanekeeper-account.json";
  a.click();
  URL.revokeObjectURL(url);
}

export function AccountPage() {
  const { me } = useSession();
  const home = me.orgs[0] ? `/${me.orgs[0].slug}` : "/new";
  return (
    <main className="solo" id="main">
      <h1>Your account</h1>
      <p className="muted">
        Signed in with GitHub as <strong>{me.user.login}</strong>. <A to={home}>Back</A>
      </p>
      <LaneDivider />
      <section aria-labelledby="export-h" style={{ display: "grid", gap: 12 }}>
        <h2 id="export-h">Download your data</h2>
        <p>
          A JSON file with your profile, your memberships, your tokens' names and dates (never the tokens
          themselves), your sign-in sessions and your single sign-on identities.
        </p>
        <div className="form-row">
          <Action label="Download my data" className="btn" run={downloadExport} />
        </div>
      </section>
      <section aria-labelledby="delete-h" style={{ display: "grid", gap: 12 }}>
        <h2 id="delete-h">Delete your account</h2>
        <p>
          Removes your profile, sessions and tokens, and the organizations where you're the only member. If
          you're the only owner of an organization that has other members, make someone else an owner first.
          This can't be undone.
        </p>
        <TypedConfirm
          expected={me.user.login}
          prompt="To confirm, type your GitHub username"
          label="Delete my account"
          run={async () => {
            await api(Ok, "/me", {
              method: "DELETE",
              body: { confirm: me.user.login },
            });
            window.location.assign("/signin");
          }}
        />
      </section>
    </main>
  );
}
