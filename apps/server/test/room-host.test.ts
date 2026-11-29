// The self-hosted room host's own bounds (AV-6): a socket can't queue messages without limit while the room is
// busy, and idle rooms are closed with their SQLite handles, then reopened from their files.
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppEnv } from "@lanekeeper/cloud/auth";
import type { Attachment } from "@lanekeeper/cloud/room-core";
import { MAX_SYNC_MESSAGE_BYTES } from "@lanekeeper/protocol";
import { openDb } from "@lanekeeper/store/sqlite";
import { afterAll, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { openServerDb } from "../src/db.ts";
import { MAX_QUEUED_BYTES, MAX_QUEUED_MESSAGES, NodeRoom, NodeRooms } from "../src/room.ts";

const dir = mkdtempSync(join(tmpdir(), "lk-rooms-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function env(): Promise<AppEnv> {
  const { db } = await openServerDb(":memory:");
  return {
    DB: db,
    ROOM_RECHECK_MS: "600000",
    APP_URL: "http://app",
    API_URL: "http://api",
  } as unknown as AppEnv;
}

const att = (): Attachment => ({
  userId: "ana",
  login: "ana",
  repoId: "repo1",
  orgId: "org1",
  tokenId: "t1",
  checkedAt: Date.now(),
  machineId: null,
});

/** Just enough of a `ws` socket for the room host: events in, sends and closes recorded. */
class FakeWs extends EventEmitter {
  sent: string[] = [];
  closed: number | null = null;
  paused = 0;
  /** `ws`'s ready states: OPEN, then CLOSED once closed. */
  readyState = 1;
  send(text: string) {
    this.sent.push(text);
  }
  /** Like `ws` itself: closing, and "close" only once the closing handshake ends (here: never). */
  lingers = false;
  close(code: number) {
    this.closed = code;
    this.readyState = this.lingers ? 2 : 3;
    if (!this.lingers) this.emit("close");
  }
  pause() {
    this.paused++;
  }
  resume() {}
}

describe("self-hosted room host", () => {
  it("answers a reconnect burst of small messages without closing the socket", async () => {
    const room = new NodeRoom(openDb(":memory:"), await env());
    const ws = new FakeWs();
    room.join(ws as unknown as WebSocket, att());
    // Frames arriving faster than the room handles them (all before the first one runs): pausing the socket
    // doesn't stop frames `ws` has already read.
    for (let i = 0; i < 40; i++)
      ws.emit("message", Buffer.from(JSON.stringify({ id: `p${i}`, type: "ping" })), false);
    expect(ws.paused).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 50));
    expect(ws.closed).toBeNull();
    expect(ws.sent.filter((t) => t.includes('"pong"'))).toHaveLength(40);
    room.close();
  });

  it("answers rate_limited past the message bound and closes only past the byte bound", async () => {
    const room = new NodeRoom(openDb(":memory:"), await env());
    const ws = new FakeWs();
    room.join(ws as unknown as WebSocket, att());
    const n = MAX_QUEUED_MESSAGES + 10;
    for (let i = 0; i < n; i++)
      ws.emit("message", Buffer.from(JSON.stringify({ id: `p${i}`, type: "ping" })), false);
    // The ones past the bound are answered at once, by id, and the socket stays open.
    const refused = ws.sent.map((t) => JSON.parse(t) as { type: string; code?: string; id?: string });
    expect(refused).toHaveLength(10);
    expect(refused.every((m) => m.type === "error" && m.code === "rate_limited")).toBe(true);
    expect(refused.map((m) => m.id)).toEqual(
      Array.from({ length: 10 }, (_, i) => `p${MAX_QUEUED_MESSAGES + i}`),
    );
    await new Promise((r) => setTimeout(r, 100));
    expect(ws.closed).toBeNull();
    // Every message got exactly one answer (the room's own rate limit answers some of the queued ones).
    expect(ws.sent).toHaveLength(n);
    expect(new Set(ws.sent.map((t) => (JSON.parse(t) as { id: string }).id)).size).toBe(n);
    room.close();

    const flooded = new NodeRoom(openDb(":memory:"), await env());
    const big = new FakeWs();
    flooded.join(big as unknown as WebSocket, att());
    const frame = Buffer.alloc(MAX_SYNC_MESSAGE_BYTES, 0x20);
    for (let i = 0; i * frame.byteLength <= MAX_QUEUED_BYTES; i++) big.emit("message", frame, false);
    expect(big.closed).toBe(1008);
    flooded.close();
  });

  it("answers a paced socket normally", async () => {
    const room = new NodeRoom(openDb(":memory:"), await env());
    const ws = new FakeWs();
    room.join(ws as unknown as WebSocket, att());
    for (let i = 0; i < 5; i++)
      ws.emit("message", Buffer.from(JSON.stringify({ id: `p${i}`, type: "ping" })), false);
    await new Promise((r) => setTimeout(r, 50));
    expect(ws.closed).toBeNull();
    expect(ws.sent.filter((t) => t.includes('"pong"'))).toHaveLength(5);
    room.close();
  });

  it("skips what a socket queued once the room closed it, though it is still listed until the handshake ends", async () => {
    const room = new NodeRoom(openDb(":memory:"), await env());
    const ws = new FakeWs();
    ws.lingers = true;
    room.join(ws as unknown as WebSocket, att());
    for (let i = 0; i < 5; i++)
      ws.emit("message", Buffer.from(JSON.stringify({ id: `p${i}`, type: "ping" })), false);
    // The room closes the socket (its member removed, say) before it gets to the queued messages.
    ws.close(4001);
    await new Promise((r) => setTimeout(r, 50));
    expect(room.sockets.has(ws as unknown as WebSocket)).toBe(true);
    expect(ws.sent).toEqual([]);
    room.close();
  });

  it("closes idle file-backed rooms and keeps busy or in-memory ones", async () => {
    const rooms = new NodeRooms(dir);
    rooms.bind(await env());
    const headers = new Headers({
      Upgrade: "websocket",
      "X-LK-User": "ana",
      "X-LK-Repo": "repo1",
      "X-LK-Org": "org1",
    });
    const accepted: string[] = [];
    const res = await rooms
      .namespace((repoId) => accepted.push(repoId))
      .getByName("repo1")
      .fetch(new Request("http://x", { headers }));
    expect(res.status).toBe(200);
    expect(rooms.open()).toBe(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(rooms.sweep(Date.now(), 60_000)).toBe(0);
    expect(rooms.sweep(Date.now() + 11 * 60_000)).toBe(1);
    expect(rooms.open()).toBe(0);
    // Reopened from its file on the next request.
    expect((await rooms.namespace().getByName("repo1").summary()).lanes).toBe(0);
    expect(rooms.open()).toBe(1);
    rooms.close();
    const memory = new NodeRooms(null);
    memory.bind(await env());
    await memory
      .namespace(() => undefined)
      .getByName("repo2")
      .fetch(new Request("http://x", { headers }));
    expect(memory.sweep(Date.now() + 11 * 60_000)).toBe(0);
    memory.close();
  });
});
