// The RepoRoom Durable Object: one per repository, hosting the shared room core (room-core.ts) behind hibernatable
// WebSockets, the object's SQLite storage and its alarm. Clash history and billing seats go to D1.
import { DurableObject } from "cloudflare:workers";
import type { AppEnv } from "./auth.ts";
import { type Attachment, RoomCore, type RoomSocket, type RoomSummary } from "./room-core.ts";

/** A hibernatable WebSocket as the core sees it; the attachment survives hibernation. */
function roomSocket(ws: WebSocket): RoomSocket {
  return {
    send: (text) => ws.send(text),
    close: (code, reason) => ws.close(code, reason),
    isOpen: () => ws.readyState === WebSocket.OPEN,
    attachment: () => ws.deserializeAttachment() as Attachment,
    attach: (att) => ws.serializeAttachment(att),
  };
}

export class RepoRoom extends DurableObject<AppEnv> {
  private core!: RoomCore;

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const sql = ctx.storage.sql;
      this.core = new RoomCore({
        env,
        sql: {
          exec: (q, ...params) => sql.exec(q, ...params).toArray() as Record<string, unknown>[],
          transaction: (fn) => ctx.storage.transactionSync(fn),
        },
        sockets: () => ctx.getWebSockets().map(roomSocket),
        setAlarm: (at) => (at === null ? ctx.storage.deleteAlarm() : ctx.storage.setAlarm(at)),
      });
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const attachment = this.core.accept(request.headers);
    if (!attachment) return new Response("expected an authenticated WebSocket upgrade", { status: 400 });
    const refusal = this.core.refusal(attachment);
    if (refusal) return Response.json({ error: { code: "rate_limited", message: refusal } }, { status: 429 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [attachment.userId]);
    server.serializeAttachment(attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.core.message(roomSocket(ws), message);
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    ws.close(code, reason);
  }

  override async alarm(): Promise<void> {
    await this.core.alarm();
  }

  /** Live counts for the dashboard's org overview (RPC from the Worker). */
  async summary(): Promise<RoomSummary> {
    return this.core.summary();
  }

  /** Other repositories' surfaces changed: drop the cached consumers (RPC from the Worker). */
  async surfaceChanged(): Promise<void> {
    await this.core.surfaceChanged();
  }

  /** The repository was deleted: close its sockets and delete the object's storage and alarm (RPC). */
  async purge(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) ws.close(4404, "repository deleted");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
