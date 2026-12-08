import type { Clash, ClientMessage, RoomState, SyncedChangeSet, SyncedLane } from "@lanekeeper/protocol";
import { applyDelta, createHasher, DEFAULT_CONFIG, type LaneChangeSet } from "@lanekeeper/protocol";
import { rulesConfigFrom } from "@lanekeeper/rules";
import { describe, expect, it } from "vitest";
import { MAX_LANES_PER_MACHINE, Room, type RoomCrossRepo, type RoomOutput } from "../src/index.ts";

const T0 = "2026-02-01T10:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
const config = rulesConfigFrom(DEFAULT_CONFIG);

function lane(id: string, machineId: string, label: string, extra: Partial<SyncedLane> = {}): SyncedLane {
  return {
    id,
    machineId,
    label,
    branch: label,
    baseRef: "origin/main",
    baseCommit: "base",
    headCommit: "head",
    owner: {},
    agents: [],
    lastActivityAt: T0,
    status: "active",
    ...extra,
  };
}

const empty = (laneId: string): SyncedChangeSet => ({
  laneId,
  baseCommit: "base",
  computedAt: T0,
  files: [],
  symbolChanges: [],
  referencesAdded: [],
  special: [],
});

/** Lane A changes login's signature; lane B adds an old-form call. */
const breaking = (laneId: string): SyncedChangeSet => ({
  ...empty(laneId),
  files: [{ path: "src/auth.ts", status: "M", hunks: [] }],
  symbolChanges: [
    {
      laneId,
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
const caller = (laneId: string): SyncedChangeSet => ({
  ...empty(laneId),
  files: [{ path: "src/report.ts", status: "A", hunks: [] }],
  referencesAdded: [
    {
      laneId,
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

let seq = 0;
const id = () => `m${++seq}`;
const hello = (machineId: string, lanes: SyncedLane[], protocolVersion = 1): ClientMessage => ({
  id: id(),
  type: "hello",
  protocolVersion,
  machineId,
  clientVersion: "0.1.0",
  lanes,
});
const update = (l: SyncedLane, cs: SyncedChangeSet): ClientMessage => ({
  id: id(),
  type: "lane_update",
  lane: l,
  changeSet: cs,
});

/** Each test machine belongs to its own user unless a test says otherwise. */
function apply(
  room: Room,
  machineId: string,
  msg: ClientMessage,
  now = T0,
  userId = `user-${machineId}`,
): RoomOutput {
  return room.apply(msg, { machineId, userId, now, config });
}

const sent = (out: RoomOutput) => [...out.reply, ...out.broadcast];
const clashesIn = (out: RoomOutput): Clash[] =>
  out.broadcast.flatMap((m) => (m.type === "delta" ? (m.delta.clashes ?? []) : []));

function twoMachines() {
  const room = new Room();
  const a = lane("A", "mac-a", "moscow");
  const b = lane("B", "mac-b", "berlin");
  apply(room, "mac-a", hello("mac-a", [a]));
  apply(room, "mac-b", hello("mac-b", [b]));
  return { room, a, b };
}

describe("Room", () => {
  it("welcomes a machine with the room state", () => {
    const room = new Room();
    const out = apply(room, "mac-a", hello("mac-a", [lane("A", "mac-a", "moscow")]));
    expect(out.reply.map((m) => m.type)).toEqual(["welcome", "room_state", "ack"]);
    const state = out.reply.find((m) => m.type === "room_state");
    expect(state?.type === "room_state" && state.state.lanes.map((l) => l.id)).toEqual(["A"]);
    expect(out.broadcast.map((m) => m.type)).toEqual(["delta"]);
  });

  it("finds clashes between lanes on different machines and broadcasts them", () => {
    const { room, a, b } = twoMachines();
    apply(room, "mac-a", update(a, breaking("A")));
    const out = apply(room, "mac-b", update(b, caller("B")));
    const [clash] = clashesIn(out);
    expect(clash).toMatchObject({ rule: "R2", severity: "high", lanes: ["A", "B"] });
    expect(clash?.summary).toContain("moscow");
    expect(out.newHighClashes.map((c) => c.rule)).toEqual(["R2"]);
    expect(room.state().clashes).toHaveLength(1);
  });

  it("resolves clashes that disappear", () => {
    const { room, a, b } = twoMachines();
    apply(room, "mac-a", update(a, breaking("A")));
    apply(room, "mac-b", update(b, caller("B")));
    const out = apply(room, "mac-b", update(b, empty("B")));
    const delta = out.broadcast.find((m) => m.type === "delta");
    expect(delta?.type === "delta" && delta.delta.resolvedClashes).toHaveLength(1);
    expect(room.state().clashes).toEqual([]);
  });

  it("applies a replayed message once and acknowledges it again", () => {
    const { room, a } = twoMachines();
    const msg = update(a, breaking("A"));
    const first = apply(room, "mac-a", msg);
    const version = room.version;
    const again = apply(room, "mac-a", msg);
    expect(first.broadcast).toHaveLength(1);
    expect(again.broadcast).toEqual([]);
    expect(again.reply).toEqual([{ type: "ack", id: msg.id }]);
    expect(room.version).toBe(version);
  });

  it("arbitrates exclusive claims across machines", () => {
    const { room } = twoMachines();
    const claim = (laneId: string, glob: string) =>
      ({
        id: id(),
        type: "claim_create",
        laneId,
        target: { type: "path", glob },
        intent: "refactor",
        mode: "exclusive",
        ttlMinutes: 30,
      }) as const;
    const mine = apply(room, "mac-a", claim("A", "src/auth/**"));
    expect(mine.reply[0]).toMatchObject({ type: "claim_result", ok: true });
    const theirs = apply(room, "mac-b", claim("B", "src/auth/session.ts"));
    expect(theirs.reply[0]).toMatchObject({
      type: "claim_result",
      ok: false,
      conflict: { laneLabel: "moscow" },
    });
    expect(room.state().claims).toHaveLength(1);
  });

  it("only lets a machine act for its own lanes", () => {
    const { room, b } = twoMachines();
    const spoof = apply(room, "mac-a", update(b, empty("B")));
    expect(spoof.reply[0]).toMatchObject({ type: "error", code: "forbidden" });
    const claimed = apply(room, "mac-a", {
      id: id(),
      type: "claim_create",
      laneId: "B",
      target: { type: "path", glob: "x/**" },
      intent: "x",
      mode: "soft",
      ttlMinutes: 5,
    });
    expect(claimed.reply[0]).toMatchObject({ type: "error", code: "forbidden" });
    const created = apply(room, "mac-b", {
      id: id(),
      type: "claim_create",
      laneId: "B",
      target: { type: "path", glob: "x/**" },
      intent: "x",
      mode: "soft",
      ttlMinutes: 5,
    });
    const claimId = created.reply[0]?.type === "claim_result" ? created.reply[0].claim?.id : undefined;
    const release = apply(room, "mac-a", { id: id(), type: "claim_release", claimId: claimId! });
    expect(release.reply[0]).toMatchObject({ type: "error", code: "forbidden" });
    expect(
      apply(room, "mac-b", { id: id(), type: "claim_release", claimId: claimId! }).broadcast[0],
    ).toMatchObject({
      type: "delta",
      delta: { removedClaims: [claimId] },
    });
  });

  it("acknowledges clashes for everyone", () => {
    const { room, a, b } = twoMachines();
    apply(room, "mac-a", update(a, breaking("A")));
    const [clash] = clashesIn(apply(room, "mac-b", update(b, caller("B"))));
    const out = apply(room, "mac-b", { id: id(), type: "clash_ack", clashId: clash!.id });
    expect(clashesIn(out)[0]).toMatchObject({ id: clash!.id, state: "acknowledged" });
    // Recomputing keeps the acknowledgement.
    apply(room, "mac-a", update({ ...a, lastActivityAt: at(1) }, breaking("A")), at(1));
    expect(room.state().clashes[0]?.state).toBe("acknowledged");
    expect(apply(room, "mac-b", { id: id(), type: "clash_ack", clashId: "nope" }).reply[0]).toMatchObject({
      type: "error",
      code: "not_found",
    });
  });

  it("tracks agent sessions on lanes", () => {
    const { room } = twoMachines();
    const start = apply(room, "mac-a", {
      id: id(),
      type: "session_event",
      laneId: "A",
      sessionId: "s1",
      kind: "cursor",
      event: "start",
      intent: "auth",
    });
    expect(start.broadcast[0]).toMatchObject({
      type: "delta",
      delta: { lanes: [{ id: "A", agents: [{ sessionId: "s1", kind: "cursor", intent: "auth" }] }] },
    });
    apply(
      room,
      "mac-a",
      { id: id(), type: "session_event", laneId: "A", sessionId: "s1", kind: "cursor", event: "active" },
      at(5),
    );
    apply(room, "mac-a", {
      id: id(),
      type: "session_event",
      laneId: "A",
      sessionId: "s1",
      kind: "cursor",
      event: "end",
    });
    expect(room.state().lanes.find((l) => l.id === "A")?.agents).toEqual([]);
  });

  it("expires claims and marks quiet lanes idle, then stale", () => {
    const { room } = twoMachines();
    apply(room, "mac-a", {
      id: id(),
      type: "claim_create",
      laneId: "A",
      target: { type: "path", glob: "a/**" },
      intent: "x",
      mode: "soft",
      ttlMinutes: 10,
    });
    expect(room.nextAlarm()).toBe(at(10));
    const idle = room.tick(at(16), config);
    expect(idle.broadcast[0]).toMatchObject({ type: "delta" });
    expect(room.state().claims).toEqual([]);
    expect(room.state().lanes.every((l) => l.status === "idle")).toBe(true);
    room.tick(at(24 * 60 + 1), config);
    expect(room.state().lanes.every((l) => l.status === "stale")).toBe(true);
    expect(room.tick(at(24 * 60 + 2), config).broadcast).toEqual([]);
  });

  it("drops lanes a machine no longer reports when it reconnects", () => {
    const { room } = twoMachines();
    const out = apply(room, "mac-a", hello("mac-a", []));
    expect(out.broadcast[0]).toMatchObject({ type: "delta", delta: { removedLanes: ["A"] } });
    expect(room.state().lanes.map((l) => l.id)).toEqual(["B"]);
    apply(room, "mac-b", { id: id(), type: "lane_remove", laneId: "B" });
    expect(room.state().lanes).toEqual([]);
  });

  it("refuses unsupported protocol versions and messages before hello", () => {
    const room = new Room();
    expect(apply(room, "mac-a", hello("mac-a", [], 99)).reply[0]).toMatchObject({
      type: "error",
      code: "unsupported_version",
    });
    expect(apply(room, "mac-z", { id: id(), type: "ping" }).reply).toEqual([
      { type: "pong", id: expect.any(String) },
    ]);
  });

  it("tells lanes with the same name apart", () => {
    const room = new Room();
    apply(room, "mac-a", hello("mac-a", [lane("A", "mac-a", "main", { owner: { login: "ana" } })]));
    apply(room, "mac-b", hello("mac-b", [lane("B", "mac-b", "main")]));
    apply(room, "mac-a", update(lane("A", "mac-a", "main", { owner: { login: "ana" } }), breaking("A")));
    const [clash] = clashesIn(apply(room, "mac-b", update(lane("B", "mac-b", "main"), caller("B"))));
    expect(clash?.summary).toMatch(/main \(ana\)/);
    expect(clash?.summary).toMatch(/main \(mac-b\)/);
  });

  it("survives a snapshot and restore", () => {
    const { room, a, b } = twoMachines();
    apply(room, "mac-a", update(a, breaking("A")));
    apply(room, "mac-b", update(b, caller("B")));
    const restored = new Room(JSON.parse(JSON.stringify(room.snapshot())));
    expect(restored.state()).toEqual(room.state());
    expect(restored.version).toBe(room.version);
    const resolved = apply(restored, "mac-b", update(b, empty("B")));
    expect(sent(resolved).some((m) => m.type === "delta" && m.delta.resolvedClashes?.length === 1)).toBe(
      true,
    );
  });

  it("renews claims, rejects a change set for another lane, and schedules alarms for idle lanes", () => {
    const { room, a } = twoMachines();
    const created = apply(room, "mac-a", {
      id: id(),
      type: "claim_create",
      laneId: "A",
      target: { type: "path", glob: "a/**" },
      intent: "x",
      mode: "soft",
      ttlMinutes: 10,
    });
    const claimId = created.reply[0]?.type === "claim_result" ? created.reply[0].claim!.id : "";
    const renewed = apply(room, "mac-a", { id: id(), type: "claim_renew", claimId, ttlMinutes: 60 }, at(5));
    expect(renewed.broadcast[0]).toMatchObject({
      type: "delta",
      delta: { claims: [{ id: claimId, expiresAt: at(65) }] },
    });
    expect(
      apply(room, "mac-a", { id: id(), type: "claim_renew", claimId: "nope", ttlMinutes: 5 }).reply[0],
    ).toMatchObject({ code: "not_found" });
    const wrong = apply(room, "mac-a", update(a, empty("B")));
    expect(wrong.reply[0]).toMatchObject({ type: "error", code: "bad_message" });
    expect(apply(room, "mac-a", { id: id(), type: "lane_remove", laneId: "nope" }).reply[0]).toMatchObject({
      code: "not_found",
    });
    expect(
      apply(room, "mac-a", {
        id: id(),
        type: "session_event",
        laneId: "nope",
        sessionId: "s",
        kind: "codex",
        event: "start",
      }).reply[0],
    ).toMatchObject({ code: "not_found" });
    expect(
      apply(room, "mac-a", {
        id: id(),
        type: "claim_create",
        laneId: "nope",
        target: { type: "path", glob: "a" },
        intent: "x",
        mode: "soft",
        ttlMinutes: 5,
      }).reply[0],
    ).toMatchObject({ code: "not_found" });
    expect(apply(room, "mac-b", { id: id(), type: "lane_remove", laneId: "A" }).reply[0]).toMatchObject({
      code: "forbidden",
    });
    expect(
      apply(room, "mac-b", {
        id: id(),
        type: "session_event",
        laneId: "A",
        sessionId: "s",
        kind: "codex",
        event: "start",
      }).reply[0],
    ).toMatchObject({ code: "forbidden" });
    room.tick(at(70), config);
    expect(room.state().lanes.every((l) => l.status === "idle")).toBe(true);
    expect(room.nextAlarm()).toBe(at(24 * 60));
    expect(new Room().nextAlarm()).toBeNull();
  });

  it("keeps a session's intent, leaves merged lanes alone, and bounds replay memory", () => {
    const room = new Room();
    apply(
      room,
      "mac-a",
      hello("mac-a", [lane("A", "mac-a", "moscow"), lane("M", "mac-a", "old", { status: "merged" })]),
    );
    apply(room, "mac-a", {
      id: id(),
      type: "session_event",
      laneId: "A",
      sessionId: "s1",
      kind: "claude-code",
      event: "start",
      intent: "auth",
    });
    apply(room, "mac-a", {
      id: id(),
      type: "session_event",
      laneId: "A",
      sessionId: "s1",
      kind: "claude-code",
      event: "active",
    });
    expect(room.state().lanes.find((l) => l.id === "A")?.agents).toEqual([
      { sessionId: "s1", kind: "claude-code", intent: "auth" },
    ]);
    room.tick(at(24 * 60 * 2), config);
    expect(room.state().lanes.find((l) => l.id === "M")?.status).toBe("merged");
    const first = {
      id: "first",
      type: "session_event",
      laneId: "A",
      sessionId: "s2",
      kind: "codex",
      event: "active",
    } as const;
    apply(room, "mac-a", first);
    for (let i = 0; i < 500; i++) apply(room, "mac-a", { ...first, id: `n${i}` });
    // The oldest id was forgotten, so a very late replay is applied again (harmless: events are idempotent).
    expect(apply(room, "mac-a", first).reply).toEqual([{ type: "ack", id: "first" }]);
    expect(room.snapshot().seen["mac-a"]).toHaveLength(500);
  });

  it("lets a client rebuild the room from the broadcast deltas", () => {
    const room = new Room();
    let mirror: RoomState = { lanes: [], changeSets: [], claims: [], clashes: [] };
    const follow = (out: RoomOutput) => {
      for (const m of out.broadcast) if (m.type === "delta") mirror = applyDelta(mirror, m.delta);
    };
    const a = lane("A", "mac-a", "moscow");
    const b = lane("B", "mac-b", "berlin");
    follow(apply(room, "mac-a", hello("mac-a", [a])));
    follow(apply(room, "mac-b", hello("mac-b", [b])));
    follow(apply(room, "mac-a", update(a, breaking("A"))));
    follow(apply(room, "mac-b", update(b, caller("B"))));
    follow(
      apply(room, "mac-b", {
        id: id(),
        type: "claim_create",
        laneId: "B",
        target: { type: "path", glob: "b/**" },
        intent: "x",
        mode: "soft",
        ttlMinutes: 5,
      }),
    );
    follow(
      apply(room, "mac-a", {
        id: id(),
        type: "session_event",
        laneId: "A",
        sessionId: "s",
        kind: "codex",
        event: "start",
      }),
    );
    follow(apply(room, "mac-b", { id: id(), type: "lane_remove", laneId: "B" }));
    follow(room.tick(at(20), config));
    const sorted = (st: RoomState) =>
      JSON.stringify(
        Object.fromEntries(
          Object.entries(st).map(([k, v]) => [
            k,
            [...v].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))),
          ]),
        ),
      );
    expect(sorted(mirror)).toBe(sorted(room.state()));
  });

  it("binds a machine id to the user who first used it", () => {
    const { room } = twoMachines();
    // Someone else says hello as mac-a to drop its lanes: refused, nothing changes.
    const spoof = apply(room, "mac-a", hello("mac-a", []), T0, "mallory");
    expect(spoof.reply[0]).toMatchObject({ type: "error", code: "forbidden" });
    expect(
      room
        .state()
        .lanes.map((l) => l.id)
        .sort(),
    ).toEqual(["A", "B"]);
    // A hello can't take over another machine's lane id either.
    apply(room, "mac-z", hello("mac-z", [lane("A", "mac-z", "evil")]), T0, "zed");
    expect(room.state().lanes.find((l) => l.id === "A")?.machineId).toBe("mac-a");
    expect(room.snapshot().machines).toMatchObject({ "mac-a": "user-mac-a", "mac-z": "zed" });
  });

  it("answers a replayed claim with the original result", () => {
    const { room } = twoMachines();
    apply(room, "mac-a", {
      id: id(),
      type: "claim_create",
      laneId: "A",
      target: { type: "path", glob: "src/**" },
      intent: "x",
      mode: "exclusive",
      ttlMinutes: 30,
    });
    const msg = {
      id: id(),
      type: "claim_create",
      laneId: "B",
      target: { type: "path", glob: "src/a.ts" },
      intent: "y",
      mode: "exclusive",
      ttlMinutes: 30,
    } as const;
    const first = apply(room, "mac-b", msg);
    const replay = apply(room, "mac-b", msg);
    expect(first.reply[0]).toMatchObject({ type: "claim_result", ok: false });
    expect(replay.reply).toEqual(first.reply);
  });

  it("only lets a lane's machine acknowledge its clashes", () => {
    const { room, a, b } = twoMachines();
    apply(room, "mac-a", update(a, breaking("A")));
    const [clash] = clashesIn(apply(room, "mac-b", update(b, caller("B"))));
    apply(room, "mac-c", hello("mac-c", []));
    expect(apply(room, "mac-c", { id: id(), type: "clash_ack", clashId: clash!.id }).reply[0]).toMatchObject({
      code: "forbidden",
    });
  });

  it("caps lanes per machine", () => {
    const room = new Room();
    const many = Array.from({ length: MAX_LANES_PER_MACHINE + 1 }, (_, i) => lane(`L${i}`, "mac-a", `l${i}`));
    expect(apply(room, "mac-a", hello("mac-a", many)).reply[0]).toMatchObject({ code: "bad_message" });
    apply(room, "mac-a", hello("mac-a", many.slice(0, MAX_LANES_PER_MACHINE)));
    const extra = many[MAX_LANES_PER_MACHINE]!;
    expect(apply(room, "mac-a", update(extra, empty(extra.id))).reply[0]).toMatchObject({
      code: "bad_message",
    });
  });

  it("lets an observer watch without joining", () => {
    const { room } = twoMachines();
    const version = room.version;
    const out = room.apply({ id: "w1", type: "watch" }, { machineId: "", userId: "viewer", now: T0, config });
    expect(out.reply.map((m) => m.type)).toEqual(["welcome", "room_state"]);
    expect(out.broadcast).toEqual([]);
    expect(room.version).toBe(version);
  });

  it("finds clashes between hashed lanes, and compares lanes only with lanes synced the same way", () => {
    const team = createHasher("0f".repeat(32));
    const other = createHasher("1e".repeat(32));
    const hashed = (h: typeof team, cs: SyncedChangeSet) =>
      h.changeSet(cs as LaneChangeSet) as SyncedChangeSet;
    const room = new Room();
    const a = lane("A", "mac-a", team.token("moscow"), { keyFingerprint: team.fingerprint });
    const b = lane("B", "mac-b", team.token("berlin"), { keyFingerprint: team.fingerprint });
    apply(room, "mac-a", hello("mac-a", [a]));
    apply(room, "mac-b", hello("mac-b", [b]));
    apply(room, "mac-a", update(a, hashed(team, breaking("A"))));
    const [r2] = clashesIn(apply(room, "mac-b", update(b, hashed(team, caller("B")))));
    expect(r2).toMatchObject({ rule: "R2", lanes: ["A", "B"] });
    expect(JSON.stringify(room.state())).not.toMatch(/login|auth|report|moscow|berlin/);

    // Another key, or plain names: nobody is turned away or evicted, but lanes are compared only within a key.
    const c = lane("C", "mac-c", other.token("rome"), { keyFingerprint: other.fingerprint });
    const d = lane("D", "mac-d", "paris");
    expect(apply(room, "mac-c", hello("mac-c", [c])).reply.map((m) => m.type)).toContain("welcome");
    expect(apply(room, "mac-d", hello("mac-d", [d])).reply.map((m) => m.type)).toContain("welcome");
    // A wildcard-only claim overlaps anything; it must not tie lanes on different keys together.
    expect(clashesIn(apply(room, "mac-c", update(c, hashed(other, caller("C")))))).toEqual([]);
    expect(clashesIn(apply(room, "mac-d", update(d, caller("D"))))).toEqual([]);
    expect(
      room
        .state()
        .lanes.map((l) => l.id)
        .sort(),
    ).toEqual(["A", "B", "C", "D"]);
    expect(room.state().clashes.map((x) => x.lanes)).toEqual([["A", "B"]]);
  });

  it("drops a lane's change set when its machine starts syncing it another way", () => {
    const team = createHasher("0f".repeat(32));
    const room = new Room();
    const a = lane("A", "mac-a", "moscow");
    const b = lane("B", "mac-b", "berlin");
    apply(room, "mac-a", hello("mac-a", [a]));
    apply(room, "mac-b", hello("mac-b", [b]));
    apply(room, "mac-a", update(a, breaking("A")));
    apply(room, "mac-b", update(b, caller("B")));
    expect(room.state().clashes).toHaveLength(1);
    // Machine A turns hashing on: its plain change set (and the clash built on it) mustn't outlive the switch.
    const out = apply(
      room,
      "mac-a",
      hello("mac-a", [
        { ...a, label: team.token("moscow"), branch: team.token("moscow"), keyFingerprint: team.fingerprint },
      ]),
    );
    expect(out.broadcast).toEqual([
      expect.objectContaining({ delta: expect.objectContaining({ resolvedClashes: [expect.any(String)] }) }),
    ]);
    const state = room.state();
    const aside = [
      state.lanes.find((l) => l.id === "A"),
      state.changeSets.find((cs) => cs.laneId === "A"),
      state.clashes,
    ];
    expect(JSON.stringify(aside)).not.toMatch(/login|auth|moscow/);
    expect(room.state().changeSets.find((cs) => cs.laneId === "A")).toMatchObject({
      files: [],
      symbolChanges: [],
    });
  });

  it("keeps route wildcards and private members as the rules read them in hashed lanes", () => {
    const team = createHasher("0f".repeat(32));
    const room = new Room();
    const a = lane("A", "mac-a", "a", { keyFingerprint: team.fingerprint });
    const b = lane("B", "mac-b", "b", { keyFingerprint: team.fingerprint });
    apply(room, "mac-a", hello("mac-a", [a]));
    apply(room, "mac-b", hello("mac-b", [b]));
    const route = (laneId: string, path: string): SyncedChangeSet =>
      team.changeSet({
        ...empty(laneId),
        special: [{ kind: "route", file: "src/app.ts", method: "GET", path }],
      } as LaneChangeSet) as SyncedChangeSet;
    apply(room, "mac-a", update(a, route("A", "/files/*")));
    const [r9] = clashesIn(apply(room, "mac-b", update(b, route("B", "/files/:name"))));
    expect(r9).toMatchObject({ rule: "R9" });

    // Removing a private member while another lane calls a same-named unresolved `#reset`: no clash, as in plain mode.
    const removed = team.changeSet({
      ...empty("A"),
      symbolChanges: [
        {
          laneId: "A",
          symbolId: "ts:src/cart.ts#Cart.#reset",
          kind: "method",
          changeType: "removed",
          exported: false,
        },
      ],
    } as LaneChangeSet) as SyncedChangeSet;
    const call = team.changeSet({
      ...empty("B"),
      referencesAdded: [
        {
          laneId: "B",
          fromSymbolId: null,
          file: "src/x.ts",
          line: 1,
          targetName: "#reset",
          confidence: 0.9,
          usage: "call",
        },
      ],
    } as LaneChangeSet) as SyncedChangeSet;
    apply(room, "mac-a", update(a, removed));
    expect(clashesIn(apply(room, "mac-b", update(b, call))).filter((x) => x.rule === "R3")).toEqual([]);
  });

  it("scopes hashed routes by workspace package, like plain ones", () => {
    const team = createHasher("0f".repeat(32));
    const route = (laneId: string, file: string): SyncedChangeSet =>
      team.changeSet({
        ...empty(laneId),
        files: [{ path: file, status: "M", hunks: [] }],
        special: [{ kind: "route", file, method: "GET", path: "/health" }],
      } as LaneChangeSet) as SyncedChangeSet;
    const room = new Room();
    const a = lane("A", "mac-a", "a", { keyFingerprint: team.fingerprint });
    const b = lane("B", "mac-b", "b", { keyFingerprint: team.fingerprint });
    apply(room, "mac-a", hello("mac-a", [a]));
    apply(room, "mac-b", hello("mac-b", [b]));
    apply(room, "mac-a", update(a, route("A", "services/billing/src/app.ts")));
    expect(clashesIn(apply(room, "mac-b", update(b, route("B", "services/search/src/app.ts"))))).toEqual([]);
    const [dup] = clashesIn(apply(room, "mac-b", update(b, route("B", "services/billing/src/routes.ts"))));
    expect(dup).toMatchObject({ rule: "R9" });
  });

  it("drops a lane's claims on a key switch, arbitrates claims within a key, and counts lanes without changes", () => {
    const team = createHasher("0f".repeat(32));
    const claim = (laneId: string, glob: string) =>
      ({
        id: id(),
        type: "claim_create",
        laneId,
        target: { type: "path", glob },
        intent: "rewrite acme billing",
        mode: "exclusive",
        ttlMinutes: 60,
      }) as const;
    const room = new Room();
    const a = lane("A", "mac-a", "moscow");
    const b = lane("B", "mac-b", "berlin");
    apply(room, "mac-a", hello("mac-a", [a]));
    apply(room, "mac-b", hello("mac-b", [b]));
    expect(apply(room, "mac-a", claim("A", "src/secret-billing/**")).reply[0]).toMatchObject({ ok: true });
    // A turns hashing on: its plain claim leaves the room with its change set.
    const hashedA = {
      ...a,
      label: team.token("moscow"),
      branch: team.token("moscow"),
      keyFingerprint: team.fingerprint,
    };
    const out = apply(room, "mac-a", hello("mac-a", [hashedA]));
    expect(out.broadcast).toEqual([
      expect.objectContaining({ delta: expect.objectContaining({ removedClaims: [expect.any(String)] }) }),
    ]);
    expect(JSON.stringify(room.state().claims)).not.toContain("secret-billing");
    // A wildcard-only claim on a plain lane doesn't refuse a claim on a hashed lane (nor the reverse).
    expect(apply(room, "mac-b", claim("B", "**")).reply[0]).toMatchObject({ ok: true });
    expect(apply(room, "mac-a", claim("A", `${team.token("src")}/**`)).reply[0]).toMatchObject({ ok: true });

    // A lane known only from its hello still has its claims checked against other lanes' edits (R5).
    const fresh = new Room();
    const c = lane("C", "mac-c", "rome");
    apply(fresh, "mac-b", hello("mac-b", [b]));
    apply(fresh, "mac-c", hello("mac-c", [c]));
    expect(apply(fresh, "mac-c", claim("C", "src/report.ts")).reply[0]).toMatchObject({ ok: true });
    expect(clashesIn(apply(fresh, "mac-b", update(b, caller("B")))).map((x) => x.rule)).toContain("R5");
  });
});

describe("clashes across repositories (R11, ADR 0037)", () => {
  const LOGIN = "ts:src/auth.ts#login";
  const crossRepo = (hashed = false): RoomCrossRepo => ({
    hashed,
    produces: [
      {
        name: "@acme/auth",
        language: "ts",
        symbols: [{ name: "login", id: LOGIN, kind: "function", entry: ".", arity: { min: 1, max: 1 } }],
      },
    ],
    consumers: [
      {
        repoId: "r-web",
        displayName: "acme/web",
        baseCommittedAt: "2026-12-03T09:00:00.000Z",
        uses: [
          {
            package: "@acme/auth",
            entry: ".",
            symbol: "login",
            usage: "call",
            argCounts: { min: 1, max: 1 },
            count: 3,
            paths: ["src/a.ts"],
          },
        ],
      },
    ],
  });
  const withCross = (room: Room, machineId: string, msg: ClientMessage, cross?: RoomCrossRepo, now = T0) =>
    room.apply(msg, {
      machineId,
      userId: `user-${machineId}`,
      now,
      config,
      ...(cross ? { crossRepo: cross } : {}),
    });
  const r11 = (room: Room) => room.state().clashes.filter((c) => c.rule === "R11");

  it("opens R11 when a lane breaks a public symbol another repository uses, its second lane being that repository", () => {
    const room = new Room();
    const a = lane("A", "mac-a", "moscow");
    withCross(room, "mac-a", hello("mac-a", [a]), crossRepo());
    const out = withCross(room, "mac-a", update(a, breaking("A")), crossRepo());
    const opened = clashesIn(out).filter((c) => c.rule === "R11");
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ severity: "high", lanes: ["A", "repo:r-web"], symbols: [LOGIN] });
    expect(opened[0]!.summary).toContain("acme/web");
    // The lane's owner can acknowledge it, although "repo:r-web" isn't a lane of the room.
    const ack = apply(room, "mac-a", { id: id(), type: "clash_ack", clashId: opened[0]!.id });
    expect(clashesIn(ack)[0]).toMatchObject({ state: "acknowledged" });
  });

  it("keeps R11 when the host has no surface for a message, and drops it when the lane leaves", () => {
    const room = new Room();
    const a = lane("A", "mac-a", "moscow");
    const b = lane("B", "mac-b", "berlin");
    withCross(room, "mac-a", hello("mac-a", [a]), crossRepo());
    withCross(room, "mac-a", update(a, breaking("A")), crossRepo());
    // Another machine's update arrives while the host couldn't load the surface: A's R11 stays.
    withCross(room, "mac-b", hello("mac-b", [b]));
    withCross(room, "mac-b", update(b, empty("B")));
    expect(r11(room).map((c) => c.lanes[0])).toEqual(["A"]);
    // Even without a surface, a lane that leaves takes its R11 with it.
    withCross(room, "mac-a", { id: id(), type: "lane_remove", laneId: "A" });
    expect(r11(room)).toEqual([]);
  });

  it("compares only lanes synced the way the surfaces are: plain with plain, hashed with hashed", () => {
    const room = new Room();
    const hasher = createHasher("ab".repeat(32));
    const plain = lane("P", "mac-p", "plain");
    const hashed = lane("H", "mac-h", "hashed", { keyFingerprint: hasher.fingerprint });
    withCross(room, "mac-p", hello("mac-p", [plain]), crossRepo(true));
    withCross(room, "mac-p", update(plain, breaking("P")), crossRepo(true));
    expect(r11(room)).toEqual([]);
    withCross(room, "mac-h", hello("mac-h", [hashed]), crossRepo(true));
    withCross(room, "mac-h", update(hashed, breaking("H")), crossRepo(true));
    expect(r11(room).map((c) => c.lanes[0])).toEqual(["H"]);
  });

  it("recomputes every lane against new consumers, opening and closing R11 without a lane update", () => {
    const room = new Room();
    const a = lane("A", "mac-a", "moscow");
    withCross(room, "mac-a", hello("mac-a", [a]));
    withCross(room, "mac-a", update(a, breaking("A")));
    expect(r11(room)).toEqual([]);
    // The org's consumers arrive (another repository uploaded its surface): R11 opens.
    const opened = room.recompute(at(1), config, crossRepo());
    expect(clashesIn(opened).map((c) => c.rule)).toContain("R11");
    // That repository stops importing it: R11 closes.
    const closed = room.recompute(at(2), config, { ...crossRepo(), consumers: [] });
    const resolved = closed.broadcast.flatMap((m) =>
      m.type === "delta" ? (m.delta.resolvedClashes ?? []) : [],
    );
    expect(resolved).toHaveLength(1);
    expect(r11(room)).toEqual([]);
  });
});
