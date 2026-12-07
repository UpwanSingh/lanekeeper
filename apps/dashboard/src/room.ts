// The live view's connection: a read-only watcher on the repository's room (PLAN.md §20). The room sends its
// state, then deltas; we keep a copy with the same applyDelta the daemon uses. Reconnects with backoff.
import { applyDelta, type RoomState, ServerMessageSchema } from "@lanekeeper/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { API_URL, ApiError } from "./api.ts";

export type RoomStatus = "connecting" | "live" | "reconnecting" | "denied";

export interface LiveRoom {
  status: RoomStatus;
  state: RoomState | null;
  /** Why the room refused us (plan, membership), when status is "denied": the API's error, plan included. */
  problem: ApiError | null;
  /** Acknowledges a clash; resolves with an error message or null. */
  ack(clashId: string): Promise<string | null>;
}

const BACKOFF_MS = [500, 1000, 2000, 5000, 10_000];

export function useRoom(repoId: string): LiveRoom {
  const [status, setStatus] = useState<RoomStatus>("connecting");
  const [state, setState] = useState<RoomState | null>(null);
  const [problem, setProblem] = useState<ApiError | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const pending = useRef(new Map<string, (error: string | null) => void>());

  useEffect(() => {
    let closed = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const connect = async () => {
      // A refused upgrade gives the browser no status, so ask the API first when it might be a plan or access issue.
      if (attempt > 0) {
        const res = await fetch(`${API_URL}/v1/repos/${encodeURIComponent(repoId)}/room`, {
          credentials: "include",
        }).catch((err: unknown) => {
          console.error("room: could not ask why the connection was refused", err);
          return null;
        });
        const body = res
          ? await res.json().catch((err: unknown) => {
              console.error("room: the refusal wasn't JSON", err);
              return null;
            })
          : null;
        const error = (body as { error?: { code?: string; message?: string; plan?: string } } | null)?.error;
        if (res && [401, 403, 404].includes(res.status) && error?.message) {
          const plan = error.plan === "team" || error.plan === "enterprise" ? error.plan : undefined;
          setProblem(new ApiError(res.status, error.code ?? "http", error.message, plan));
          setStatus("denied");
          return;
        }
      }
      if (closed) return;
      const ws = new WebSocket(
        `${API_URL.replace(/^http/, "ws")}/v1/repos/${encodeURIComponent(repoId)}/room`,
      );
      socket.current = ws;
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ id: `watch-${Date.now()}`, type: "watch" }));
      });
      ws.addEventListener("message", (e) => {
        let raw: unknown;
        try {
          raw = JSON.parse(String(e.data));
        } catch (err) {
          console.error("room: a message that isn't JSON", err);
          return;
        }
        const parsed = ServerMessageSchema.safeParse(raw);
        if (!parsed.success) {
          console.error("room: unexpected message", parsed.error.issues);
          return;
        }
        const m = parsed.data;
        if (m.type === "room_state") {
          attempt = 0;
          setState(m.state);
          setStatus("live");
        } else if (m.type === "delta") setState((s) => (s ? applyDelta(s, m.delta) : s));
        else if (m.type === "ack" || m.type === "error") {
          const id = m.id;
          const done = id ? pending.current.get(id) : undefined;
          if (done && id) {
            pending.current.delete(id);
            done(m.type === "error" ? m.message : null);
          } else if (m.type === "error") console.error(`room: ${m.code}: ${m.message}`);
        }
      });
      ws.addEventListener("close", () => {
        if (closed) return;
        socket.current = null;
        for (const done of pending.current.values()) done("The connection dropped before the room answered.");
        pending.current.clear();
        setStatus("reconnecting");
        timer = setTimeout(connect, BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)]);
      });
    };
    setStatus("connecting");
    setState(null);
    setProblem(null);
    void connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      socket.current?.close();
    };
  }, [repoId]);

  const ack = useCallback(
    (clashId: string) =>
      new Promise<string | null>((resolve) => {
        const ws = socket.current;
        if (!ws || ws.readyState !== WebSocket.OPEN) return resolve("Not connected to the room.");
        const id = `ack-${clashId}-${Date.now()}`;
        pending.current.set(id, resolve);
        ws.send(JSON.stringify({ id, type: "clash_ack", clashId }));
      }),
    [],
  );

  return { status, state, problem, ack };
}
