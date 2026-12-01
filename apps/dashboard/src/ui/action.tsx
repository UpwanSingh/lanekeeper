// A button that runs one API call and reports its failure next to itself (settings, landing queue).
import { useState } from "react";
import { errorText } from "../api.ts";

/** A button that runs an API action, then reports failure inline. */
export function Action({
  label,
  run,
  className = "btn btn-small",
  confirm,
}: {
  label: string;
  run: () => Promise<unknown>;
  className?: string;
  confirm?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        className={className}
        disabled={busy}
        onClick={async () => {
          if (confirm && !window.confirm(confirm)) return;
          setBusy(true);
          setError(null);
          try {
            await run();
          } catch (err) {
            setError(errorText(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        {label}
      </button>
      {error ? (
        <span className="form-error" role="alert">
          {" "}
          {error}
        </span>
      ) : null}
    </>
  );
}
