// The sync client's outbox against a scripted room on a fake WebSocket: renewals don't pile up during an outage,
// a rate-limited replay waits and resends only what was refused, a reconnect doesn't resend lanes the room already
// holds, a claim the room refuses for its limits is reported as refused, and a connection the server refuses outright
// (no Team plan) says why and is retried slowly.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientMessage,
  type LaneChangeSet,
  MAX_CHANGE_SET_BYTES,
  SyncedChangeSetSchema,
  SyncedLaneSchema,
  syncClaimId,
} from "@lanekeeper/protocol";
import { type LaneRecord, Store } from "@lanekeeper/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaimArbiter, ClaimResult, Engine } from "../src/engine.ts";
import { SyncClient } from "../src/sync.ts";

type Listener = (e: { data?: string; code?: number; reason?: string }) => void;

/** Just enough of a WebSocket for the client: the test opens it, answers for the room, and reads what was sent. */
class FakeSocket {
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: ClientMessage[] = [];
  closed = false;
  private readonly listeners = new Map<string, Listener[]>();
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
  }
  addEventListener(type: string, f: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), f]);
  }
  private emit(type: string, e: Parameters<Listener>[0] = {}): void {
    for (const f of this.listeners.get(type) ?? []) f(e);
  }
  send(text: string): void {
    this.sent.push(JSON.parse(text) as ClientMessage);
  }
  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close", { code, reason });
  }
  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.emit("open");
  }
  answer(m: object): void {
    this.emit("message", { data: JSON.stringify(m) });
  }
  /** Messages sent so far, without the hello. */
  messages(): ClientMessage[] {
    return this.sent.filter((m) => m.type !== "hello");
  }
}

const EMPTY_ROOM = {
  type: "room_state",
  version: 1,
  state: { lanes: [], changeSets: [], claims: [], clashes: [] },
};

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lk-sync-"));
  store = Store.open(dir);
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", () => Promise.reject(new Error("no server in this test")));
});
afterEach(() => {
  vi.unstubAllGlobals();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function lane(id: string): LaneRecord {
  return {
    id,
    worktreePath: `/w/${id}`,
    label: id,
    branch: id,
    baseRef: "main",
    baseCommit: "b".repeat(40),
    headCommit: null,
    status: "active",
    lastActivityAt: "2026-11-28T00:00:00.000Z",
    machineId: "mac",
  };
}

function changeSet(laneId: string, files: string[]): LaneChangeSet {
  return {
    laneId,
    baseCommit: "b".repeat(40),
    computedAt: new Date().toISOString(),
    files: files.map((path) => ({ path, status: "M" as const, hunks: [] })),
    symbolChanges: [],
    referencesAdded: [],
    special: [],
  };
}

/** A client on a fake engine whose local lanes the test sets. */
function client(opts: { claimTimeoutMs?: number; refusedRetryMs?: number } = {}) {
  const local = new Map<string, { lane: LaneRecord; changeSet: LaneChangeSet }>();
  let arbiter: ClaimArbiter | null = null;
  const revoked: string[] = [];
  const logs: string[] = [];
  const engine = {
    localLanes: () => [...local.values()].map((l) => ({ ...l, agents: [] })),
    setRemote: () => Promise.resolve(),
    setClaimArbiter: (a: ClaimArbiter | null) => {
      arbiter = a;
    },
    setOrgPolicy: () => {},
    revokeClaim: (id: string) => revoked.push(id),
  } as unknown as Engine;
  const sync = new SyncClient({
    link: { apiUrl: "http://127.0.0.1:9", org: "acme", repoId: "r1" },
    token: "t",
    machineId: "mac",
    clientVersion: "0.0.0",
    engine,
    store,
    log: (m: string) => logs.push(m),
    shareIntents: false,
    backoff: { minMs: 20, maxMs: 1000 },
    claimTimeoutMs: opts.claimTimeoutMs ?? 2000,
    ...(opts.refusedRetryMs ? { refusedRetryMs: opts.refusedRetryMs } : {}),
  });
  return {
    sync,
    local,
    revoked,
    logs,
    arbiter: () => arbiter!,
    socket: () => FakeSocket.all.at(-1)!,
    delay: () => (sync as unknown as { delay: number }).delay,
  };
}

/** Starts the client and lets the room take it in with `state`. */
function online(c: ReturnType<typeof client>, state: object = EMPTY_ROOM): FakeSocket {
  c.sync.start();
  const ws = c.socket();
  ws.open();
  ws.answer(state);
  return ws;
}

const queued = () => store.peekOutbox(1000).map((r) => r.message as ClientMessage);

async function until<T>(what: string, check: () => T, ms = 2000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("claim renewals in the outbox", () => {
  it("keeps only the newest queued renewal of each claim while offline", () => {
    const c = client();
    c.sync.start(); // the socket never opens: offline
    for (let i = 0; i < 30; i++) c.arbiter().renewed(["c1", "c2"], 30 + i);
    c.arbiter().renewed(["c3"], 5);
    c.arbiter().released(["c3"]);
    expect(queued()).toEqual([
      expect.objectContaining({ type: "claim_renew", claimId: "c1", ttlMinutes: 59 }),
      expect.objectContaining({ type: "claim_renew", claimId: "c2", ttlMinutes: 59 }),
      expect.objectContaining({ type: "claim_release", claimId: "c3" }),
    ]);
    c.sync.stop();
  });

  it("compacts the renewals an earlier daemon queued when it starts", () => {
    for (let i = 0; i < 10; i++)
      store.pushOutbox({ id: `r${i}`, type: "claim_renew", claimId: i % 2 ? "c1" : "c2", ttlMinutes: i });
    const c = client();
    c.sync.start();
    expect(queued().map((m) => m.id)).toEqual(["r8", "r9"]);
    c.sync.stop();
  });
});

describe("a rate-limited replay", () => {
  it("waits, then resends only the refused messages one at a time before anything newer", async () => {
    const c = client();
    for (const id of ["a", "b", "c"])
      c.local.set(id, { lane: lane(id), changeSet: changeSet(id, [`${id}.ts`]) });
    const ws = online(c);
    const first = ws.messages();
    expect(first.map((m) => m.type)).toEqual(["lane_update", "lane_update", "lane_update"]);
    const [a, b, d] = first as [ClientMessage, ClientMessage, ClientMessage];
    ws.answer({ type: "ack", id: a.id });
    for (const m of [b, d])
      ws.answer({
        type: "error",
        id: m.id,
        code: "rate_limited",
        message: "slow down: at most 1000000 bytes",
      });
    // Something new while the room is limiting this machine waits its turn.
    c.arbiter().renewed(["c1"], 30);
    expect(ws.messages()).toHaveLength(3);

    await until("the first refused message again", () => ws.messages().length === 4);
    expect(ws.messages()[3]).toEqual(b);
    expect(ws.closed).toBe(false);
    expect(FakeSocket.all).toHaveLength(1); // no reconnect, no second hello
    // Refused again: it waits longer, then resends the same message.
    ws.answer({ type: "error", id: b.id, code: "rate_limited", message: "slow down" });
    await until("the refused message a third time", () => ws.messages().length === 5);
    expect(ws.messages()[4]).toEqual(b);
    ws.answer({ type: "ack", id: b.id });
    expect(ws.messages()[5]).toEqual(d);
    ws.answer({ type: "ack", id: d.id });
    expect(ws.messages()[6]).toEqual(expect.objectContaining({ type: "claim_renew", claimId: "c1" }));
    expect(ws.messages()).toHaveLength(7);
    ws.answer({ type: "ack", id: ws.messages()[6]!.id });
    expect(queued()).toEqual([]);
    c.sync.stop();
  });

  it("doesn't reconnect when a message it already replaced is rate limited", async () => {
    const c = client();
    const ws = online(c);
    c.arbiter().renewed(["c1"], 30);
    const [older] = ws.messages() as [ClientMessage];
    // A newer renewal replaces the queued one before the room's answer to it arrives.
    c.arbiter().renewed(["c1"], 31);
    const newer = ws.messages()[1]!;
    expect(queued()).toEqual([newer]);
    ws.answer({ type: "error", id: older.id, code: "rate_limited", message: "slow down" });
    expect(ws.closed).toBe(false);
    ws.answer({ type: "ack", id: newer.id });
    expect(queued()).toEqual([]);
    await new Promise((r) => setTimeout(r, 60));
    expect(FakeSocket.all).toHaveLength(1);
    expect(ws.messages()).toHaveLength(2);
    // A refused hello still reconnects: nothing else would retry it.
    ws.answer({ type: "error", id: ws.sent[0]!.id, code: "rate_limited", message: "too many machines" });
    expect(ws.closed).toBe(true);
    c.sync.stop();
  });

  it("keeps waiting when the message it resent alone is replaced and then rate limited", async () => {
    const c = client();
    const ws = online(c);
    c.arbiter().renewed(["c1"], 30);
    const [first] = ws.messages() as [ClientMessage];
    ws.answer({ type: "error", id: first.id, code: "rate_limited", message: "slow down" });
    await until("the refused renewal again", () => ws.messages().length === 2);
    // Replaced while it is the one message in flight, then refused again: the client waits and goes on.
    c.arbiter().renewed(["c1"], 31);
    ws.answer({ type: "error", id: first.id, code: "rate_limited", message: "slow down" });
    expect(ws.closed).toBe(false);
    const isNewer = (m: ClientMessage) => m.type === "claim_renew" && m.ttlMinutes === 31;
    await until("the newer renewal", () => ws.messages().some(isNewer));
    ws.answer({ type: "ack", id: ws.messages().find(isNewer)!.id });
    expect(queued()).toEqual([]);
    expect(FakeSocket.all).toHaveLength(1);
    c.sync.stop();
  });

  it("keeps the reconnect backoff until the outbox has gone through", async () => {
    const c = client();
    c.local.set("a", { lane: lane("a"), changeSet: changeSet("a", ["a.ts"]) });
    c.sync.start();
    c.socket().close(1006); // the first try fails (asking why finds no refusal): the backoff doubles
    await until("the backoff doubles", () => c.delay() === 40);
    await until("a second socket", () => FakeSocket.all.length === 2);
    const ws = c.socket();
    ws.open();
    ws.answer(EMPTY_ROOM);
    expect(c.sync.state).toBe("online");
    expect(c.delay()).toBe(40); // in, but the lane hasn't gone through yet
    ws.answer({ type: "ack", id: ws.messages()[0]!.id });
    expect(c.delay()).toBe(20);
    c.sync.stop();
  });
});

describe("after a reconnect", () => {
  it("sends only the lanes whose content the room doesn't already hold", () => {
    const c = client();
    for (const id of ["a", "b"]) c.local.set(id, { lane: lane(id), changeSet: changeSet(id, [`${id}.ts`]) });
    const ws = online(c);
    const sent = ws.messages() as Extract<ClientMessage, { type: "lane_update" }>[];
    expect(sent).toHaveLength(2);
    for (const m of sent) ws.answer({ type: "ack", id: m.id });
    ws.close(1006);

    // During the outage lane b changes; the room still holds both lanes as first sent (as its schema parsed
    // them, with the owner it fills in and a later activity time).
    c.local.set("b", { lane: lane("b"), changeSet: changeSet("b", ["b.ts", "b2.ts"]) });
    c.sync.publish();
    const roomCopy = (m: (typeof sent)[number]) => ({
      lane: SyncedLaneSchema.parse({
        ...m.lane,
        owner: { login: "dee" },
        lastActivityAt: "2026-11-28T09:00:00.000Z",
      }),
      changeSet: SyncedChangeSetSchema.parse({ ...m.changeSet, computedAt: "2026-11-28T09:00:00.000Z" }),
    });
    const held = sent.map(roomCopy);
    const sync = c.sync as unknown as { connect(): void };
    sync.connect();
    const again = c.socket();
    again.open();
    again.answer({
      type: "room_state",
      version: 2,
      state: {
        lanes: held.map((h) => h.lane),
        changeSets: held.map((h) => h.changeSet),
        claims: [],
        clashes: [],
      },
    });
    const resent = again.messages() as Extract<ClientMessage, { type: "lane_update" }>[];
    expect(resent.map((m) => [m.type, m.lane.label, m.changeSet.files.length])).toEqual([
      ["lane_update", "b", 2],
    ]);
    c.sync.stop();
  });
});

describe("a claim the room refuses for its limits", () => {
  const request = {
    laneId: "a",
    target: { type: "path" as const, glob: "src/**" },
    intent: "rework",
    mode: "exclusive" as const,
    ttlMinutes: 30,
  };
  const LIMIT = "a lane holds at most 50 claims; release one first";

  it("is reported as refused, not granted provisionally", async () => {
    const c = client();
    c.local.set("a", { lane: lane("a"), changeSet: changeSet("a", []) });
    const ws = online(c);
    for (const m of ws.messages()) ws.answer({ type: "ack", id: m.id });
    const pending: Promise<ClaimResult> = c.arbiter().request(request);
    const create = ws.messages().at(-1)!;
    expect(create.type).toBe("claim_create");
    ws.answer({ type: "error", id: create.id, code: "bad_message", message: LIMIT });
    expect(await pending).toEqual({ ok: false, reason: LIMIT });
    expect(queued()).toEqual([]);
    c.sync.stop();
  });

  it("drops the provisional claim when the refusal comes after the wait", async () => {
    const c = client({ claimTimeoutMs: 10 });
    c.local.set("a", { lane: lane("a"), changeSet: changeSet("a", []) });
    const ws = online(c);
    for (const m of ws.messages()) ws.answer({ type: "ack", id: m.id });
    const result = await c.arbiter().request(request);
    expect(result.ok).toBe(true);
    const create = ws.messages().at(-1)!;
    ws.answer({ type: "error", id: create.id, code: "bad_message", message: LIMIT });
    expect(c.revoked).toEqual([syncClaimId("mac", create.id)]);
    c.sync.stop();
  });
});

describe("what a newer room sends", () => {
  it("logs a warning as a warning, and skips a message type this version doesn't know", () => {
    const c = client();
    const ws = online(c);
    ws.answer({ type: "warning", id: "m1", code: "change_set_trimmed", message: "left out 10 of 20 files" });
    ws.answer({ type: "shiny_new_thing", detail: 1 });
    expect(c.logs).toContain(
      "sync: the room took m1 with a warning: change_set_trimmed left out 10 of 20 files",
    );
    expect(c.logs).toContain(
      'sync: ignoring a "shiny_new_thing" message from the room (newer than this version)',
    );
    expect(c.logs.filter((l) => l.includes("malformed"))).toEqual([]);
    expect(c.sync.state).toBe("online");
    ws.answer({ type: "ack" }); // a known type without its fields is still malformed
    expect(c.logs.filter((l) => l.includes("malformed"))).toHaveLength(1);
    c.sync.stop();
  });

  it("trims a change set over the room's per-lane cap before sending it, and says so", () => {
    const c = client();
    const files = Array.from({ length: 15_000 }, (_, i) => `src/modules/a/some/deeper/path/file${i}.ts`);
    c.local.set("a", { lane: lane("a"), changeSet: changeSet("a", files) });
    expect(JSON.stringify(changeSet("a", files)).length).toBeGreaterThan(MAX_CHANGE_SET_BYTES);
    const ws = online(c);
    const [update] = ws.messages() as Extract<ClientMessage, { type: "lane_update" }>[];
    expect(JSON.stringify(update!.changeSet).length).toBeLessThanOrEqual(MAX_CHANGE_SET_BYTES);
    expect(update!.changeSet.files.length).toBeGreaterThan(0);
    expect(update!.changeSet.files.length).toBeLessThan(files.length);
    expect(
      c.logs.some((l) =>
        /lane a's change set is over the room's limit; sent with .*left out \d+ of 15000 files/.test(l),
      ),
    ).toBe(true);
    c.sync.stop();
  });
});

describe("a connection the server refuses", () => {
  /** fetch for the room route answers `status` with `body`; the policy route has nothing to say. */
  const roomAnswers = (status: number, body: unknown) => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      asked.push(url);
      return Promise.resolve(
        url.endsWith("/room")
          ? new Response(JSON.stringify(body), { status })
          : new Response(JSON.stringify({ yaml: null }), { status: 200 }),
      );
    });
    return asked;
  };

  it("says why when the org has no Team plan, and asks again only after the long wait", async () => {
    const asked = roomAnswers(403, {
      error: {
        code: "plan_required",
        message: "Team sync needs the Team plan (the trial has ended).",
        plan: "team",
      },
    });
    const c = client({ refusedRetryMs: 300 });
    c.sync.start();
    c.socket().close(1006); // the upgrade was refused: no status reaches a WebSocket
    await until("the refusal is the status", () =>
      c.sync.lastError?.startsWith("Team sync needs the Team plan"),
    );
    expect(c.sync.lastError).toBe(
      "Team sync needs the Team plan (the trial has ended). Checking again every 0 s.",
    );
    expect(asked.filter((u) => u === "http://127.0.0.1:9/v1/repos/r1/room")).toHaveLength(1);
    expect(c.delay()).toBe(20); // the usual backoff didn't grow
    // Not again at the 20 ms backoff, but once the refusal wait has passed.
    await new Promise((r) => setTimeout(r, 100));
    expect(FakeSocket.all).toHaveLength(1);
    await until("it tries again", () => FakeSocket.all.length === 2, 1000);
    // After an upgrade the room takes it in, and the refusal is gone.
    c.socket().open();
    c.socket().answer(EMPTY_ROOM);
    expect(c.sync.state).toBe("online");
    expect(c.sync.lastError).toBeNull();
    c.sync.stop();
  });

  it("keeps the usual backoff when the room route would have taken it (a network problem)", async () => {
    roomAnswers(400, { error: { code: "upgrade_required", message: "Connect with a WebSocket." } });
    const c = client({ refusedRetryMs: 60_000 });
    c.sync.start();
    c.socket().close(1006);
    await until("offline", () => c.sync.lastError === "connection closed (1006)");
    await until("it reconnects at the short backoff", () => FakeSocket.all.length === 2, 500);
    c.sync.stop();
  });

  it("keeps the usual backoff, and logs, when it can't ask", async () => {
    const c = client({ refusedRetryMs: 60_000 }); // fetch rejects in every test unless stubbed
    c.sync.start();
    c.socket().close(1006);
    await until("offline", () => c.sync.lastError === "connection closed (1006)");
    expect(c.logs).toContain("sync: could not ask why the room refused: no server in this test");
    await until("it reconnects at the short backoff", () => FakeSocket.all.length === 2, 500);
    c.sync.stop();
  });

  it("doesn't ask when an open connection drops", async () => {
    const asked = roomAnswers(403, { error: { code: "forbidden", message: "No." } });
    const c = client({ refusedRetryMs: 60_000 });
    const ws = online(c);
    ws.close(1001);
    expect(c.sync.lastError).toBe("connection closed (1001)");
    expect(asked.filter((u) => u.endsWith("/room"))).toEqual([]);
    c.sync.stop();
  });
});
