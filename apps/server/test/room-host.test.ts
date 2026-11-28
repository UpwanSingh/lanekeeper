// The self-hosted room host's own bounds (AV-6): a socket can't queue messages without limit while the room is
// busy, and idle rooms are closed with their SQLite handles, then reopened from their files.
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppEnv } from "@lanekeeper/cloud/auth";
import type { Attachment } from "@lanekeeper/cloud/room-core";
import { openDb } from "@lanekeeper/store/sqlite";
import { afterAll, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { openServerDb } from "../src/db.ts";
import { MAX_QUEUED_MESSAGES, NodeRoom, NodeRooms } from "../src/room.ts";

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
  send(text: string) {
    this.sent.push(text);
  }
  close(code: number) {
    this.closed = code;
    this.emit("close");
  }
  pause() {
    this.paused++;
  }
  resume() {}
}

describe("self-hosted room host", () => {
  it("pauses a socket while its messages wait and closes it past the queue bound", async () => {
    const room = new NodeRoom(openDb(":memory:"), await env());
    const ws = new FakeWs();
    room.join(ws as unknown as WebSocket, att());
    // Frames arriving faster than the room handles them (all before the first one runs).
    for (let i = 0; i < MAX_QUEUED_MESSAGES + 10; i++)
      ws.emit("message", Buffer.from(JSON.stringify({ id: `p${i}`, type: "ping" })), false);
    expect(ws.paused).toBeGreaterThan(0);
    expect(ws.closed).toBe(1008);
    room.close();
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
