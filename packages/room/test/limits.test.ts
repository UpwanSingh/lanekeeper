import type { ClientMessage, SymbolChange, SyncedChangeSet, SyncedLane } from "@lanekeeper/protocol";
import { DEFAULT_CONFIG } from "@lanekeeper/protocol";
import { rulesConfigFrom } from "@lanekeeper/rules";
import { describe, expect, it } from "vitest";
import {
  FORGET_AFTER_MS,
  MAX_CHANGE_SET_BYTES,
  MAX_CLAIMS,
  MAX_CLAIMS_PER_LANE,
  MAX_CLAIMS_PER_USER,
  MAX_CLASHES,
  MAX_CLASHES_PER_PAIR,
  MAX_LANES,
  MAX_LANES_PER_USER,
  MAX_MACHINES_PER_USER,
  MAX_ROOM_BYTES,
  MAX_USER_BYTES,
  Room,
  type RoomOutput,
} from "../src/index.ts";

const T0 = "2026-02-01T10:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
const config = rulesConfigFrom(DEFAULT_CONFIG);

const lane = (id: string, machineId: string, extra: Partial<SyncedLane> = {}): SyncedLane => ({
  id,
  machineId,
  label: id,
  branch: id,
  baseRef: "origin/main",
  baseCommit: "base",
  headCommit: "head",
  owner: {},
  agents: [],
  lastActivityAt: T0,
  status: "active",
  ...extra,
});
const changeSet = (laneId: string, parts: Partial<SyncedChangeSet> = {}): SyncedChangeSet => ({
  laneId,
  baseCommit: "base",
  computedAt: T0,
  files: [],
  symbolChanges: [],
  referencesAdded: [],
  special: [],
  ...parts,
});
const added = (paths: string[]) => paths.map((path) => ({ path, status: "A" as const, hunks: [] }));

let seq = 0;
const id = () => `x${++seq}`;
const hello = (machineId: string, lanes: SyncedLane[] = []): ClientMessage => ({
  id: id(),
  type: "hello",
  protocolVersion: 1,
  machineId,
  clientVersion: "0.1.0",
  lanes,
});
const update = (l: SyncedLane, cs: SyncedChangeSet = changeSet(l.id)): ClientMessage => ({
  id: id(),
  type: "lane_update",
  lane: l,
  changeSet: cs,
});
const claim = (laneId: string, glob: string, mode: "soft" | "exclusive" = "soft"): ClientMessage => ({
  id: id(),
  type: "claim_create",
  laneId,
  target: { type: "path", glob },
  intent: "work",
  mode,
  ttlMinutes: 60,
});

function apply(room: Room, machineId: string, msg: ClientMessage, now = T0, userId = `user-${machineId}`) {
  return room.apply(msg, { machineId, userId, now, config });
}
const error = (out: RoomOutput) => out.reply.find((m) => m.type === "error");

describe("room bounds", () => {
  it("keeps at most MAX_LANES lanes", () => {
    const room = new Room();
    for (let m = 0; m < MAX_LANES / 50; m++)
      apply(
        room,
        `mac-${m}`,
        hello(
          `mac-${m}`,
          Array.from({ length: 50 }, (_, i) => lane(`L${m}-${i}`, `mac-${m}`)),
        ),
      );
    expect(room.state().lanes).toHaveLength(MAX_LANES);
    apply(room, "mac-x", hello("mac-x"));
    expect(error(apply(room, "mac-x", update(lane("extra", "mac-x"))))?.message).toMatch(/at most 200 lanes/);
    expect(error(apply(room, "mac-y", hello("mac-y", [lane("extra", "mac-y")])))?.message).toMatch(
      /at most 200 lanes/,
    );
  });

  it("trims a change set over MAX_CHANGE_SET_BYTES and keeps the room within MAX_ROOM_BYTES", () => {
    const room = new Room();
    const files = (n: number, tag: string) =>
      added(Array.from({ length: n }, (_, i) => `src/${tag}/${i}.ts`));
    apply(room, "mac-a", hello("mac-a"));
    const huge = changeSet("A", { files: files(40_000, "a") });
    const out = apply(room, "mac-a", update(lane("A", "mac-a"), huge));
    expect(error(out)).toBeUndefined();
    expect(out.reply.find((m) => m.type === "warning")?.message).toMatch(/at most 1000000 per lane/);
    expect(JSON.stringify(huge).length).toBeGreaterThan(MAX_CHANGE_SET_BYTES);
    expect(JSON.stringify(room.state().changeSets[0]).length).toBeLessThanOrEqual(MAX_CHANGE_SET_BYTES);
    let refused: string | undefined;
    for (let i = 0; i < 20 && !refused; i++) {
      const machine = `mac-${i % 5}`;
      if (i < 5) apply(room, machine, hello(machine));
      refused = error(
        apply(
          room,
          machine,
          update(lane(`L${i}`, machine), changeSet(`L${i}`, { files: files(18_000, `l${i}`) })),
        ),
      )?.message;
    }
    expect(refused).toMatch(/this room is full/);
    expect(room.bytes()).toBeLessThanOrEqual(MAX_ROOM_BYTES);
    expect(JSON.stringify(room.state()).length).toBeLessThan(MAX_ROOM_BYTES * 1.1);
  });

  it("caps claims per lane and per room", () => {
    const room = new Room();
    apply(room, "mac-a", hello("mac-a", [lane("A", "mac-a")]));
    for (let i = 0; i < MAX_CLAIMS_PER_LANE; i++)
      expect(error(apply(room, "mac-a", claim("A", `src/${i}/**`)))).toBeUndefined();
    expect(error(apply(room, "mac-a", claim("A", "src/x/**")))?.message).toMatch(/at most 20 claims/);
    const full = new Room();
    for (let m = 0; m < MAX_CLAIMS / MAX_CLAIMS_PER_LANE; m++) {
      apply(full, `m${m}`, hello(`m${m}`, [lane(`L${m}`, `m${m}`)]));
      for (let i = 0; i < MAX_CLAIMS_PER_LANE; i++) apply(full, `m${m}`, claim(`L${m}`, `src/${m}/${i}/**`));
    }
    expect(full.state().claims).toHaveLength(MAX_CLAIMS);
    apply(full, "late", hello("late", [lane("late", "late")]));
    expect(error(apply(full, "late", claim("late", "lib/**")))?.message).toMatch(
      `at most ${MAX_CLAIMS} claims`,
    );
  });

  it("bounds clashes per lane pair and per room, most severe first", () => {
    const room = new Room();
    const shared = added(Array.from({ length: 600 }, (_, i) => `f/${i}.ts`));
    for (let m = 0; m < 40; m++) {
      apply(room, `mac-${m}`, hello(`mac-${m}`));
      apply(room, `mac-${m}`, update(lane(`L${m}`, `mac-${m}`), changeSet(`L${m}`, { files: shared })));
      const pairs = new Map<string, number>();
      for (const c of room.state().clashes) pairs.set(c.lanes.join(), (pairs.get(c.lanes.join()) ?? 0) + 1);
      expect(Math.max(0, ...pairs.values())).toBeLessThanOrEqual(MAX_CLASHES_PER_PAIR);
    }
    expect(room.state().clashes).toHaveLength(MAX_CLASHES);
  });

  it("registers no machine for a refused hello", () => {
    const room = new Room();
    const lanes = Array.from({ length: 51 }, (_, i) => lane(`L${i}`, "mac-a"));
    expect(error(apply(room, "mac-a", hello("mac-a", lanes)))).toBeDefined();
    expect(room.snapshot().machines).toEqual({});
  });
});

describe("fair shares", () => {
  const FUTURE = "2099-01-01T00:00:00.000Z";
  const many = (machineId: string, n: number, extra: Partial<SyncedLane> = {}) =>
    Array.from({ length: n }, (_, i) => lane(`${machineId}-L${i}`, machineId, extra));

  it("keeps one member from filling the room with lanes dated in the future", () => {
    // The review's roomfill scenario: one member, four machine ids, 50 lanes each, dated 2099.
    const room = new Room();
    const refused: string[] = [];
    for (const m of ["m1", "m2", "m3", "m4"]) {
      const e = error(apply(room, m, hello(m, many(m, 50, { lastActivityAt: FUTURE })), T0, "mallory"));
      if (e) refused.push(e.message);
    }
    expect(room.state().lanes).toHaveLength(MAX_LANES_PER_USER);
    expect(refused).toHaveLength(3);
    expect(refused[0]).toMatch(`${MAX_LANES_PER_USER} lanes`);
    // The room keeps its own receive time, not the client's.
    expect(new Set(room.state().lanes.map((l) => l.lastActivityAt))).toEqual(new Set([T0]));
    // A teammate still gets in.
    expect(error(apply(room, "ana1", hello("ana1", [lane("ana-L", "ana1")]), T0, "ana"))).toBeUndefined();
    // Updates can't push a lane into the future either.
    apply(room, "m1", update(lane("m1-L0", "m1", { lastActivityAt: FUTURE })), at(1), "mallory");
    expect(room.state().lanes.find((l) => l.id === "m1-L0")?.lastActivityAt).toBe(at(1));
    // Thirty days later the member's lanes have left the room.
    const later = new Date(Date.parse(T0) + 30 * 24 * 60 * 60_000).toISOString();
    room.tick(later, config);
    expect(room.state().lanes.filter((l) => l.machineId.startsWith("m"))).toEqual([]);
  });

  it("keeps an older activity time a machine reports", () => {
    const room = new Room();
    apply(room, "mac-a", hello("mac-a", [lane("A", "mac-a", { lastActivityAt: at(-60) })]), T0);
    expect(room.state().lanes[0]?.lastActivityAt).toBe(at(-60));
  });

  it("caps each member's lanes across their machines", () => {
    const room = new Room();
    apply(room, "a1", hello("a1", many("a1", 30)), T0, "ana");
    const out = apply(room, "a2", hello("a2", many("a2", 30)), T0, "ana");
    expect(error(out)?.message).toMatch(`${MAX_LANES_PER_USER} lanes`);
    expect(room.snapshot().machines?.a2).toBeUndefined();
    apply(room, "a2", hello("a2", many("a2", 20)), T0, "ana");
    expect(room.state().lanes).toHaveLength(MAX_LANES_PER_USER);
    expect(error(apply(room, "a2", update(lane("a2-extra", "a2")), T0, "ana"))?.message).toMatch(
      `${MAX_LANES_PER_USER} lanes`,
    );
    // Replacing a lane the member already has is fine.
    expect(error(apply(room, "a2", update(lane("a2-L0", "a2")), T0, "ana"))).toBeUndefined();
  });

  it("caps each member's claims across their lanes", () => {
    const room = new Room();
    apply(room, "a1", hello("a1", many("a1", 2)), T0, "ana");
    for (let i = 0; i < MAX_CLAIMS_PER_USER; i++)
      expect(error(apply(room, "a1", claim(`a1-L${i % 2}`, `src/${i}/**`), T0, "ana"))).toBeUndefined();
    expect(error(apply(room, "a1", claim("a1-L1", "src/x/**"), T0, "ana"))?.message).toMatch(
      `${MAX_CLAIMS_PER_USER} claims`,
    );
    apply(room, "b1", hello("b1", [lane("B", "b1")]), T0, "bea");
    expect(error(apply(room, "b1", claim("B", "lib/**"), T0, "bea"))).toBeUndefined();
  });

  it("caps each member's bytes across their lanes", () => {
    const room = new Room();
    const big = (tag: string) =>
      changeSet(tag, { files: added(Array.from({ length: 18_000 }, (_, i) => `src/${tag}/${i}.ts`)) });
    apply(room, "a1", hello("a1"), T0, "ana");
    let refused: string | undefined;
    for (let i = 0; i < 6 && !refused; i++)
      refused = error(apply(room, "a1", update(lane(`L${i}`, "a1"), big(`L${i}`)), T0, "ana"))?.message;
    expect(refused).toMatch(`${MAX_USER_BYTES} bytes`);
    expect(room.bytes()).toBeLessThanOrEqual(MAX_USER_BYTES);
    apply(room, "b1", hello("b1"), T0, "bea");
    expect(error(apply(room, "b1", update(lane("B", "b1"), big("B")), T0, "bea"))).toBeUndefined();
  });

  it("drops a member's machines, lanes and claims when they leave", () => {
    const room = new Room();
    apply(room, "a1", hello("a1", [lane("A1", "a1")]), T0, "ana");
    apply(room, "a2", hello("a2", [lane("A2", "a2")]), T0, "ana");
    apply(room, "a1", claim("A1", "src/**"), T0, "ana");
    apply(room, "b1", hello("b1", [lane("B", "b1")]), T0, "bea");
    apply(room, "b1", update(lane("B", "b1"), changeSet("B", { files: added(["src/x.ts"]) })), T0, "bea");
    apply(room, "a2", update(lane("A2", "a2"), changeSet("A2", { files: added(["src/x.ts"]) })), T0, "ana");
    expect(room.state().clashes.length).toBeGreaterThan(0);
    expect(room.machinesOf("ana").sort()).toEqual(["a1", "a2"]);
    const out = room.removeMachines(room.machinesOf("ana"), at(1), config);
    expect(out.broadcast[0]).toMatchObject({ type: "delta", delta: { removedLanes: ["A1", "A2"] } });
    expect(out.forgottenMachines?.sort()).toEqual(["a1", "a2"]);
    expect(room.state().lanes.map((l) => l.id)).toEqual(["B"]);
    expect(room.state().claims).toEqual([]);
    expect(room.state().clashes).toEqual([]);
    expect(Object.keys(room.snapshot().machines ?? {})).toEqual(["b1"]);
    expect(room.removeMachines(["nobody"], at(2), config).broadcast).toEqual([]);
  });
});

describe("byte caps on hello and claims", () => {
  /**
   * The most files lane `laneId` can carry before the room refuses the update (a binary search; each file is about
   * 45 bytes, so afterwards the binding cap, the room's or the member's, has less than that left).
   */
  function fill(room: Room, machine: string, user: string, laneId: string): number {
    const files = (n: number) => added(Array.from({ length: n }, (_, i) => `src/${laneId}/${i}.ts`));
    const fits = (n: number) =>
      !error(
        apply(room, machine, update(lane(laneId, machine), changeSet(laneId, { files: files(n) })), T0, user),
      );
    let [lo, hi] = [0, 18_000];
    if (fits(hi)) return hi;
    fits(lo);
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (fits(mid)) lo = mid;
      else hi = mid;
    }
    fits(lo);
    return lo;
  }

  it("refuses a hello's lanes and a claim that would overfill the room", () => {
    const room = new Room();
    apply(room, "e1", hello("e1", [lane("E", "e1")]), T0, "eve");
    for (let u = 0; u < 4; u++) {
      apply(room, `m${u}`, hello(`m${u}`), T0, `user${u}`);
      for (const part of ["a", "b", "c"]) fill(room, `m${u}`, `user${u}`, `L${u}${part}`);
    }
    // Four members' shares make up the room, and eve's lane is in it too: the room's cap binds first.
    const left = MAX_ROOM_BYTES - room.bytes();
    expect(left).toBeGreaterThanOrEqual(0);
    expect(left).toBeLessThan(100);
    expect(error(apply(room, "e1", claim("E", "src/**"), T0, "eve"))?.message).toMatch(/this room is full/);
    expect(error(apply(room, "f1", hello("f1", [lane("F", "f1")]), T0, "fay"))?.message).toMatch(
      /this room is full/,
    );
    expect(room.state().claims).toEqual([]);
    expect(room.bytes()).toBeLessThanOrEqual(MAX_ROOM_BYTES);
  });

  it("refuses a hello's lanes and a claim that would put a member over their share", () => {
    const room = new Room();
    apply(room, "a1", hello("a1"), T0, "ana");
    for (const part of ["a", "b", "c"]) fill(room, "a1", "ana", `A${part}`);
    expect(room.bytes()).toBeGreaterThan(MAX_USER_BYTES - 100);
    expect(error(apply(room, "a1", claim("Aa", "src/**"), T0, "ana"))?.message).toMatch(
      `${MAX_USER_BYTES} bytes`,
    );
    // Their second machine can't bring a lane in either; another member still can.
    expect(error(apply(room, "a2", hello("a2", [lane("A2", "a2")]), T0, "ana"))?.message).toMatch(
      `${MAX_USER_BYTES} bytes`,
    );
    expect(error(apply(room, "b1", hello("b1", [lane("B", "b1")]), T0, "bea"))).toBeUndefined();
    expect(error(apply(room, "b1", claim("B", "src/**"), T0, "bea"))).toBeUndefined();
  });

  it("remembers the last 1000 claim answers for replays, forgetting the oldest", () => {
    const room = new Room();
    apply(room, "a1", hello("a1", [lane("A", "a1")]), T0, "ana");
    apply(room, "a1", claim("A", "src/**", "exclusive"), T0, "ana");
    apply(room, "b1", hello("b1", [lane("B", "b1")]), T0, "bea");
    // Each attempt on the held path is answered with the conflict, and the answer is kept for a resend.
    const tries = Array.from({ length: 1001 }, () => claim("B", "src/**", "exclusive"));
    for (const t of tries)
      expect(apply(room, "b1", t, T0, "bea").reply[0]).toMatchObject({ type: "claim_result", ok: false });
    expect(room.claimResult(tries[0]!.id)).toBeUndefined();
    expect(room.claimResult(tries[1]!.id)).toMatchObject({
      type: "claim_result",
      id: tries[1]!.id,
      ok: false,
    });
    const last = tries[1000]!;
    expect(apply(room, "b1", last, T0, "bea").reply).toEqual([room.claimResult(last.id)]);
  });
});

describe("oversized change sets", () => {
  it("stores and sends a trimmed change set in place of the old one, and warns the sender", () => {
    const room = new Room();
    apply(room, "mac-a", hello("mac-a", [lane("A", "mac-a")]));
    apply(room, "mac-b", hello("mac-b", [lane("B", "mac-b")]));
    apply(room, "mac-a", update(lane("A", "mac-a"), changeSet("A", { files: added(["old/file.ts"]) })));
    apply(room, "mac-b", update(lane("B", "mac-b"), changeSet("B", { files: added(["src/f/7.ts"]) })));
    expect(room.state().clashes).toEqual([]);
    // About 1.1 MB, mostly uses: the files fit, the detail doesn't.
    const files = added(Array.from({ length: 300 }, (_, i) => `src/f/${i}.ts`));
    const referencesAdded = Array.from({ length: 6_000 }, (_, i) => ({
      laneId: "A",
      fromSymbolId: `ts:src/use/${i}.ts#caller${i}`,
      file: `src/use/${i}.ts`,
      line: i + 1,
      targetName: `someExportedFunction${i}`,
      resolved: `ts:src/lib/${i}.ts#someExportedFunction${i}`,
      confidence: 0.9,
    }));
    const cs = changeSet("A", { files, referencesAdded });
    expect(JSON.stringify(cs).length).toBeGreaterThan(1_100_000);
    const msg = update(lane("A", "mac-a"), cs);
    const out = apply(room, "mac-a", msg);
    expect(error(out)).toBeUndefined();
    expect(out.reply).toContainEqual({
      type: "warning",
      id: msg.id,
      code: "change_set_trimmed",
      message: expect.stringMatching(/uses/),
    });
    expect(out.reply).toContainEqual({ type: "ack", id: msg.id });
    const stored = room.state().changeSets.find((c) => c.laneId === "A")!;
    expect(stored.files.map((f) => f.path)).toEqual(files.map((f) => f.path));
    expect(JSON.stringify(stored).length).toBeLessThanOrEqual(MAX_CHANGE_SET_BYTES);
    const delta = out.broadcast.find((m) => m.type === "delta");
    expect(delta?.type === "delta" && delta.delta.changeSets).toEqual([stored]);
    // Teammates see the clash the new files make.
    expect(room.state().clashes.map((c) => c.rule)).toContain("R4");
    // A replay of the same message is acknowledged once more, not re-applied.
    expect(apply(room, "mac-a", msg).reply).toEqual([{ type: "ack", id: msg.id }]);
  });
});

describe("machines", () => {
  it("replaces a member's long-unseen machine even with lanes when they are at MAX_MACHINES_PER_USER", () => {
    const room = new Room();
    for (let i = 0; i < MAX_MACHINES_PER_USER; i++)
      apply(room, `m${i}`, hello(`m${i}`, [lane(`L${i}`, `m${i}`)]), at(i), "ana");
    apply(room, "m0", claim("L0", "src/**"), at(1), "ana");
    const later = at(24 * 60);
    const out = apply(room, "m-new", hello("m-new", [lane("new", "m-new")]), later, "ana");
    expect(error(out)).toBeUndefined();
    expect(out.forgottenMachines).toEqual(["m0"]);
    expect(out.broadcast[0]).toMatchObject({ type: "delta", delta: { removedLanes: ["L0"] } });
    expect(room.state().lanes.map((l) => l.id)).not.toContain("L0");
    expect(room.state().claims).toEqual([]);
    expect(Object.keys(room.snapshot().machines ?? {})).toHaveLength(MAX_MACHINES_PER_USER);
  });

  it("replaces a user's least recently seen machine without lanes past MAX_MACHINES_PER_USER", () => {
    const room = new Room();
    for (let i = 0; i < MAX_MACHINES_PER_USER; i++) apply(room, `m${i}`, hello(`m${i}`), at(i), "ana");
    const out = apply(room, "m-new", hello("m-new"), at(30), "ana");
    expect(error(out)).toBeUndefined();
    expect(out.forgottenMachines).toEqual(["m0"]);
    expect(Object.keys(room.snapshot().machines ?? {})).toHaveLength(MAX_MACHINES_PER_USER);
    // Another user's machines are never taken.
    apply(room, "bea-1", hello("bea-1"), at(31), "bea");
    expect(room.snapshot().machines?.["bea-1"]).toBe("bea");
  });

  it("refuses messages from a machine it forgot, so its lanes can't escape the member's caps", () => {
    const room = new Room();
    // The 11th to 14th hellos each forget the user's oldest machine; those sockets keep sending.
    for (let k = 0; k < MAX_MACHINES_PER_USER + 4; k++)
      apply(room, `m${k}`, hello(`m${k}`), at(k), "mallory");
    for (const m of ["m0", "m1", "m2", "m3"]) {
      const out = apply(room, m, update(lane(`${m}-L`, m)), at(20), "mallory");
      expect(error(out)).toMatchObject({ code: "forbidden", message: expect.stringMatching(/forgotten/) });
      expect(apply(room, m, claim(`${m}-L`, "src/**"), at(20), "mallory").reply[0]).toMatchObject({
        code: "forbidden",
      });
    }
    expect(room.state().lanes).toEqual([]);
    // A registered machine is unaffected, and once the member is removed nothing of theirs is left.
    expect(error(apply(room, "m13", update(lane("m13-L", "m13")), at(20), "mallory"))).toBeUndefined();
    room.removeMachines(room.machinesOf("mallory"), at(21), config);
    expect(room.state().lanes).toEqual([]);
    // Pings and watches still get answers (the host closes such a socket, and it reconnects).
    expect(apply(room, "m0", { id: id(), type: "ping" }, at(22), "mallory").reply[0]?.type).toBe("pong");
  });

  it("never forgets a connected machine to make room for its user's next one", () => {
    const room = new Room();
    const connected = new Set<string>();
    const join = (m: string, now: string) => {
      const out = room.apply(hello(m), { machineId: m, userId: "ana", now, config, connected });
      if (!error(out)) connected.add(m);
      return out;
    };
    for (let i = 0; i < MAX_MACHINES_PER_USER; i++) join(`m${i}`, at(i));
    const refused = join("m-new", at(30));
    expect(error(refused)).toMatchObject({
      code: "rate_limited",
      message: expect.stringMatching(/connected/),
    });
    expect(room.machinesOf("ana")).toHaveLength(MAX_MACHINES_PER_USER);
    // Once one disconnects, it is the one replaced, however recently it was seen.
    connected.delete("m7");
    const out = join("m-new", at(31));
    expect(error(out)).toBeUndefined();
    expect(out.forgottenMachines).toEqual(["m7"]);
  });

  it("brings a stored lane active in the future back to the clock on the next alarm", () => {
    const future = "2099-01-01T00:00:00.000Z";
    const room = new Room({
      version: 1,
      lanes: [lane("A", "mac-a", { lastActivityAt: future })],
      changeSets: [changeSet("A")],
      claims: [],
      clashes: [],
      seen: {},
      machines: { "mac-a": "ana" },
    });
    // Due at once, not after the lane's future activity.
    expect(room.nextAlarm(T0)).toBe(T0);
    const out = room.tick(T0, config);
    expect(out.broadcast[0]).toMatchObject({
      type: "delta",
      delta: { lanes: [{ id: "A", lastActivityAt: T0, status: "active" }] },
    });
    expect(room.nextAlarm(T0)).toBe(at(15));
    room.tick(new Date(Date.parse(T0) + FORGET_AFTER_MS).toISOString(), config);
    expect(room.state().lanes).toEqual([]);
  });

  it("refuses a user's new machine when all of theirs hold lanes", () => {
    const room = new Room();
    for (let i = 0; i < MAX_MACHINES_PER_USER; i++)
      apply(room, `m${i}`, hello(`m${i}`, [lane(`L${i}`, `m${i}`)]), T0, "ana");
    const out = apply(room, "m-new", hello("m-new"), T0, "ana");
    expect(error(out)).toMatchObject({ code: "rate_limited", message: expect.stringMatching(/10 machines/) });
  });

  it("forgets lanes quiet for two weeks and then their machines", () => {
    const room = new Room();
    apply(room, "mac-a", hello("mac-a", [lane("A", "mac-a")]));
    apply(room, "mac-b", hello("mac-b"));
    expect(room.nextAlarm()).toBe(at(15));
    room.tick(at(16), config);
    room.tick(at(24 * 60 + 1), config);
    expect(room.nextAlarm()).toBe(new Date(Date.parse(T0) + FORGET_AFTER_MS).toISOString());
    const out = room.tick(new Date(Date.parse(T0) + FORGET_AFTER_MS).toISOString(), config);
    expect(out.broadcast[0]).toMatchObject({ type: "delta", delta: { removedLanes: ["A"] } });
    expect(out.forgottenMachines?.sort()).toEqual(["mac-a", "mac-b"]);
    expect(room.snapshot().machines).toEqual({});
  });

  it("remembers when each machine was last seen across a restart", () => {
    const room = new Room();
    apply(room, "mac-a", hello("mac-a"), at(5));
    apply(room, "mac-a", { id: id(), type: "ping" }, at(6));
    const restored = new Room(JSON.parse(JSON.stringify(room.snapshot())));
    expect(restored.machineRecord("mac-a").lastSeen).toBe(at(5));
  });
});

describe("incremental recompute", () => {
  it.each([5, 17, 99, 2026])(
    "leaves the room exactly as a full recompute would after every change (seed %i)",
    (seed) => {
      let s = seed;
      const pick = (n: number) => {
        // mulberry32
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) % n;
      };
      const room = new Room();
      const machines = ["m0", "m1", "m2", "m3"];
      for (const m of machines) apply(room, m, hello(m));
      const symbols = ["ts:src/a.ts#login", "ts:src/a.ts#logout", "ts:src/b.ts#Cls"];
      for (let step = 0; step < 500; step++) {
        const m = machines[pick(machines.length)]!;
        const laneId = `${m}-L${pick(3)}`;
        const labels = ["main", "auth", laneId];
        const kind = pick(10);
        let msg: ClientMessage;
        if (kind < 6) {
          const change = (sid: string): SymbolChange => ({
            laneId,
            symbolId: sid,
            kind: "function",
            changeType: pick(2) ? "signature_changed" : "body_changed",
            exported: true,
            after: { signatureHash: `s${pick(2)}`, bodyHash: `b${pick(2)}` },
          });
          msg = update(
            lane(laneId, m, { label: labels[pick(3)]!, baseRef: pick(5) ? "origin/main" : "origin/dev" }),
            changeSet(laneId, {
              files: added(["src/a.ts", "src/b.ts", "x.py"].filter(() => pick(2))),
              symbolChanges: symbols.filter(() => pick(3) === 0).map(change),
              referencesAdded: symbols
                .filter(() => pick(3) === 0)
                .map((sid) => ({
                  laneId,
                  fromSymbolId: null,
                  file: "src/use.ts",
                  line: 1,
                  targetName: sid.slice(sid.indexOf("#") + 1),
                  resolved: sid,
                  confidence: 0.9,
                })),
            }),
          );
        } else if (kind < 8) msg = claim(laneId, ["src/**", "*.py", "src/a.ts"][pick(3)]!);
        else if (kind < 9) {
          const mine = room.state().claims.filter((c) => c.laneId === laneId);
          msg = mine.length
            ? { id: id(), type: "claim_release", claimId: mine[0]!.id }
            : { id: id(), type: "lane_remove", laneId };
        } else
          msg = hello(
            m,
            room.state().lanes.filter((l) => l.machineId === m && pick(2)),
          );
        apply(room, m, msg, at(step));
        // The host's alarm: claims expire on time (a full run skips expired claims too).
        if (room.nextAlarm() !== null && room.nextAlarm()! <= at(step)) room.tick(at(step), config);
        const full = new Room(JSON.parse(JSON.stringify(room.snapshot())));
        const out = full.recompute(at(step), config);
        expect([step, msg.type, out.broadcast]).toEqual([step, msg.type, []]);
      }
    },
  );

  it("recomputes a 200-lane room for one lane's update in a few milliseconds", () => {
    const room = new Room();
    const files = (i: number) => added(Array.from({ length: 50 }, (_, f) => `src/m${i}/${f}.ts`));
    for (let m = 0; m < 20; m++) {
      apply(room, `mac-${m}`, hello(`mac-${m}`));
      for (let l = 0; l < 10; l++)
        apply(
          room,
          `mac-${m}`,
          update(lane(`L${m}-${l}`, `mac-${m}`), changeSet(`L${m}-${l}`, { files: files(m * 10 + l) })),
        );
    }
    expect(room.state().lanes).toHaveLength(200);
    const t = performance.now();
    apply(room, "mac-0", update(lane("L0-0", "mac-0"), changeSet("L0-0", { files: files(999) })));
    expect(performance.now() - t).toBeLessThan(50);
  });
});
