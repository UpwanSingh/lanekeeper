import type { ServerMessage, SyncedChangeSet, SyncedLane } from "@lanekeeper/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, type Cloud, startCloud } from "./harness.ts";

let cloud: Cloud;
let repoId: string;
let token: string;
beforeAll(async () => {
  cloud = await startCloud();
  const session = await cloud.signIn(2001, "ana");
  await session.call("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
  token = (
    (await (await session.call("POST", "/v1/tokens", { name: "sync", scopes: ["sync", "read"] })).json()) as {
      token: string;
    }
  ).token;
  repoId = (
    (await (
      await api(cloud, token, "POST", "/v1/orgs/acme/repos", {
        repoKey: "cd".repeat(16),
        displayName: "acme/app",
      })
    ).json()) as { repo: { id: string } }
  ).repo.id;
}, 120_000);
afterAll(() => cloud?.close());

/** A WebSocket client that collects server messages and can wait for one. */
async function connect(path = `/v1/repos/${repoId}/room`, bearer = token) {
  const ws = new WebSocket(`${cloud.url.replace(/^http/, "ws")}${path}`, {
    headers: { Authorization: `Bearer ${bearer}` },
  } as never);
  const inbox: ServerMessage[] = [];
  const waiters: { pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }[] = [];
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(String(e.data)) as ServerMessage;
    inbox.push(m);
    for (const w of [...waiters])
      if (w.pred(m)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(m);
      }
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("websocket failed")));
  });
  return {
    ws,
    inbox,
    send: (m: unknown) => ws.send(JSON.stringify(m)),
    next: (pred: (m: ServerMessage) => boolean, ms = 5000) =>
      new Promise<ServerMessage>((resolve, reject) => {
        const hit = inbox.find(pred);
        if (hit) return resolve(hit);
        waiters.push({ pred, resolve });
        setTimeout(() => reject(new Error("timed out waiting for a server message")), ms);
      }),
  };
}

const lane = (id: string, machineId: string, label: string): SyncedLane => ({
  id,
  machineId,
  label,
  branch: label,
  baseRef: "origin/main",
  baseCommit: "base",
  headCommit: "head",
  owner: { login: "spoofed" },
  agents: [],
  lastActivityAt: new Date().toISOString(),
  status: "active",
});
const changeSet = (laneId: string, parts: Partial<SyncedChangeSet>): SyncedChangeSet => ({
  laneId,
  baseCommit: "base",
  computedAt: new Date().toISOString(),
  files: [],
  symbolChanges: [],
  referencesAdded: [],
  special: [],
  ...parts,
});
const breaking = changeSet("A", {
  files: [{ path: "src/auth.ts", status: "M", hunks: [] }],
  symbolChanges: [
    {
      laneId: "A",
      symbolId: "ts:src/auth.ts#login",
      kind: "function",
      changeType: "signature_changed",
      exported: true,
      before: { signatureHash: "s0", bodyHash: "b0" },
      after: { signatureHash: "s1", bodyHash: "b1" },
      arityBefore: { min: 1, max: 1 },
      arityAfter: { min: 2, max: 2 },
    },
  ],
});
const caller = changeSet("B", {
  files: [{ path: "src/report.ts", status: "A", hunks: [] }],
  referencesAdded: [
    {
      laneId: "B",
      fromSymbolId: null,
      file: "src/report.ts",
      line: 4,
      targetName: "login",
      resolved: "ts:src/auth.ts#login",
      confidence: 0.95,
      usage: "call",
      argCount: 1,
    },
  ],
});

describe("repository room over WebSockets", () => {
  it("refuses plain HTTP, unknown repos and missing tokens", async () => {
    expect((await api(cloud, token, "GET", `/v1/repos/${repoId}/room`)).status).toBe(400);
    await expect(connect("/v1/repos/nope/room")).rejects.toThrow();
    await expect(connect(undefined, "lk_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx")).rejects.toThrow();
  });

  it("tells a plain-GET probe why the room would refuse it (the dashboard's reconnect check)", async () => {
    const unknown = await api(cloud, token, "GET", "/v1/repos/nope/room");
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: { code: "not_found" } });
    // An org whose trial has ended.
    const session = await cloud.signIn(2002, "lapsed-owner");
    const { org } = (await (
      await session.call("POST", "/v1/orgs", { slug: "lapsed", name: "Lapsed" })
    ).json()) as {
      org: { id: string };
    };
    const { repo } = (await (
      await session.call("POST", "/v1/orgs/lapsed/repos", {
        repoKey: "ef".repeat(16),
        displayName: "lapsed/app",
      })
    ).json()) as { repo: { id: string } };
    const db = (await cloud.env()).DB;
    await db
      .prepare("UPDATE orgs SET trial_ends_at = ? WHERE id = ?")
      .bind("2000-01-01T00:00:00.000Z", org.id)
      .run();
    // The dashboard's own probe: a credentialed GET from its origin.
    const lapsed = await fetch(`${cloud.url}/v1/repos/${repo.id}/room`, {
      headers: { Cookie: session.cookie, Origin: "http://localhost:4321" },
    });
    expect(lapsed.status).toBe(403);
    expect(await lapsed.json()).toMatchObject({ error: { code: "plan_required" } });
  });

  it("shows two machines each other's lanes and the clash between them within 2 seconds", async () => {
    const a = await connect();
    const b = await connect();
    a.send({
      id: "a1",
      type: "hello",
      protocolVersion: 1,
      machineId: "mac-a",
      clientVersion: "0.1.0",
      lanes: [lane("A", "mac-a", "moscow")],
    });
    b.send({
      id: "b1",
      type: "hello",
      protocolVersion: 1,
      machineId: "mac-b",
      clientVersion: "0.1.0",
      lanes: [lane("B", "mac-b", "berlin")],
    });
    await a.next((m) => m.type === "room_state");
    const state = await b.next((m) => m.type === "room_state");
    expect(state.type === "room_state" && state.state.lanes.map((l) => l.id).sort()).toEqual(["A", "B"]);
    expect(state.type === "room_state" && state.state.lanes.every((l) => l.owner.login === "ana")).toBe(true);
    a.send({ id: "a2", type: "lane_update", lane: lane("A", "mac-a", "moscow"), changeSet: breaking });
    const t0 = performance.now();
    b.send({ id: "b2", type: "lane_update", lane: lane("B", "mac-b", "berlin"), changeSet: caller });
    const isR2 = (m: ServerMessage) =>
      m.type === "delta" && (m.delta.clashes ?? []).some((c) => c.rule === "R2");
    await Promise.all([a.next(isR2), b.next(isR2)]);
    expect(performance.now() - t0).toBeLessThan(2000);
    // Machine B can't act for machine A's lane.
    b.send({ id: "b3", type: "lane_update", lane: lane("A", "mac-b", "moscow"), changeSet: breaking });
    expect(await b.next((m) => m.type === "error" && m.id === "b3")).toMatchObject({ code: "forbidden" });
    a.ws.close();
    b.ws.close();
  });

  it("keeps the room across reconnects and records clash history", async () => {
    const c = await connect();
    c.send({
      id: "c1",
      type: "hello",
      protocolVersion: 1,
      machineId: "mac-b",
      clientVersion: "0.1.0",
      lanes: [lane("B", "mac-b", "berlin")],
    });
    const state = await c.next((m) => m.type === "room_state");
    expect(state.type === "room_state" && state.state.clashes.map((x) => x.rule)).toEqual(["R2"]);
    const history = (await (
      await api(cloud, token, "GET", `/v1/repos/${repoId}/clashes?state=open`)
    ).json()) as { clashes: { rule: string }[] };
    expect(history.clashes.map((x) => x.rule)).toEqual(["R2"]);
    c.send({ id: "c2", type: "launch" });
    expect(await c.next((m) => m.type === "error" && m.code === "bad_message")).toBeTruthy();
    c.ws.close();
  });

  it("refuses another user speaking as an existing machine", async () => {
    const session = await cloud.signIn(2002, "mallory");
    // Mallory is a member too, with her own token.
    const env = await cloud.env();
    const org = (await (await api(cloud, token, "GET", "/v1/orgs/acme")).json()) as { org: { id: string } };
    await env.DB.prepare(
      `INSERT INTO memberships (org_id, user_id, role, created_at) VALUES ('${org.org.id}', '${session.userId}', 'member', '2026-01-01')`,
    ).run();
    const mallory = (
      (await (await session.call("POST", "/v1/tokens", { name: "m", scopes: ["sync"] })).json()) as {
        token: string;
      }
    ).token;
    const m = await connect(undefined, mallory);
    m.send({
      id: "m1",
      type: "hello",
      protocolVersion: 1,
      machineId: "mac-a",
      clientVersion: "0.1.0",
      lanes: [],
    });
    expect(await m.next((x) => x.type === "error" && x.id === "m1")).toMatchObject({ code: "forbidden" });
    m.ws.close();
  });

  it("never replaces a member's connected machine with their next one", async () => {
    const fresh = (
      (await (
        await api(cloud, token, "POST", "/v1/orgs/acme/repos", {
          repoKey: "ef".repeat(16),
          displayName: "acme/connected",
        })
      ).json()) as { repo: { id: string } }
    ).repo.id;
    const hello = (machineId: string) => ({
      id: `h-${machineId}`,
      type: "hello",
      protocolVersion: 1,
      machineId,
      clientVersion: "0.1.0",
      lanes: [],
    });
    // The room's MAX_MACHINES_PER_USER, each machine on its own open socket.
    const sockets = [];
    for (let i = 0; i < 10; i++) {
      const s = await connect(`/v1/repos/${fresh}/room`);
      s.send(hello(`conn-${i}`));
      await s.next((x) => x.type === "room_state");
      sockets.push(s);
    }
    const extra = await connect(`/v1/repos/${fresh}/room`);
    extra.send(hello("conn-new"));
    expect(await extra.next((x) => x.type === "error" && x.id === "h-conn-new")).toMatchObject({
      code: "rate_limited",
      message: expect.stringMatching(/connected/),
    });
    // The first machine is still in the room: its lane is taken.
    sockets[0]!.send({
      id: "u-0",
      type: "lane_update",
      lane: lane("conn-0-L", "conn-0", "conn"),
      changeSet: changeSet("conn-0-L", {}),
    });
    expect(await sockets[0]!.next((x) => x.type === "ack" && x.id === "u-0")).toBeTruthy();
    for (const s of [...sockets, extra]) s.ws.close();
  });

  it("answers a socket that floods the room with rate_limited instead of applying every message", async () => {
    const m = await connect();
    for (let i = 0; i < 260; i++) m.send({ type: "ping", id: `p${i}` });
    expect(await m.next((x) => x.type === "error" && x.code === "rate_limited")).toMatchObject({
      code: "rate_limited",
    });
    // A paced client is answered normally.
    expect(m.inbox.some((x) => x.type === "pong")).toBe(true);
    m.ws.close();
  });
});

describe("live access", () => {
  let fast: Cloud;
  beforeAll(async () => {
    fast = await startCloud({ ROOM_RECHECK_MS: "0" });
  }, 120_000);
  afterAll(() => fast?.close());

  it("stops a signed-out dashboard's live view before the next update reaches it", async () => {
    const session = await fast.signIn(2101, "bea");
    await session.call("POST", "/v1/orgs", { slug: "beta", name: "Beta" });
    const sync = (
      (await (
        await session.call("POST", "/v1/tokens", { name: "sync", scopes: ["sync", "read"] })
      ).json()) as {
        token: string;
      }
    ).token;
    const repo = (
      (await (
        await api(fast, sync, "POST", "/v1/orgs/beta/repos", {
          repoKey: "ef".repeat(16),
          displayName: "beta/app",
        })
      ).json()) as { repo: { id: string } }
    ).repo.id;
    const room = `${fast.url.replace(/^http/, "ws")}/v1/repos/${repo}/room`;
    const watcher = new WebSocket(room, {
      headers: { Cookie: session.cookie, Origin: "http://localhost:4321" },
    } as never);
    const seen: string[] = [];
    watcher.addEventListener("message", (e) => seen.push((JSON.parse(String(e.data)) as ServerMessage).type));
    const closed = new Promise<number>((resolve) =>
      watcher.addEventListener("close", (e) => resolve(e.code)),
    );
    await new Promise<void>((resolve, reject) => {
      watcher.addEventListener("open", () => resolve());
      watcher.addEventListener("error", () => reject(new Error("websocket failed")));
    });
    watcher.send(JSON.stringify({ id: "w1", type: "watch" }));
    await new Promise((r) => setTimeout(r, 300));
    expect(seen).toContain("room_state");
    expect((await session.call("POST", "/v1/auth/logout")).status).toBe(200);
    const machine = new WebSocket(room, { headers: { Authorization: `Bearer ${sync}` } } as never);
    await new Promise<void>((resolve) => machine.addEventListener("open", () => resolve()));
    machine.send(
      JSON.stringify({
        id: "m1",
        type: "hello",
        protocolVersion: 1,
        machineId: "mac-z",
        clientVersion: "0.1.0",
        lanes: [lane("Z", "mac-z", "zurich")],
      }),
    );
    expect(await closed).toBe(4001);
    expect(seen).not.toContain("delta");
    machine.close();
  });
});
