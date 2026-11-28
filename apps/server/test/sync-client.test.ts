// The daemon's team-sync client against a scripted room: how it recovers when the room refuses or fails a message.
import { Engine, SyncClient } from "@lanekeeper/daemon";
import { afterEach, describe, expect, it } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { makeRepo } from "../../../e2e/fixtures/make-repo.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until<T>(what: string, check: () => T, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A room that answers each hello with `answer(n)` (n = how many hellos so far). */
async function scriptedRoom(answer: (n: number, id: string) => object) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  let hellos = 0;
  wss.on("connection", (ws: WebSocket) => {
    ws.on("message", (data) => {
      const m = JSON.parse(String(data)) as { type: string; id: string };
      if (m.type === "hello") ws.send(JSON.stringify(answer(++hellos, m.id)));
    });
  });
  cleanups.push(() => new Promise((resolve) => wss.close(resolve)));
  const { port } = wss.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, hellos: () => hellos };
}

async function client(apiUrl: string) {
  const repo = makeRepo({ "src/a.ts": "export const a = 1;\n" });
  cleanups.push(() => repo.cleanup());
  const engine = await Engine.open({ repoRoot: repo.dir, machineId: "mac-x" });
  cleanups.push(() => engine.close());
  const sync = new SyncClient({
    link: { apiUrl, org: "acme", repoId: "r1" },
    token: "lk_live_test",
    machineId: "mac-x",
    clientVersion: "0.0.0",
    engine,
    store: engine.store,
    log: () => {},
    shareIntents: false,
    backoff: { minMs: 20, maxMs: 100 },
  });
  cleanups.push(() => sync.stop());
  return sync;
}

const roomState = {
  type: "room_state",
  version: 1,
  state: { lanes: [], changeSets: [], claims: [], clashes: [] },
};

describe("team sync client", () => {
  for (const code of ["rate_limited", "internal"] as const)
    it(`reconnects and gets in when the room answers its hello with ${code}`, async () => {
      const room = await scriptedRoom((n, id) =>
        n === 1 ? { type: "error", id, code, message: "not now" } : roomState,
      );
      const sync = await client(room.url);
      sync.start();
      await until("online", () => sync.state === "online");
      expect(room.hellos()).toBe(2);
    });

  it("stays out (and says why) when the room refuses its version", async () => {
    const room = await scriptedRoom((_n, id) => ({
      type: "error",
      id,
      code: "unsupported_version",
      message: "upgrade lanekeeper",
    }));
    const sync = await client(room.url);
    sync.start();
    await until("the refusal", () => sync.lastError === "upgrade lanekeeper");
    await new Promise((r) => setTimeout(r, 200));
    expect(room.hellos()).toBe(1);
    expect(sync.state).toBe("connecting");
  });
});
