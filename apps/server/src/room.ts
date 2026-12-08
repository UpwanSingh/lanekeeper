// Team sync on the self-hosted server: the cloud's room core (apps/cloud/src/room-core.ts) on Node. Each
// repository's room keeps its own SQLite file, as each Durable Object keeps its own storage; sockets are `ws`
// WebSockets, and the alarm is a timer. The API route authenticates a room upgrade exactly as on Cloudflare
// (requireAuth, membership, plan, Origin), then this host completes it.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { STATUS_CODES } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { AppEnv, RoomNamespace } from "@lanekeeper/cloud/auth";
import { type Attachment, RoomCore, type RoomSocket, type RoomSummary } from "@lanekeeper/cloud/room-core";
import { MAX_SYNC_MESSAGE_BYTES } from "@lanekeeper/protocol";
import { type Db, openDb } from "@lanekeeper/store/sqlite";
import { WebSocket, WebSocketServer } from "ws";

/** Repository ids are base62 (newId); anything else never names a file. */
const REPO_ID = /^[A-Za-z0-9]{1,64}$/;
/** setTimeout's longest delay; a later alarm re-arms when this fires. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const EMPTY: RoomSummary = { lanes: 0, agents: 0, openHigh: 0, openWarn: 0 };
/**
 * What one socket may have waiting for its room. While any message waits the socket is paused, which stops `ws`
 * reading from TCP but not the frames it has already read, so pausing alone bounds nothing. Past
 * MAX_QUEUED_BYTES the socket is closed with 1008, so one client can't fill the server's memory while the room
 * works through a slow message; past MAX_QUEUED_MESSAGES (above the room's burst of 200) a message is answered
 * with `rate_limited` and its id, unapplied, as the Workers room answers a client past its rate limit.
 */
export const MAX_QUEUED_MESSAGES = 256;
export const MAX_QUEUED_BYTES = 8 * MAX_SYNC_MESSAGE_BYTES;
/** A room with no sockets and nothing to do for this long is closed (its state stays in its SQLite file). */
export const ROOM_IDLE_MS = 10 * 60_000;

export class NodeRoom {
  readonly core: RoomCore;
  readonly sockets = new Map<WebSocket, Attachment>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Messages are handled one at a time per room, as a Durable Object's input gate does. */
  private queue: Promise<void> = Promise.resolve();
  /** Tasks queued and not yet finished. */
  private pending = 0;
  /** Messages and bytes each socket has queued. */
  private readonly queued = new Map<WebSocket, { count: number; bytes: number }>();
  /** When the room last had a socket or a task. */
  lastActive = Date.now();
  private readonly db: Db;

  constructor(db: Db, env: AppEnv) {
    this.db = db;
    this.core = new RoomCore({
      env,
      sql: {
        exec: (q, ...params) => db.all(q, params),
        transaction: (fn) => db.transaction(fn),
      },
      sockets: () => [...this.sockets.keys()].map((ws) => this.socket(ws)),
      setAlarm: (at) => this.arm(at),
    });
  }

  socket(ws: WebSocket): RoomSocket {
    return {
      send: (text) => ws.send(text),
      close: (code, reason) => ws.close(code, reason),
      isOpen: () => ws.readyState === WebSocket.OPEN,
      attachment: () => this.sockets.get(ws) as Attachment,
      attach: (att) => void this.sockets.set(ws, att),
    };
  }

  join(ws: WebSocket, att: Attachment): void {
    this.sockets.set(ws, att);
    this.lastActive = Date.now();
    ws.on("message", (data: Buffer, isBinary: boolean) => {
      const q = this.queued.get(ws) ?? { count: 0, bytes: 0 };
      if (q.bytes + data.byteLength > MAX_QUEUED_BYTES) {
        console.warn("room: closing a socket that sent more bytes than the room could take");
        ws.close(1008, "too many bytes waiting; slow down");
        return;
      }
      const message = isBinary
        ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
        : data.toString("utf8");
      if (q.count + 1 > MAX_QUEUED_MESSAGES) {
        this.core.busy(this.socket(ws), message as string | ArrayBuffer);
        return;
      }
      this.queued.set(ws, { count: q.count + 1, bytes: q.bytes + data.byteLength });
      ws.pause();
      this.run(async () => {
        try {
          // A socket closed while its messages waited has nobody left to answer, and what it sent must not undo
          // what the room did when it closed it (a removed member's lanes). `ws` emits "close" only once the
          // closing handshake ends, so the socket's own state says, not whether it is still listed.
          if (ws.readyState === WebSocket.OPEN)
            await this.core.message(this.socket(ws), message as string | ArrayBuffer);
        } finally {
          const left = this.queued.get(ws);
          if (left) {
            left.count--;
            left.bytes -= data.byteLength;
            if (left.count === 0) {
              this.queued.delete(ws);
              ws.resume();
            }
          }
        }
      });
    });
    ws.on("close", () => {
      this.sockets.delete(ws);
      this.queued.delete(ws);
      this.lastActive = Date.now();
    });
    ws.on("error", (err) => console.warn(`room: socket error: ${err.message}`));
  }

  private run(task: () => Promise<void>): void {
    this.pending++;
    this.lastActive = Date.now();
    this.queue = this.queue
      .then(task)
      .catch((err) => console.error(`room: ${String(err)}`))
      .finally(() => {
        this.pending--;
        this.lastActive = Date.now();
      });
  }

  /** Catches up on what came due while the room was closed (claims expired, clash records to write). */
  wake(): void {
    this.run(() => this.core.alarm());
  }

  /** Whether the room has had no socket and no work for `idleMs`. */
  idle(now: number, idleMs: number): boolean {
    return this.sockets.size === 0 && this.pending === 0 && now - this.lastActive >= idleMs;
  }

  private arm(at: number | null): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (at === null) return;
    const delay = Math.min(Math.max(0, at - Date.now()), MAX_TIMER_MS);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.run(() => this.core.alarm());
    }, delay);
    this.timer.unref();
  }

  close(code = 1001, reason = "server shutting down"): void {
    if (this.timer) clearTimeout(this.timer);
    for (const ws of this.sockets.keys()) ws.close(code, reason);
    this.db.close();
  }
}

/** The rooms of one server: opened on first use, stored under `dir` (or in memory when `dir` is null). */
export class NodeRooms {
  private readonly rooms = new Map<string, NodeRoom>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 2 * MAX_SYNC_MESSAGE_BYTES });
  private readonly dir: string | null;
  private env: AppEnv | null = null;
  private readonly sweeper: ReturnType<typeof setInterval>;

  constructor(dir: string | null) {
    this.dir = dir;
    if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  /** Rooms open in memory (for tests and memory checks). */
  open(): number {
    return this.rooms.size;
  }

  /**
   * Closes rooms idle for `idleMs`, with their SQLite handles; a later request opens them again from their files.
   * In-memory rooms (no `dir`) stay, since closing would lose them. Returns how many closed.
   */
  sweep(now = Date.now(), idleMs = ROOM_IDLE_MS): number {
    if (!this.dir) return 0;
    let closed = 0;
    for (const [repoId, room] of this.rooms)
      if (room.idle(now, idleMs)) {
        room.close();
        this.rooms.delete(repoId);
        closed++;
      }
    return closed;
  }

  /** The API environment rooms use for D1 re-checks, clash history and Slack (set once the server has it). */
  bind(env: AppEnv): void {
    this.env = env;
  }

  private file(repoId: string): string | null {
    return this.dir ? join(this.dir, `${repoId}.sqlite`) : null;
  }

  private room(repoId: string): NodeRoom {
    if (!REPO_ID.test(repoId)) throw new Error(`not a repository id: ${repoId}`);
    if (!this.env) throw new Error("rooms used before the server bound its environment");
    let room = this.rooms.get(repoId);
    if (!room) {
      room = new NodeRoom(openDb(this.file(repoId) ?? ":memory:"), this.env);
      this.rooms.set(repoId, room);
      room.wake();
    }
    return room;
  }

  /**
   * `c.env.ROOM` for one request. On a WebSocket upgrade, the route's `fetch` hands over the authenticated socket
   * identity through `onAccept`; plain requests only read summaries.
   */
  namespace(onAccept?: (repoId: string, att: Attachment) => void): RoomNamespace {
    return {
      getByName: (repoId) => ({
        fetch: async (req) => {
          const core = onAccept ? this.room(repoId).core : null;
          const att = core?.accept(req.headers) ?? null;
          if (!core || !att)
            return new Response("expected an authenticated WebSocket upgrade", { status: 400 });
          const refusal = core.refusal(att);
          if (refusal)
            return Response.json({ error: { code: "rate_limited", message: refusal } }, { status: 429 });
          onAccept?.(repoId, att);
          return new Response(null, { status: 200 });
        },
        summary: async () => {
          // Don't create a room (and its file) just to say it is empty.
          const file = this.file(repoId);
          if (!this.rooms.has(repoId) && (!file || !existsSync(file))) return EMPTY;
          return this.room(repoId).core.summary();
        },
        surfaceChanged: async () => {
          // An idle room (not open) loads fresh consumers when it opens.
          await this.rooms.get(repoId)?.core.surfaceChanged();
        },
        purge: async () => {
          if (!REPO_ID.test(repoId)) throw new Error(`not a repository id: ${repoId}`);
          this.rooms.get(repoId)?.close(4404, "repository deleted");
          this.rooms.delete(repoId);
          const file = this.file(repoId);
          if (file) for (const f of [file, `${file}-wal`, `${file}-shm`]) rmSync(f, { force: true });
        },
      }),
    };
  }

  /**
   * Handles an HTTP upgrade: `authorize` runs the API route with a namespace that captures the accepted identity;
   * then the socket joins the room, or the route's refusal (401, 403, 404, …) goes back as a plain HTTP response.
   */
  async upgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    authorize: (rooms: RoomNamespace) => Promise<Response>,
  ): Promise<void> {
    let accepted: { repoId: string; att: Attachment } | null = null;
    let res: Response;
    try {
      res = await authorize(this.namespace((repoId, att) => (accepted = { repoId, att })));
    } catch (err) {
      console.error(`room upgrade: ${String(err)}`);
      res = new Response('{"error":{"code":"internal","message":"internal error"}}', { status: 500 });
    }
    const ok = accepted as { repoId: string; att: Attachment } | null;
    if (!ok || !res.ok) {
      const body = await res.text();
      socket.end(
        `HTTP/1.1 ${res.status} ${STATUS_CODES[res.status] ?? ""}\r\n` +
          `Content-Type: ${res.headers.get("Content-Type") ?? "text/plain"}\r\n` +
          `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.room(ok.repoId).join(ws, ok.att));
  }

  close(): void {
    clearInterval(this.sweeper);
    for (const room of this.rooms.values()) room.close();
    this.rooms.clear();
    this.wss.close();
  }
}
