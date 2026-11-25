// Loading state for REST data: every page renders loading, error (with retry) and ready from this.
import { useCallback, useEffect, useState } from "react";

export type Resource<T> =
  | { state: "loading"; reload: () => void }
  | { state: "error"; error: Error; reload: () => void }
  | { state: "ready"; data: T; reload: () => void };

export function useResource<T>(load: () => Promise<T>, deps: readonly unknown[]): Resource<T> {
  const [n, setN] = useState(0);
  const [r, setR] = useState<
    { state: "loading" } | { state: "error"; error: Error } | { state: "ready"; data: T }
  >({
    state: "loading",
  });
  const reload = useCallback(() => setN((x) => x + 1), []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: callers pass the inputs `load` closes over as deps.
  useEffect(() => {
    let live = true;
    setR((prev) => (prev.state === "ready" && n > 0 ? prev : { state: "loading" }));
    load().then(
      (data) => live && setR({ state: "ready", data }),
      (err: unknown) =>
        live && setR({ state: "error", error: err instanceof Error ? err : new Error(String(err)) }),
    );
    return () => {
      live = false;
    };
  }, [...deps, n]);
  return { ...r, reload } as Resource<T>;
}
