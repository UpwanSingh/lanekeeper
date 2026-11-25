// Accept an invite link (`/invite/:token`); invites name a GitHub login, so the right account must be signed in.
import { useState } from "react";
import { api, errorText, Ok } from "../api.ts";
import { useSession } from "../app.tsx";
import { navigate } from "../router.ts";
import { LaneDivider } from "../ui/marks.tsx";

export function InvitePage({ token }: { token: string }) {
  const { me, reload } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <main className="solo" id="main">
      <h1>Join an organization</h1>
      <LaneDivider />
      <p>
        You're signed in as <strong>{me.user.login}</strong>. The invite only works for the GitHub account it
        was sent to.
      </p>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="form-row">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await api(Ok, "/invites/accept", { method: "POST", body: { token } });
              reload();
              navigate("/", { replace: true });
            } catch (err) {
              setError(errorText(err));
              setBusy(false);
            }
          }}
        >
          Accept invite
        </button>
      </div>
    </main>
  );
}
