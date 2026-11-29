// Every view's loading, empty and error states (PLAN.md §20): skeletons shaped like the page, an empty state that
// says what to run, and errors that say what failed with a way to retry.
import { useState } from "react";
import { ApiError, SSO_START_URL } from "../api.ts";
import type { Resource } from "../data.ts";

export function Skeleton({ width = "100%", height = 16 }: { width?: number | string; height?: number }) {
  return <span className="skeleton" style={{ width, height }} aria-hidden="true" />;
}

/** Table-shaped placeholder. */
export function SkeletonRows({ rows = 4, cols = 4 }: { rows?: number; cols?: number }) {
  return (
    <div className="table-wrap" role="status" aria-label="Loading">
      <table>
        <tbody>
          {Array.from({ length: rows }, (_, r) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows.
            <tr key={r}>
              {Array.from({ length: cols }, (_, c) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder cells.
                <td key={c}>
                  <Skeleton width={c === 0 ? "60%" : "40%"} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Command({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="cmd">
      <code>{command}</code>
      <button
        type="button"
        onClick={() => {
          navigator.clipboard.writeText(command).then(
            () => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            },
            (err: unknown) => console.error("copy failed", err),
          );
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

export function Empty({ children, command }: { children: React.ReactNode; command?: string }) {
  return (
    <div className="empty">
      <p>{children}</p>
      {command ? <Command command={command} /> : null}
    </div>
  );
}

export function ErrorState({ error, retry }: { error: Error; retry?: () => void }) {
  const what =
    error instanceof ApiError && error.code === "offline"
      ? "Lanekeeper's API isn't reachable. Check your connection; the page retries when you ask."
      : error.message;
  // An org that enforces SSO: offer its sign-in instead of a retry that would fail the same way.
  const ssoOrg =
    error instanceof ApiError && error.code === "sso_required" ? window.location.pathname.split("/")[1] : "";
  if (ssoOrg)
    return (
      <div className="error" role="alert">
        <p>{what}</p>
        <form method="post" action={SSO_START_URL}>
          <input type="hidden" name="org" value={ssoOrg} />
          <button type="submit" className="btn btn-primary">
            Sign in with SSO
          </button>
        </form>
      </div>
    );
  return (
    <div className="error" role="alert">
      <p>{what}</p>
      {retry ? (
        <button type="button" className="btn btn-small" onClick={retry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}

/** Renders a resource: skeleton while loading, the error with retry, or the page. */
export function Load<T>({
  resource,
  skeleton,
  children,
}: {
  resource: Resource<T>;
  skeleton?: React.ReactNode;
  children: (data: T) => React.ReactNode;
}) {
  if (resource.state === "loading") return <>{skeleton ?? <SkeletonRows />}</>;
  if (resource.state === "error") return <ErrorState error={resource.error} retry={resource.reload} />;
  return <>{children(resource.data)}</>;
}
