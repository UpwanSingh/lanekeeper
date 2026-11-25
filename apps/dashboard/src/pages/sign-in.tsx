// Sign in: GitHub, or (local development and tests only) a made-up GitHub user.
import { useState } from "react";
import { z } from "zod";
import { API_URL, AuthConfig, api, errorText } from "../api.ts";
import { rememberReturn } from "../app.tsx";
import { useResource } from "../data.ts";
import { navigate } from "../router.ts";
import { LaneDivider } from "../ui/marks.tsx";
import { ErrorState, Skeleton } from "../ui/states.tsx";

export function SignInPage({ returnTo, onSignedIn }: { returnTo: string; onSignedIn: () => void }) {
  const config = useResource(() => api(AuthConfig, "/auth/config"), []);
  return (
    <main className="solo" id="main">
      <h1>Sign in to Lanekeeper</h1>
      <p className="muted">
        See every agent's lane, claim and clash across your team. Your code stays on your machines; the
        dashboard shows names, paths and hashes.
      </p>
      <LaneDivider />
      {config.state === "loading" ? <Skeleton height={44} width={240} /> : null}
      {config.state === "error" ? <ErrorState error={config.error} retry={config.reload} /> : null}
      {config.state === "ready" ? (
        <>
          {config.data.github ? (
            <p>
              <a
                className="btn btn-primary"
                href={`${API_URL}/v1/auth/github/start`}
                onClick={() => rememberReturn(returnTo)}
              >
                Sign in with GitHub
              </a>
            </p>
          ) : null}
          {config.data.devLogin ? <DevLogin returnTo={returnTo} onSignedIn={onSignedIn} /> : null}
          {!config.data.github && !config.data.devLogin ? (
            <p>
              This server has no sign-in method configured. Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET.
            </p>
          ) : null}
        </>
      ) : null}
    </main>
  );
}

function DevLogin({ returnTo, onSignedIn }: { returnTo: string; onSignedIn: () => void }) {
  const [login, setLogin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="plan-box"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          // A stable fake GitHub id per login, so signing in again finds the same user.
          let id = 0;
          for (const ch of login.toLowerCase()) id = (id * 31 + ch.charCodeAt(0)) % 1_000_000_007;
          await api(z.looseObject({ csrf: z.string() }), "/auth/dev-login", {
            method: "POST",
            body: { githubId: id + 1, login },
          });
          navigate(returnTo === "/signin" ? "/" : returnTo, { replace: true });
          onSignedIn();
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2>Local sign-in</h2>
      <p className="muted small">This server runs with DEV_LOGIN=1, for local development only.</p>
      <div className="form-row">
        <label>
          GitHub login
          <input
            name="login"
            required
            pattern="[A-Za-z0-9-]{1,39}"
            value={login}
            onChange={(e) => setLogin(e.target.value)}
            autoComplete="username"
          />
        </label>
        <button className="btn btn-primary" type="submit" disabled={busy}>
          Sign in
        </button>
      </div>
      {error ? <p className="form-error">{error}</p> : null}
    </form>
  );
}
