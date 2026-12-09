// The room core's limits on a fake host: real SQLite for the room and for the API database (the cloud's own
// migrations), sockets that record what they're sent. Covers access re-checks (SSO, failures, how many per
// message), per-user message and byte limits, the one-time room state, connection caps, failed sends, and how
// clash history and audit writes are batched.
import type { AppEnv, Database } from "@lanekeeper/cloud/auth";
import { d1 } from "@lanekeeper/cloud/db";
import {
  type Attachment,
  MAX_SOCKETS_PER_USER,
  RoomCore,
  type RoomSocket,
} from "@lanekeeper/cloud/room-core";
import { storeSurface } from "@lanekeeper/cloud/surfaces";
import type { ServerMessage, SyncedChangeSet, SyncedLane } from "@lanekeeper/protocol";
import { openDb } from "@lanekeeper/store/sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openServerDb } from "../src/db.ts";

const ORG = "org1";
const REPO = "repo1";

interface FakeSocket extends RoomSocket {
  inbox: ServerMessage[];
  closed: { code: number; reason: string } | null;
  failSends?: boolean;
}

interface Harness {
  core: RoomCore;
  db: Database;
  sockets: FakeSocket[];
  alarmAt: () => number | null;
  /** D1 statements prepared so far. */
  queries: () => number;
  connect(userId: string, tokenId: string | null, sessionHash?: string): FakeSocket;
  send(ws: FakeSocket, msg: object): Promise<void>;
  rows(sql: string): Promise<number>;
  breakDb(broken: boolean): void;
  /** Runs `fn` as the next D1 statement is prepared (something else happening while a message awaits). */
  duringNextQuery(fn: () => void): void;
}

async function harness(): Promise<Harness> {
  const { db: real } = await openServerDb(":memory:");
  let queries = 0;
  let broken = false;
  let hook: (() => void) | null = null;
  const db: Database = {
    prepare(sql) {
      queries++;
      const run = hook;
      hook = null;
      run?.();
      if (broken) throw new Error("D1 is unreachable");
      return real.prepare(sql);
    },
    batch: (statements) => real.batch(statements),
  };
  const run = (sql: string, ...params: unknown[]) =>
    real
      .prepare(sql)
      .bind(...params)
      .run();
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await run(
    "INSERT INTO orgs (id, slug, name, created_at, trial_ends_at) VALUES (?, 'acme', 'Acme', ?, ?)",
    ORG,
    now,
    future,
  );
  await run(
    "INSERT INTO repos (id, org_id, repo_key, display_name, created_at) VALUES (?, ?, 'k', 'acme/app', ?)",
    REPO,
    ORG,
    now,
  );
  for (const [id, gh, role] of [
    ["ana", 1, "owner"],
    ["bea", 2, "member"],
    ["cy", 3, "member"],
  ] as const) {
    await run("INSERT INTO users (id, github_id, login, created_at) VALUES (?, ?, ?, ?)", id, gh, id, now);
    await run(
      "INSERT INTO memberships (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
      ORG,
      id,
      role,
      now,
    );
    await run(
      "INSERT INTO api_tokens (id, user_id, org_id, name, token_hash, scopes, created_at) VALUES (?, ?, ?, 't', ?, 'sync', ?)",
      `t-${id}`,
      id,
      ORG,
      `hash-${id}`,
      now,
    );
  }
  const raw = openDb(":memory:");
  const sockets: FakeSocket[] = [];
  let alarmAt: number | null = null;
  const env = {
    DB: db,
    ROOM_RECHECK_MS: "0",
    // As the server sets it: every org here is Enterprise, so enforced SSO applies.
    SELF_HOSTED: "1",
    APP_URL: "http://app",
    API_URL: "http://api",
  } as unknown as AppEnv;
  const core = new RoomCore({
    sql: { exec: (q, ...params) => raw.all(q, params), transaction: (fn) => raw.transaction(fn) },
    env,
    sockets: () => [...sockets],
    setAlarm: (at) => {
      alarmAt = at;
    },
  });
  const headers = new Headers({
    Upgrade: "websocket",
    "X-LK-User": "ana",
    "X-LK-Repo": REPO,
    "X-LK-Org": ORG,
  });
  core.accept(headers);
  return {
    core,
    db,
    sockets,
    alarmAt: () => alarmAt,
    queries: () => queries,
    connect(userId, tokenId, sessionHash) {
      let att: Attachment = {
        userId,
        login: userId,
        repoId: REPO,
        orgId: ORG,
        tokenId,
        sessionHash: sessionHash ?? null,
        checkedAt: Date.now(),
        machineId: null,
      };
      const ws: FakeSocket = {
        inbox: [],
        closed: null,
        isOpen: () => ws.closed === null,
        send(text) {
          if (ws.failSends) throw new Error("socket write failed");
          ws.inbox.push(JSON.parse(text) as ServerMessage);
        },
        close(code, reason) {
          ws.closed = { code, reason };
          sockets.splice(sockets.indexOf(ws), 1);
        },
        // Like a hibernatable WebSocket: each read is a fresh copy of what was attached.
        attachment: () => structuredClone(att),
        attach: (next) => {
          att = structuredClone(next);
        },
      };
      sockets.push(ws);
      return ws;
    },
    send: (ws, msg) => core.message(ws, JSON.stringify(msg)),
    rows: async (sql) => Number(((await real.prepare(sql).bind().first()) as { n: number } | null)?.n ?? 0),
    breakDb: (b) => {
      broken = b;
    },
    duringNextQuery: (fn) => {
      hook = fn;
    },
  };
}

let seq = 0;
const id = () => `m${++seq}`;
const lane = (laneId: string, machineId: string): SyncedLane => ({
  id: laneId,
  machineId,
  label: laneId,
  branch: laneId,
  baseRef: "origin/main",
  baseCommit: "base",
  headCommit: null,
  owner: {},
  agents: [],
  lastActivityAt: new Date().toISOString(),
  status: "active",
});
const changeSet = (laneId: string, files: string[]): SyncedChangeSet => ({
  laneId,
  baseCommit: "base",
  computedAt: new Date().toISOString(),
  files: files.map((path) => ({ path, status: "A", hunks: [] })),
  symbolChanges: [],
  referencesAdded: [],
  special: [],
});
const hello = (machineId: string, lanes: SyncedLane[] = []) => ({
  id: id(),
  type: "hello",
  protocolVersion: 1,
  machineId,
  clientVersion: "0.1.0",
  lanes,
});
const errors = (ws: FakeSocket) => ws.inbox.filter((m) => m.type === "error");

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => vi.useRealTimers());

describe("access re-checks", () => {
  it("closes a member's open socket once the org enforces SSO, and keeps the owner's (AUTHZ-7)", async () => {
    const owner = h.connect("ana", "t-ana");
    const member = h.connect("bea", "t-bea");
    await h.send(owner, hello("mac-ana"));
    await h.send(member, hello("mac-bea"));
    expect(member.closed).toBeNull();
    await h.db
      .prepare(
        "INSERT INTO sso_connections (org_id, issuer, client_id, client_secret_enc, allowed_domains, enforced, created_by, created_at) VALUES (?, 'https://idp', 'c', 'x', 'acme.com', 1, 'ana', ?)",
      )
      .bind(ORG, new Date().toISOString())
      .run();
    await h.send(owner, { id: id(), type: "ping" });
    expect(member.closed).toEqual({ code: 4001, reason: expect.stringMatching(/SSO/) });
    expect(owner.closed).toBeNull();
    // A token minted through the org's SSO keeps working.
    await h.db.prepare("UPDATE api_tokens SET sso_org_id = ? WHERE id = 't-cy'").bind(ORG).run();
    const viaSso = h.connect("cy", "t-cy");
    await h.send(viaSso, hello("mac-cy"));
    await h.send(owner, { id: id(), type: "ping" });
    expect(viaSso.closed).toBeNull();
  });

  it("drops a removed member's machines, lanes and claims, closes their sockets and tells the room", async () => {
    const owner = h.connect("ana", "t-ana");
    const laptop = h.connect("bea", "t-bea");
    const desktop = h.connect("bea", "t-bea");
    await h.send(owner, hello("mac-ana", [lane("A", "mac-ana")]));
    await h.send(laptop, hello("bea-1", [lane("B1", "bea-1")]));
    await h.send(desktop, hello("bea-2", [lane("B2", "bea-2")]));
    await h.send(laptop, {
      id: id(),
      type: "claim_create",
      laneId: "B1",
      target: { type: "path", glob: "src/**" },
      intent: "work",
      mode: "exclusive",
      ttlMinutes: 60,
    });
    expect(h.core.summary().lanes).toBe(3);
    await h.db.prepare("DELETE FROM memberships WHERE user_id = 'bea'").bind().run();
    owner.inbox.length = 0;
    await h.send(owner, { id: id(), type: "ping" });
    expect(laptop.closed?.code).toBe(4001);
    expect(desktop.closed?.code).toBe(4001);
    const removed = owner.inbox.flatMap((m) => (m.type === "delta" ? (m.delta.removedLanes ?? []) : []));
    expect(removed.sort()).toEqual(["B1", "B2"]);
    expect(h.core.summary().lanes).toBe(1);
    // The owner can now claim what the removed member held.
    owner.inbox.length = 0;
    await h.send(owner, {
      id: id(),
      type: "claim_create",
      laneId: "A",
      target: { type: "path", glob: "src/**" },
      intent: "work",
      mode: "exclusive",
      ttlMinutes: 60,
    });
    expect(owner.inbox.find((m) => m.type === "claim_result")).toMatchObject({ ok: true });
  });

  it("drops only the machine behind a revoked token while the member's other machines stay", async () => {
    await h.db
      .prepare(
        "INSERT INTO api_tokens (id, user_id, org_id, name, token_hash, scopes, created_at) VALUES ('t-bea2', 'bea', ?, 't', 'hash-bea2', 'sync', ?)",
      )
      .bind(ORG, new Date().toISOString())
      .run();
    const owner = h.connect("ana", "t-ana");
    const laptop = h.connect("bea", "t-bea");
    const desktop = h.connect("bea", "t-bea2");
    await h.send(owner, hello("mac-ana"));
    await h.send(laptop, hello("bea-1", [lane("B1", "bea-1")]));
    await h.send(desktop, hello("bea-2", [lane("B2", "bea-2")]));
    await h.db
      .prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = 't-bea'")
      .bind(new Date().toISOString())
      .run();
    owner.inbox.length = 0;
    await h.send(owner, { id: id(), type: "ping" });
    expect(laptop.closed?.code).toBe(4001);
    expect(desktop.closed).toBeNull();
    const removed = owner.inbox.flatMap((m) => (m.type === "delta" ? (m.delta.removedLanes ?? []) : []));
    expect(removed).toEqual(["B1"]);
    expect(h.core.summary().lanes).toBe(1);
  });

  it("keeps a socket through one failed re-check but closes it after three in a row", async () => {
    const watcher = h.connect("bea", "t-bea");
    const sender = h.connect("ana", "t-ana");
    await h.send(sender, hello("mac-ana"));
    h.breakDb(true);
    for (let i = 0; i < 2; i++) {
      await h.core.alarm().catch(() => undefined);
      expect(watcher.closed).toBeNull();
    }
    await h.core.alarm().catch(() => undefined);
    expect(watcher.closed?.code).toBe(1011);
    h.breakDb(false);
  });

  it("re-checks a bounded number of due sockets per message", async () => {
    const sender = h.connect("ana", "t-ana");
    await h.send(sender, hello("mac-ana"));
    for (let i = 0; i < 60; i++) h.connect("bea", null, `session-${i}`);
    const before = h.queries();
    await h.send(sender, { id: id(), type: "ping" });
    // One query per re-checked socket (20), the sender's, and the org's plan (cached for the window).
    expect(h.queries() - before).toBeLessThanOrEqual(25);
  });
});

describe("forgotten machines", () => {
  // The room's FORGET_AFTER_MS and MAX_MACHINES_PER_USER (@lanekeeper/room).
  const FORGET_AFTER_MS = 14 * 24 * 60 * 60_000;
  const MAX_MACHINES_PER_USER = 10;
  const laneUpdate = (laneId: string, machineId: string) => ({
    id: id(),
    type: "lane_update",
    lane: lane(laneId, machineId),
    changeSet: changeSet(laneId, ["x.ts"]),
  });

  it("closes the socket of a machine the room forgot", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const quiet = h.connect("bea", "t-bea");
    const busy = h.connect("ana", "t-ana");
    await h.send(quiet, hello("mac-bea"));
    await h.send(busy, hello("mac-ana", [lane("A", "mac-ana")]));
    // Two weeks of pings only: the room forgets the machine without lanes, and its socket goes with it.
    vi.setSystemTime(Date.now() + FORGET_AFTER_MS + 60_000);
    await h.send(busy, laneUpdate("A", "mac-ana"));
    await h.core.alarm();
    expect(quiet.closed).toMatchObject({ code: 4003, reason: expect.stringMatching(/forgotten/) });
    expect(busy.closed).toBeNull();
  });

  it("never replaces a member's connected machine with their next one", async () => {
    const machines = Array.from({ length: MAX_MACHINES_PER_USER }, (_, i) => {
      const ws = h.connect("bea", "t-bea");
      return { ws, machineId: `bea-${i}` };
    });
    for (const m of machines) await h.send(m.ws, hello(m.machineId));
    const extra = h.connect("bea", "t-bea");
    await h.send(extra, hello("bea-new"));
    expect(errors(extra)).toEqual([
      expect.objectContaining({ code: "rate_limited", message: expect.stringMatching(/connected/) }),
    ]);
    for (const [i, m] of machines.entries()) {
      expect(m.ws.closed).toBeNull();
      if (i === 3) continue;
      await h.send(m.ws, laneUpdate(`${m.machineId}-L`, m.machineId));
      expect(errors(m.ws)).toEqual([]);
    }
    // Once one without lanes disconnects, the new machine takes its place.
    machines[3]!.ws.close(1000, "bye");
    extra.inbox.length = 0;
    await h.send(extra, hello("bea-new"));
    expect(errors(extra)).toEqual([]);
  });

  it("drops a message whose socket was closed while it waited for the access check", async () => {
    const owner = h.connect("ana", "t-ana");
    const laptop = h.connect("bea", "t-bea");
    await h.send(owner, hello("mac-ana"));
    await h.send(laptop, hello("bea-1"));
    // Another message's check closes this socket (a removed member's purge) while this one awaits its own.
    h.duringNextQuery(() => laptop.close(4001, "access revoked"));
    const sent = laptop.inbox.length;
    await h.send(laptop, laneUpdate("B1", "bea-1"));
    expect(h.core.summary().lanes).toBe(0);
    expect(laptop.inbox.length).toBe(sent);
    expect(owner.inbox.some((m) => m.type === "delta")).toBe(false);
  });
});

describe("limits", () => {
  it("limits a user across machine ids, so made-up ids don't multiply the budget (AV-5)", async () => {
    const sockets = [0, 1, 2].map(() => h.connect("bea", "t-bea"));
    for (const [i, ws] of sockets.entries()) await h.send(ws, hello(`mac-${i}`));
    for (let n = 0; n < 150; n++) for (const ws of sockets) await h.send(ws, { id: id(), type: "ping" });
    // Each socket alone stays under its 200 burst; together they pass the user's 400.
    expect(sockets.flatMap(errors).some((e) => e.type === "error" && e.code === "rate_limited")).toBe(true);
  });

  it("limits the bytes a user sends (AV-10)", async () => {
    const ws = h.connect("bea", "t-bea");
    const big = JSON.stringify({ id: id(), type: "ping", pad: "x".repeat(1_400_000) });
    for (let i = 0; i < 7; i++) await h.core.message(ws, big);
    expect(errors(ws).at(-1)).toMatchObject({
      code: "rate_limited",
      message: expect.stringMatching(/bytes/),
    });
  });

  it("sends the room state once per socket (AV-3)", async () => {
    const watcher = h.connect("bea", null, "session-w");
    await h.db
      .prepare(
        "INSERT INTO web_sessions (id_hash, user_id, csrf, created_at, expires_at) VALUES ('session-w', 'bea', 'c', ?, ?)",
      )
      .bind(new Date().toISOString(), new Date(Date.now() + 86_400_000).toISOString())
      .run();
    await h.send(watcher, { id: id(), type: "watch" });
    await h.send(watcher, { id: id(), type: "watch" });
    expect(watcher.inbox.filter((m) => m.type === "room_state")).toHaveLength(1);
    expect(errors(watcher).at(-1)).toMatchObject({
      code: "bad_message",
      message: expect.stringMatching(/already/),
    });
    const machine = h.connect("ana", "t-ana");
    await h.send(machine, hello("mac-ana"));
    await h.send(machine, hello("mac-ana"));
    expect(machine.inbox.filter((m) => m.type === "room_state")).toHaveLength(1);
  });

  it("refuses connections past the per-user and per-room caps (AV-9)", () => {
    const att = (userId: string): Attachment => ({
      userId,
      login: userId,
      repoId: REPO,
      orgId: ORG,
      tokenId: null,
      checkedAt: Date.now(),
      machineId: null,
    });
    for (let i = 0; i < MAX_SOCKETS_PER_USER; i++) h.connect("bea", "t-bea");
    expect(h.core.refusal(att("bea"))).toMatch(/20 connections/);
    expect(h.core.refusal(att("ana"))).toBeNull();
  });

  it("closes a socket a send fails on, and still delivers to the others (AV-12)", async () => {
    const a = h.connect("ana", "t-ana");
    const b = h.connect("bea", "t-bea");
    await h.send(a, hello("mac-ana"));
    await h.send(b, hello("mac-bea"));
    b.failSends = true;
    await h.send(a, {
      id: id(),
      type: "lane_update",
      lane: lane("A", "mac-ana"),
      changeSet: changeSet("A", ["x.ts"]),
    });
    expect(b.closed?.code).toBe(1011);
    expect(a.inbox.some((m) => m.type === "delta")).toBe(true);
  });
});

describe("clash history and audit writes (AV-4)", () => {
  const audits = () => h.rows("SELECT count(*) AS n FROM audit_events WHERE type LIKE 'clash.%'");
  const history = () => h.rows("SELECT count(*) AS n FROM clash_history");

  it("writes at once in a quiet room, then at most once a minute, coalescing toggles", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const a = h.connect("ana", "t-ana");
    const b = h.connect("bea", "t-bea");
    await h.send(a, hello("mac-ana"));
    await h.send(b, hello("mac-bea"));
    const files = Array.from({ length: 300 }, (_, i) => `f/${i}.ts`);
    await h.send(a, {
      id: id(),
      type: "lane_update",
      lane: lane("A", "mac-ana"),
      changeSet: changeSet("A", files),
    });
    await h.send(b, {
      id: id(),
      type: "lane_update",
      lane: lane("B", "mac-bea"),
      changeSet: changeSet("B", files),
    });
    // 300 shared files, 20 clashes for the pair (the per-pair cap), recorded at once.
    expect(await audits()).toBe(20);
    expect(await history()).toBe(20);
    for (let i = 0; i < 10; i++) {
      await h.send(b, {
        id: id(),
        type: "lane_update",
        lane: lane("B", "mac-bea"),
        changeSet: changeSet("B", []),
      });
      await h.send(b, {
        id: id(),
        type: "lane_update",
        lane: lane("B", "mac-bea"),
        changeSet: changeSet("B", files),
      });
    }
    // Twenty toggles inside the minute wrote nothing yet; an alarm is set for the flush.
    expect(await audits()).toBe(20);
    expect(h.alarmAt()).not.toBeNull();
    vi.setSystemTime(Date.now() + 61_000);
    await h.core.alarm();
    // Each clash closed and reopened before the flush: the history never saw it close, so nothing new is audited.
    expect(await audits()).toBe(20);
  });

  it("writes at most a batch per flush and leaves the rest for the next", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const files = Array.from({ length: 50 }, (_, i) => `f/${i}.ts`);
    for (let m = 0; m < 8; m++) {
      const ws = h.connect(["ana", "bea", "cy"][m % 3]!, `t-${["ana", "bea", "cy"][m % 3]}`);
      await h.send(ws, hello(`mac-${m}`));
      await h.send(ws, {
        id: id(),
        type: "lane_update",
        lane: lane(`L${m}`, `mac-${m}`),
        changeSet: changeSet(`L${m}`, files),
      });
    }
    const first = await audits();
    expect(first).toBeLessThanOrEqual(100);
    vi.setSystemTime(Date.now() + 61_000);
    await h.core.alarm();
    const second = await audits();
    expect(second - first).toBeLessThanOrEqual(100);
    expect(second).toBeGreaterThan(first);
  });
});

describe("consumers across repositories (ADR 0037)", () => {
  it("loads this repository's surface and its consumers, keeps them, and opens R11 for a lane when they change", async () => {
    const db = d1(h.db);
    await db.run(
      "INSERT INTO repos (id, org_id, repo_key, display_name, created_at) VALUES ('web', ?, 'k2', 'acme/web', ?)",
      ORG,
      new Date().toISOString(),
    );
    const LOGIN = "ts:src/auth.ts#login";
    const surface = (n: number, extra: object) => ({
      baseCommit: String(n).padStart(40, "0"),
      baseCommittedAt: `2026-12-0${n}T00:00:00.000Z`,
      hashed: false,
      produces: [],
      consumes: [],
      ...extra,
    });
    const login = {
      package: "@acme/auth",
      entry: ".",
      symbol: "login",
      usage: "call" as const,
      argCounts: { min: 1, max: 1 },
      count: 2,
      paths: ["src/a.ts"],
    };
    const auth = {
      name: "@acme/auth",
      language: "ts" as const,
      symbols: [
        { name: "login", id: LOGIN, kind: "function" as const, entry: ".", arity: { min: 1, max: 1 } },
      ],
    };
    await storeSurface(db, { id: REPO, org_id: ORG }, surface(1, { produces: [auth] }));
    // A lane in this repository changes login's arity before anyone imports it: nothing to say yet.
    const ws = h.connect("ana", "t-ana");
    await h.send(ws, hello("mac-ana", [lane("A", "mac-ana")]));
    await h.send(ws, {
      id: id(),
      type: "lane_update",
      lane: lane("A", "mac-ana"),
      changeSet: {
        ...changeSet("A", ["src/auth.ts"]),
        symbolChanges: [
          {
            laneId: "A",
            symbolId: LOGIN,
            kind: "function",
            changeType: "signature_changed",
            exported: true,
            arityBefore: { min: 1, max: 1 },
            arityAfter: { min: 2, max: 2 },
          },
        ],
      },
    });
    const r11 = () => h.core.summary().openHigh;
    expect(r11()).toBe(0);
    expect((await h.core.crossRepo())?.consumers).toEqual([]);
    // acme/web starts calling login: the room keeps its copy until it's told (or the TTL passes)…
    await storeSurface(db, { id: "web", org_id: ORG }, surface(1, { consumes: [login] }));
    expect((await h.core.crossRepo())?.consumers).toEqual([]);
    // …and once told, it reloads and recomputes: R11 opens for lane A without a new lane update.
    await h.core.surfaceChanged();
    expect((await h.core.crossRepo())?.consumers.map((c) => c.displayName)).toEqual(["acme/web"]);
    expect(r11()).toBe(1);
    expect(ws.inbox.some((m) => m.type === "delta" && JSON.stringify(m).includes("repo:web"))).toBe(true);
  });

  it("keeps the last surface through a database outage and asks again only after a minute", async () => {
    const db = d1(h.db);
    await storeSurface(
      db,
      { id: REPO, org_id: ORG },
      {
        baseCommit: "1".padStart(40, "0"),
        baseCommittedAt: "2026-12-01T00:00:00.000Z",
        hashed: false,
        produces: [{ name: "@acme/auth", language: "ts", symbols: [] }],
        consumes: [],
      },
    );
    const ws = h.connect("ana", "t-ana");
    await h.send(ws, hello("mac-ana")); // the room learns its repository
    const before = await h.core.crossRepo();
    expect(before?.produces.map((p) => p.name)).toEqual(["@acme/auth"]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 11 * 60_000); // past the 10-minute cache
    h.breakDb(true);
    const q0 = h.queries();
    expect(await h.core.crossRepo()).toEqual(before); // the last value, not null
    const q1 = h.queries();
    expect(await h.core.crossRepo()).toEqual(before);
    expect(h.queries()).toBe(q1); // no new attempt within the minute
    expect(q1).toBeGreaterThan(q0);
    vi.setSystemTime(Date.now() + 61_000);
    h.breakDb(false);
    expect(await h.core.crossRepo()).toEqual(before); // asked again, and the database answered
    expect(h.queries()).toBeGreaterThan(q1);
  });
});
