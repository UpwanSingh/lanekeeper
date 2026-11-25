// Device confirm (`lk login`): the CLI shows a code; the signed-in user confirms it here.
import { useState } from "react";
import { api, errorText, Ok } from "../api.ts";
import { A, useSession } from "../app.tsx";
import { useLocation } from "../router.ts";
import { LaneDivider } from "../ui/marks.tsx";

export function DevicePage() {
  const { me } = useSession();
  const initial = useLocation().searchParams.get("code") ?? "";
  const [code, setCode] = useState(initial.toUpperCase());
  const [result, setResult] = useState<"approved" | "denied" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const answer = async (approve: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await api(Ok, "/auth/device/approve", { method: "POST", body: { userCode: code.trim(), approve } });
      setResult(approve ? "approved" : "denied");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="solo" id="main">
      <h1>Confirm a device</h1>
      <LaneDivider />
      {result === "approved" ? (
        <div role="status" className="plan-box">
          <h2>Device signed in</h2>
          <p>
            Go back to your terminal; <code>lk login</code> finishes by itself. You can close this tab.
          </p>
        </div>
      ) : result === "denied" ? (
        <div role="status" className="plan-box">
          <h2>Request denied</h2>
          <p>
            That device wasn't signed in. If you didn't start <code>lk login</code>, nothing else is needed.
          </p>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void answer(true);
          }}
          style={{ display: "grid", gap: 16 }}
        >
          <p>
            Only confirm a code shown by <code>lk login</code> in your own terminal. The device gets access as{" "}
            <strong>{me.user.login}</strong>.
          </p>
          <label>
            Code from your terminal
            <input
              className="code-input"
              name="code"
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder="ABCD-EFGH"
              required
              minLength={8}
              maxLength={9}
              autoComplete="one-time-code"
            />
          </label>
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="form-row">
            <button className="btn btn-primary" type="submit" disabled={busy}>
              Confirm device
            </button>
            <button className="btn" type="button" disabled={busy} onClick={() => void answer(false)}>
              Deny
            </button>
          </div>
        </form>
      )}
      <p className="small">
        <A to="/">Back to the dashboard</A>
      </p>
    </main>
  );
}
