// A destructive action that asks for a name to be typed first (deleting an organization or an account): the
// button stays disabled until the text matches, and the API's refusal is shown next to it.
import { useId, useState } from "react";
import { errorText } from "../api.ts";

export function TypedConfirm({
  expected,
  prompt,
  label,
  run,
}: {
  expected: string;
  prompt: string;
  label: string;
  run: () => Promise<unknown>;
}) {
  const id = useId();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      style={{ display: "grid", gap: 12 }}
      onSubmit={async (e) => {
        e.preventDefault();
        if (typed !== expected) return;
        setBusy(true);
        setError(null);
        try {
          await run();
        } catch (err) {
          setError(errorText(err));
          setBusy(false);
        }
      }}
    >
      <label htmlFor={id}>
        <span>
          {prompt} <code>{expected}</code>
        </span>
        <input
          id={id}
          name="confirm"
          autoComplete="off"
          spellCheck={false}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
      </label>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="form-row">
        <button className="btn btn-danger" type="submit" disabled={busy || typed !== expected}>
          {label}
        </button>
      </div>
    </form>
  );
}
