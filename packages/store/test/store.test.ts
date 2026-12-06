import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Claim, Clash } from "@lanekeeper/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../src/index.ts";

let dirs: string[] = [];
let stores: Store[] = [];
function open() {
  const dir = mkdtempSync(join(tmpdir(), "lk-store-"));
  dirs.push(dir);
  const store = Store.open(join(dir, "lanekeeper"));
  stores.push(store);
  return { dir, store };
}
afterEach(() => {
  // Close first: Windows can't delete a database file that is still open.
  for (const s of stores) s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  stores = [];
  dirs = [];
});

const lane = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  worktreePath: `/w/${id}`,
  label: id,
  branch: `feat/${id}`,
  baseRef: "origin/main",
  baseCommit: "b".repeat(40),
  headCommit: null,
  status: "active" as const,
  lastActivityAt: "2026-11-25T10:00:00.000Z",
  machineId: "m1",
  ...extra,
});

const clash = (id: string, extra: Partial<Clash> = {}): Clash => ({
  id,
  rule: "R2",
  severity: "high",
  confidence: 0.95,
  lanes: ["a", "b"],
  symbols: ["ts:a.ts#f"],
  files: ["a.ts"],
  summary: "s",
  detail: "d",
  suggestion: "g",
  firstSeenAt: "2026-11-25T10:00:00.000Z",
  lastSeenAt: "2026-11-25T10:00:00.000Z",
  state: "open",
  ...extra,
});

describe("Store", () => {
  it("creates a private state dir, runs migrations once and reopens", () => {
    const { dir, store } = open();
    expect(store.schemaVersion()).toBeGreaterThan(0);
    // POSIX permissions; Windows has ACLs instead.
    if (process.platform !== "win32") expect(statSync(join(dir, "lanekeeper")).mode & 0o777).toBe(0o700);
    store.setMeta("k", "v");
    store.close();
    const again = Store.open(join(dir, "lanekeeper"));
    expect(again.getMeta("k")).toBe("v");
    expect(again.getMeta("missing")).toBeNull();
    again.close();
  });

  it("upserts and lists lanes and sessions", () => {
    const { store } = open();
    store.upsertLane(lane("a"));
    store.upsertLane(lane("a", { status: "idle" }));
    store.upsertLane(lane("b"));
    expect(store.listLanes().map((l) => [l.id, l.status])).toEqual([
      ["a", "idle"],
      ["b", "active"],
    ]);
    store.upsertSession({ id: "s1", laneId: "a", kind: "claude-code", startedAt: "t1", lastSeenAt: "t1" });
    store.upsertSession({
      id: "s1",
      laneId: "a",
      kind: "claude-code",
      startedAt: "t1",
      lastSeenAt: "t2",
      intent: "fix login",
    });
    expect(store.listSessions("a")).toEqual([
      { id: "s1", laneId: "a", kind: "claude-code", startedAt: "t1", lastSeenAt: "t2", intent: "fix login" },
    ]);
    store.removeLane("b");
    expect(store.listLanes().map((l) => l.id)).toEqual(["a"]);
  });

  it("caches parses by path and content key", () => {
    const { store } = open();
    const cache = store.parseCache();
    const parsed = {
      path: "a.ts",
      lang: "ts" as const,
      tier: 1 as const,
      symbols: [],
      refs: [],
      imports: [],
      envReads: [],
      routes: [],
      facts: [],
    };
    expect(cache.get("a.ts", "k1")).toBeUndefined();
    cache.set("a.ts", "k1", parsed);
    expect(cache.get("a.ts", "k1")).toEqual(parsed);
    expect(cache.get("a.ts", "k2")).toBeUndefined();
  });

  it("bounds the parse cache, dropping the oldest entries first", () => {
    const { store } = open();
    const cache = store.parseCache();
    const parsed = (path: string) => ({
      path,
      lang: "ts" as const,
      tier: 1 as const,
      symbols: [],
      refs: [],
      imports: [],
      envReads: [],
      routes: [],
      facts: [],
    });
    for (let i = 0; i < 10; i++) cache.set(`f${i}.ts`, `k${i}`, parsed(`f${i}.ts`));
    expect(store.pruneParseCache(20)).toBe(0);
    expect(store.pruneParseCache(4)).toBe(6);
    expect(cache.get("f5.ts", "k5")).toBeUndefined();
    for (let i = 6; i < 10; i++) expect(cache.get(`f${i}.ts`, `k${i}`)).toBeDefined();
  });

  it("stores claims and lists only active ones", () => {
    const { store } = open();
    const claim = (id: string, expiresAt: string): Claim => ({
      id,
      laneId: "a",
      target: { type: "path", glob: "src/**" },
      intent: "refactor",
      mode: "soft",
      createdAt: "2026-11-25T10:00:00.000Z",
      expiresAt,
    });
    store.putClaim(claim("c1", "2026-11-25T11:00:00.000Z"));
    store.putClaim(claim("c2", "2026-11-25T09:00:00.000Z"));
    expect(store.listClaims("2026-11-25T10:30:00.000Z").map((c) => c.id)).toEqual(["c1"]);
    expect(store.releaseClaims({ id: "c1" })).toBe(1);
    expect(store.listClaims("2026-11-25T10:30:00.000Z")).toEqual([]);
    store.putClaim(claim("c3", "2026-11-25T11:00:00.000Z"));
    expect(store.releaseClaims({ laneId: "a" })).toBe(2);
  });

  it("replaces the clash set with the states the rules engine computed", () => {
    const { store } = open();
    store.replaceClashes([clash("x"), clash("y")]);
    expect(store.setClashState("x", "acknowledged")).toBe(true);
    expect(store.setClashState("nope", "acknowledged")).toBe(false);
    expect(store.getClash("x")?.state).toBe("acknowledged");
    // the daemon recomputes with `previous: store.listClashes()`, so states arrive already carried over
    store.replaceClashes([clash("x", { lastSeenAt: "later", state: "acknowledged" })]);
    expect(store.listClashes().map((c) => [c.id, c.state])).toEqual([["x", "acknowledged"]]);
    expect(store.getClash("x")?.lastSeenAt).toBe("later");
    expect(store.getClash("y")).toBeNull();
  });

  it("appends audit events to a verifiable hash chain and detects tampering", () => {
    const { dir, store } = open();
    store.appendEvent({ type: "session.start", laneId: "a", sessionId: "s1", data: { kind: "claude-code" } });
    store.appendEvent({ type: "edit.checked", laneId: "a", sessionId: "s1", data: { decision: "warn" } });
    const events = store.listEvents();
    expect(events).toHaveLength(2);
    expect(events[1]!.prevHash).toBe(events[0]!.hash);
    expect(store.verifyEvents()).toEqual({ ok: true, count: 2 });
    store.close();
    // tamper with the stored payload directly
    const raw = Store.open(join(dir, "lanekeeper"));
    raw.rawExec(`UPDATE events SET json = '{"decision":"allow"}' WHERE seq = 2`);
    expect(raw.verifyEvents()).toEqual({ ok: false, count: 2, brokenAt: 2 });
    raw.close();
  });

  it("queues sync messages in an outbox", () => {
    const { store } = open();
    store.pushOutbox({ type: "ping" });
    store.pushOutbox({ type: "lane_update" });
    const items = store.peekOutbox(10);
    expect(items.map((i) => i.message)).toEqual([{ type: "ping" }, { type: "lane_update" }]);
    store.ackOutbox(items[0]!.seq);
    expect(store.peekOutbox(10)).toHaveLength(1);
    store.clearOutbox();
    expect(store.outboxSize()).toBe(0);
  });

  it("records usage", () => {
    const { store } = open();
    store.addUsage({
      sessionId: "s1",
      model: "claude-opus-5-5",
      inputTokens: 10,
      outputTokens: 5,
      cacheRead: 1,
      cacheWrite: 2,
      costUsd: 0.01,
      at: "t",
    });
    expect(store.listUsage()).toEqual([
      {
        sessionId: "s1",
        model: "claude-opus-5-5",
        inputTokens: 10,
        outputTokens: 5,
        cacheRead: 1,
        cacheWrite: 2,
        costUsd: 0.01,
        at: "t",
      },
    ]);
  });

  it("sums spend per session, in all and since a day", () => {
    const { store } = open();
    const use = (sessionId: string, costUsd: number, at: string) =>
      store.addUsage({
        sessionId,
        model: "m",
        inputTokens: 0,
        outputTokens: 0,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd,
        at,
      });
    use("s1", 1, "2026-12-05T23:59:59.000Z");
    use("s1", 2, "2026-12-06T00:00:00.000Z");
    use("s2", 0.5, "2026-12-06T09:00:00.000Z");
    const bySession = store
      .spendBySession("2026-12-06")
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    expect(bySession).toEqual([
      { sessionId: "s1", total: 3, since: 2 },
      { sessionId: "s2", total: 0.5, since: 0.5 },
    ]);
    expect(store.spendBySession("2026-12-07").map((s) => s.since)).toEqual([0, 0]);
  });
});
