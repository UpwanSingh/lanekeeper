import type { ClientMessage, SymbolChange, SyncedChangeSet, SyncedLane } from "@lanekeeper/protocol";
import { DEFAULT_CONFIG } from "@lanekeeper/protocol";
import { rulesConfigFrom } from "@lanekeeper/rules";
import { describe, expect, it } from "vitest";
import {
  FORGET_AFTER_MS,
  MAX_CHANGE_SET_BYTES,
  MAX_CLAIMS,
  MAX_CLAIMS_PER_LANE,
  MAX_CLASHES,
  MAX_CLASHES_PER_PAIR,
  MAX_LANES,
  MAX_MACHINES_PER_USER,
  MAX_ROOM_BYTES,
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
const claim = (laneId: string, glob: string): ClientMessage => ({
  id: id(),
  type: "claim_create",
  laneId,
  target: { type: "path", glob },
  intent: "work",
  mode: "soft",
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

  it("refuses a change set over MAX_CHANGE_SET_BYTES and keeps the room within MAX_ROOM_BYTES", () => {
    const room = new Room();
    const files = (n: number, tag: string) =>
      added(Array.from({ length: n }, (_, i) => `src/${tag}/${i}.ts`));
    apply(room, "mac-a", hello("mac-a"));
    const huge = changeSet("A", { files: files(40_000, "a") });
    expect(error(apply(room, "mac-a", update(lane("A", "mac-a"), huge)))?.message).toMatch(
      /at most 1000000 per lane/,
    );
    expect(JSON.stringify(huge).length).toBeGreaterThan(MAX_CHANGE_SET_BYTES);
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

describe("machines", () => {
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
