// Loading state for REST data: every page renders loading, error (with retry) and ready from this.
import { useCallback, useEffect, useRef, useState } from "react";

export type Resource<T> =
  | { state: "loading"; reload: () => void }
  | { state: "error"; error: Error; reload: () => void }
  | { state: "ready"; data: T; reload: () => void };

/** Whether two dependency lists are the same inputs (element-wise, as React compares them). */
export function sameDeps(a: readonly unknown[] | null, b: readonly unknown[]): boolean {
  return a !== null && a.length === b.length && a.every((d, i) => Object.is(d, b[i]));
}

export function useResource<T>(load: () => Promise<T>, deps: readonly unknown[]): Resource<T> {
  const [n, setN] = useState(0);
  const [r, setR] = useState<
    { state: "loading" } | { state: "error"; error: Error } | { state: "ready"; data: T }
  >({
    state: "loading",
  });
  // The inputs the data on screen was loaded for. A reload of the same inputs keeps it on screen while it runs;
  // new inputs (another org or repository on a reused page) show loading, never the previous one's data.
  const shown = useRef<readonly unknown[] | null>(null);
  const reload = useCallback(() => setN((x) => x + 1), []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: callers pass the inputs `load` closes over as deps.
  useEffect(() => {
    let live = true;
    const keep = sameDeps(shown.current, deps);
    setR((prev) => (prev.state === "ready" && keep ? prev : { state: "loading" }));
    load().then(
      (data) => {
        if (!live) return;
        shown.current = deps;
        setR({ state: "ready", data });
      },
      (err: unknown) =>
        live && setR({ state: "error", error: err instanceof Error ? err : new Error(String(err)) }),
    );
    return () => {
      live = false;
    };
  }, [...deps, n]);
  return { ...r, reload } as Resource<T>;
}
