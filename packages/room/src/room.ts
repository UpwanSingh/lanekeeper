// One repository's team room (PLAN.md §18): the lanes of every connected machine, their change sets, claims
// and the clashes between them. Pure and synchronous: the host (a Durable Object, the self-hosted server, a
// test) feeds it validated client messages and alarm ticks, persists its snapshot, and delivers its output.
import {
  type Claim,
  type Clash,
  type ClientMessage,
  clashId,
  type Delta,
  type LaneChangeSet,
  MAX_CHANGE_SET_BYTES,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  type RoomState,
  SEVERITY_RANK,
  type ServerMessage,
  type SyncedChangeSet,
  type SyncedLane,
  shrinkChangeSet,
  syncClaimId,
} from "@lanekeeper/protocol";
import {
  type CrossRepoSurface,
  claimTargetsOverlap,
  crossRepoClashes,
  detectClashes,
  type RulesConfig,
} from "@lanekeeper/rules";

export { MAX_CHANGE_SET_BYTES } from "@lanekeeper/protocol";

/** A lane with no update for this long is idle, then stale (PLAN.md §18). */
export const IDLE_AFTER_MS = 15 * 60_000;
export const STALE_AFTER_MS = 24 * 60 * 60_000;
/** A lane quiet this long leaves the room, and a machine without lanes unseen this long is forgotten. */
export const FORGET_AFTER_MS = 14 * 24 * 60 * 60_000;
/** Message ids remembered per machine for replay de-duplication. */
const SEEN_PER_MACHINE = 500;
/**
 * Bounds on what one room holds (ADR 0025): the room lives in one Durable Object (128 MB, one thread), is loaded
 * whole and sent whole to every machine that says hello, and recomputes clashes on every change.
 */
export const MAX_MACHINES = 200;
export const MAX_MACHINES_PER_USER = 10;
export const MAX_LANES_PER_MACHINE = 50;
export const MAX_LANES = 200;
export const MAX_CLAIMS_PER_LANE = 20;
export const MAX_CLAIMS = 100;
/**
 * Serialized size of every lane, change set and claim together (one change set is trimmed to
 * MAX_CHANGE_SET_BYTES, from @lanekeeper/protocol, rather than refused).
 */
export const MAX_ROOM_BYTES = 10_000_000;
/** What one member's machines may hold together: a quarter of the room, so no member can fill it alone. */
export const MAX_LANES_PER_USER = 50;
export const MAX_CLAIMS_PER_USER = 25;
export const MAX_USER_BYTES = MAX_ROOM_BYTES / 4;
/** Clashes the room keeps (most severe first), each rule's per lane pair, and the uses or files one lists. */
export const MAX_CLASHES = 500;
export const MAX_CLASHES_PER_PAIR = 20;
const MAX_LISTED = 20;
/** A machine seen this recently is never forgotten to make room for another (save its own user's without lanes). */
const EVICT_UNSEEN_MS = 60 * 60_000;
/** Claim answers remembered so a replayed claim_create gets the same answer. */
const CLAIM_RESULTS = 1000;

export interface RoomContext {
  /** The machine the message came from, as the socket said hello. */
  machineId: string;
  /** The signed-in user behind the socket (authenticated by the host); a machine id belongs to one user. */
  userId: string;
  now: string;
  config: RulesConfig;
  /**
   * Machines with an open socket in the room, as the host knows them: never forgotten to make room for another
   * machine, so connected machines can't evict each other by reconnecting.
   */
  connected?: ReadonlySet<string>;
  /**
   * This repository's surface and the org's consumers of it (ADR 0037), from the host. With it, lanes are also checked
   * against other repositories (R11); without it, the room keeps the R11 clashes it has.
   */
  crossRepo?: RoomCrossRepo;
}

/** The cross-repository input for R11: whether the surfaces are hashed, so only lanes synced the same way compare. */
export interface RoomCrossRepo extends CrossRepoSurface {
  hashed: boolean;
}

export interface RoomOutput {
  /** Messages for the sender only. */
  reply: ServerMessage[];
  /** Messages for every connected machine, the sender included. */
  broadcast: ServerMessage[];
  /** High-severity clashes that just opened (for notifications). */
  newHighClashes: Clash[];
  /** Machines the room forgot (offline without lanes, or replaced by their user's newer machine). */
  forgottenMachines?: string[];
}

/** Everything the room needs to resume after a restart; plain JSON. */
export interface RoomSnapshot {
  version: number;
  lanes: SyncedLane[];
  changeSets: SyncedChangeSet[];
  claims: Claim[];
  clashes: Clash[];
  /** Recently applied message ids, per machine. */
  seen: Record<string, string[]>;
  /** Machine id → the user it belongs to. */
  machines?: Record<string, string>;
  /** claim_create message id → the claim_result sent for it. */
  claimResults?: Record<string, ServerMessage>;
  /** Machine id → when it last sent a message. */
  machineSeen?: Record<string, string>;
}

const sizes = new WeakMap<object, number>();

/** Serialized size of a stored value (computed once per object: the room replaces values, never mutates them). */
function sizeOf(value: object): number {
  let n = sizes.get(value);
  if (n === undefined) {
    n = JSON.stringify(value).length;
    sizes.set(value, n);
  }
  return n;
}

const NONE: RoomOutput = { reply: [], broadcast: [], newHighClashes: [] };

function refuse(
  id: string,
  code: "forbidden" | "not_found" | "bad_message" | "rate_limited",
  message: string,
): RoomOutput {
  return { ...NONE, reply: [{ type: "error", id, code, message }] };
}

/** The refusal for a member over their share of the room. */
function tooMany(what: string): string {
  return `one member's machines may hold at most ${what} in this room; remove some first`;
}

/** A lane as the room keeps it: active no later than the room received it (a client's clock can't keep it alive). */
function received(lane: SyncedLane, now: string): SyncedLane {
  return Date.parse(lane.lastActivityAt) > Date.parse(now) ? { ...lane, lastActivityAt: now } : lane;
}

export class Room {
  version: number;
  private readonly lanes = new Map<string, SyncedLane>();
  private readonly changeSets = new Map<string, SyncedChangeSet>();
  private readonly claims = new Map<string, Claim>();
  private clashes = new Map<string, Clash>();
  private readonly seen = new Map<string, string[]>();
  private readonly machines = new Map<string, string>();
  private readonly machineSeen = new Map<string, string>();
  private readonly claimResults = new Map<string, ServerMessage>();
  /** Lane labels as of the last clash recompute (a label change rewrites that lane's clash messages). */
  private labels = new Map<string, string>();
  /** Lane keys (keyOf) as of the last clash recompute. */
  private keys = new Map<string, string>();

  constructor(snapshot?: RoomSnapshot) {
    this.version = snapshot?.version ?? 0;
    for (const l of snapshot?.lanes ?? []) this.lanes.set(l.id, l);
    for (const c of snapshot?.changeSets ?? []) this.changeSets.set(c.laneId, c);
    for (const c of snapshot?.claims ?? []) this.claims.set(c.id, c);
    for (const c of snapshot?.clashes ?? []) this.clashes.set(c.id, c);
    for (const [m, ids] of Object.entries(snapshot?.seen ?? {})) this.seen.set(m, ids);
    for (const [m, u] of Object.entries(snapshot?.machines ?? {})) this.machines.set(m, u);
    for (const [m, at] of Object.entries(snapshot?.machineSeen ?? {})) this.machineSeen.set(m, at);
    for (const [id, r] of Object.entries(snapshot?.claimResults ?? {})) this.claimResults.set(id, r);
    this.labels = this.currentLabels();
    this.keys = new Map([...this.lanes.values()].map((l) => [l.id, keyOf(l)]));
  }

  snapshot(): RoomSnapshot {
    return {
      ...this.state(),
      version: this.version,
      seen: Object.fromEntries(this.seen),
      machines: Object.fromEntries(this.machines),
      machineSeen: Object.fromEntries(this.machineSeen),
      claimResults: Object.fromEntries(this.claimResults),
    };
  }

  /** What the host persists after a message from `machineId` besides the delta: its seen ids, owner, last message. */
  machineRecord(machineId: string): {
    seen: string[];
    userId: string | undefined;
    lastSeen: string | undefined;
  } {
    return {
      seen: this.seen.get(machineId) ?? [],
      userId: this.machines.get(machineId),
      lastSeen: this.machineSeen.get(machineId),
    };
  }

  /** Serialized size of every lane, change set and claim (bounded by MAX_ROOM_BYTES). */
  bytes(): number {
    let n = 0;
    for (const map of [this.lanes, this.changeSets, this.claims] as Map<string, object>[])
      for (const v of map.values()) n += sizeOf(v);
    return n;
  }

  /**
   * Recomputes every clash from scratch (the room normally recomputes only what a change touches); returns the
   * broadcast of whatever differs, which is nothing when the incremental results were right.
   */
  recompute(now: string, config: RulesConfig, crossRepo?: RoomCrossRepo): RoomOutput {
    return this.changed({}, { now, config, ...(crossRepo ? { crossRepo } : {}) }, new Set(this.lanes.keys()));
  }

  /** The remembered answer to a claim_create, for persistence. */
  claimResult(messageId: string): ServerMessage | undefined {
    return this.claimResults.get(messageId);
  }

  state(): RoomState {
    return {
      lanes: [...this.lanes.values()],
      changeSets: [...this.changeSets.values()],
      claims: [...this.claims.values()],
      clashes: [...this.clashes.values()],
    };
  }

  /**
   * When the host should call tick() next: the earliest claim expiry or lane status change, or `now` when a lane
   * is active later than `now` (stored before the room clamped activity times; tick() clamps it).
   */
  nextAlarm(now?: string): string | null {
    const times: number[] = [...this.claims.values()].map((c) => Date.parse(c.expiresAt));
    for (const l of this.lanes.values()) {
      const t = Date.parse(l.lastActivityAt);
      if (now !== undefined && t > Date.parse(now)) return now;
      if (l.status === "active") times.push(t + IDLE_AFTER_MS);
      else if (l.status === "idle") times.push(t + STALE_AFTER_MS);
      else times.push(t + FORGET_AFTER_MS);
    }
    const valid = times.filter((t) => Number.isFinite(t));
    return valid.length ? new Date(Math.min(...valid)).toISOString() : null;
  }

  apply(msg: ClientMessage, ctx: RoomContext): RoomOutput {
    if (msg.type === "ping") return { ...NONE, reply: [{ type: "pong", id: msg.id }] };
    if (msg.type === "watch")
      return {
        ...NONE,
        reply: [
          { type: "welcome", roomVersion: this.version, serverTime: ctx.now },
          { type: "room_state", version: this.version, state: this.state() },
        ],
      };
    const machineId = msg.type === "hello" ? msg.machineId : ctx.machineId;
    const owner = this.machines.get(machineId);
    if (owner && owner !== ctx.userId)
      return refuse(msg.id, "forbidden", `machine ${machineId} belongs to another user`);
    if (msg.type === "hello") return this.hello(msg, { ...ctx, machineId });
    // A machine the room forgot (replaced by its user's newer one, or removed) speaks for nothing until it says
    // hello again: its lanes would escape the per-member caps and the removal. Acknowledging a clash is allowed
    // (the dashboard does it without a machine; it is checked against the user).
    if (!owner && msg.type !== "clash_ack")
      return refuse(msg.id, "forbidden", "this machine was forgotten; reconnect");
    if (owner) this.machineSeen.set(machineId, ctx.now);
    const seen = this.seen.get(ctx.machineId) ?? [];
    if (seen.includes(msg.id))
      return { ...NONE, reply: [this.claimResults.get(msg.id) ?? { type: "ack", id: msg.id }] };
    const out = this.handle(msg, ctx);
    const result = out.reply.find((m) => m.type === "claim_result");
    if (result) {
      this.claimResults.set(msg.id, result);
      if (this.claimResults.size > CLAIM_RESULTS)
        this.claimResults.delete(this.claimResults.keys().next().value!);
    }
    if (!out.reply.some((m) => m.type === "error")) {
      seen.push(msg.id);
      if (seen.length > SEEN_PER_MACHINE) seen.splice(0, seen.length - SEEN_PER_MACHINE);
      this.seen.set(ctx.machineId, seen);
      if (!out.reply.some((m) => m.type === "claim_result")) out.reply.push({ type: "ack", id: msg.id });
    }
    return out;
  }

  /** Alarm: expire claims, age quiet lanes, and forget long-quiet lanes and machines. */
  tick(now: string, config: RulesConfig): RoomOutput {
    const t = Date.parse(now);
    const delta: Delta = {};
    const expiredClaims = [...this.claims.values()].filter((c) => Date.parse(c.expiresAt) <= t);
    const expired = expiredClaims.map((c) => c.id);
    for (const id of expired) this.claims.delete(id);
    if (expired.length) delta.removedClaims = expired;
    // Lanes nobody touched for two weeks leave the room (a machine that still has one sends it on its next hello).
    const forgotten = [...this.lanes.values()].filter(
      (l) => t - Date.parse(l.lastActivityAt) >= FORGET_AFTER_MS,
    );
    if (forgotten.length) delta.removedLanes = forgotten.flatMap((l) => this.removeLane(l.id));
    const forgottenMachines = this.forgetMachines(t);
    const aged: SyncedLane[] = [];
    for (const l of this.lanes.values()) {
      // A lane stored active in the future (before the room clamped activity times) is active now.
      if (Date.parse(l.lastActivityAt) > t) {
        const next = received(l, now);
        this.lanes.set(l.id, next);
        aged.push(next);
        continue;
      }
      const quiet = t - Date.parse(l.lastActivityAt);
      const status = quiet >= STALE_AFTER_MS ? "stale" : quiet >= IDLE_AFTER_MS ? "idle" : l.status;
      if (status !== l.status && l.status !== "merged") {
        const next = { ...l, status };
        this.lanes.set(l.id, next);
        aged.push(next);
      }
    }
    if (aged.length) delta.lanes = aged;
    // Expired claims can close R5 clashes and forgotten lanes take theirs along, so both trigger a recompute
    // (aging alone changes no clash).
    const out =
      expired.length || forgotten.length
        ? this.changed(delta, { now, config }, new Set(forgotten.map((l) => l.id)), expiredClaims)
        : this.changed(delta);
    if (forgottenMachines.length) out.forgottenMachines = forgottenMachines;
    return out;
  }

  /** Forgets machines without lanes that sent nothing for FORGET_AFTER_MS (none recorded yet: from now on). */
  private forgetMachines(t: number): string[] {
    const withLanes = new Set([...this.lanes.values()].map((l) => l.machineId));
    const gone: string[] = [];
    for (const m of [...this.machines.keys()]) {
      const seen = this.machineSeen.get(m);
      if (seen === undefined) this.machineSeen.set(m, new Date(t).toISOString());
      else if (!withLanes.has(m) && t - Date.parse(seen) >= FORGET_AFTER_MS) {
        this.forget(m);
        gone.push(m);
      }
    }
    return gone;
  }

  private forget(machineId: string): void {
    this.machines.delete(machineId);
    this.machineSeen.delete(machineId);
    this.seen.delete(machineId);
  }

  /** The machines of `userId` the room knows. */
  machinesOf(userId: string): string[] {
    return [...this.machines].filter(([, u]) => u === userId).map(([m]) => m);
  }

  /**
   * Removes machines with their lanes and claims (the host calls it when their user left the org or their
   * credential was revoked). Returns the broadcast, nothing when none of them was in the room.
   */
  removeMachines(machineIds: Iterable<string>, now: string, config: RulesConfig): RoomOutput {
    const ids = new Set(machineIds);
    const lanes = [...this.lanes.values()].filter((l) => ids.has(l.machineId)).map((l) => l.id);
    const forgotten = [...ids].filter((m) => this.machines.has(m));
    for (const m of forgotten) this.forget(m);
    const delta: Delta = {};
    if (lanes.length) delta.removedLanes = lanes.flatMap((id) => this.removeLane(id));
    const out = lanes.length ? this.changed(delta, { now, config }, new Set(lanes)) : this.changed(delta);
    if (forgotten.length) out.forgottenMachines = forgotten;
    return out;
  }

  /**
   * The machine to forget so a new machine of `userId` fits: past MAX_MACHINES_PER_USER (or MAX_MACHINES in the
   * room), the least recently seen machine without lanes, the user's own first; a user at their cap may also
   * replace their own machine with lanes unseen for EVICT_UNSEEN_MS (an old devcontainer), whose lanes then
   * leave. Never another user's machine with lanes, and never a connected machine. Returns null when none can
   * go, undefined when there is room.
   */
  private victimFor(
    userId: string,
    now: string,
    connected: ReadonlySet<string> = new Set(),
  ): string | null | undefined {
    const mine = this.machinesOf(userId);
    const atCap = mine.length >= MAX_MACHINES_PER_USER;
    if (!atCap && this.machines.size < MAX_MACHINES) return undefined;
    const withLanes = new Set([...this.lanes.values()].map((l) => l.machineId));
    const recent = Date.parse(now) - EVICT_UNSEEN_MS;
    const unseen = (m: string) => Date.parse(this.machineSeen.get(m) ?? now) < recent;
    const bySeen = (a: string, b: string) =>
      (this.machineSeen.get(a) ?? "").localeCompare(this.machineSeen.get(b) ?? "");
    const offline = (m: string) => !connected.has(m);
    const candidates = (atCap ? mine : [...this.machines.keys()])
      .filter((m) => offline(m) && !withLanes.has(m))
      .filter((m) => mine.includes(m) || unseen(m))
      .sort(bySeen);
    if (!candidates.length && atCap)
      candidates.push(...mine.filter((m) => offline(m) && unseen(m)).sort(bySeen));
    return candidates[0] ?? null;
  }

  /** The lanes of `userId`'s machines. */
  private userLanes(userId: string): SyncedLane[] {
    return [...this.lanes.values()].filter((l) => this.machines.get(l.machineId) === userId);
  }

  /** Serialized size of `userId`'s lanes with their change sets and claims (bounded by MAX_USER_BYTES). */
  private userBytes(userId: string): number {
    return this.userLanes(userId).reduce((n, l) => n + this.laneBytes(l.id), 0);
  }

  // ---------------------------------------------------------------------------------------------------------

  private hello(msg: Extract<ClientMessage, { type: "hello" }>, ctx: RoomContext): RoomOutput {
    if (msg.protocolVersion < MIN_PROTOCOL_VERSION || msg.protocolVersion > PROTOCOL_VERSION) {
      return {
        ...NONE,
        reply: [
          {
            type: "error",
            id: msg.id,
            code: "unsupported_version",
            message: `protocol ${msg.protocolVersion} is not supported (room speaks ${MIN_PROTOCOL_VERSION}–${PROTOCOL_VERSION}); update Lanekeeper`,
          },
        ],
      };
    }
    // Checked before the machine is registered, so a refused hello leaves nothing behind.
    if (msg.lanes.length > MAX_LANES_PER_MACHINE)
      return refuse(msg.id, "bad_message", `at most ${MAX_LANES_PER_MACHINE} lanes per machine`);
    const victim = this.machines.has(ctx.machineId)
      ? undefined
      : this.victimFor(ctx.userId, ctx.now, ctx.connected);
    if (victim === null)
      return refuse(
        msg.id,
        "rate_limited",
        this.machines.size >= MAX_MACHINES
          ? `this room already has ${MAX_MACHINES} machines`
          : `you already have ${MAX_MACHINES_PER_USER} machines in this room, connected or with lanes; disconnect one or remove its lanes first`,
      );
    const reported = new Set(msg.lanes.map((l) => l.id));
    // Lanes this machine no longer has (worktrees removed while it was offline) leave the room, as do those of
    // the machine it replaces.
    const gone = [...this.lanes.values()].filter(
      (l) => (l.machineId === ctx.machineId && !reported.has(l.id)) || l.machineId === victim,
    );
    const goneIds = new Set(gone.map((l) => l.id));
    // A machine reports only its own lanes; ids another machine already holds are not taken over.
    const lanes = msg.lanes
      .filter((l) => {
        const held = this.lanes.get(l.id);
        return l.machineId === ctx.machineId && (!held || held.machineId === ctx.machineId);
      })
      .map((l) => received(l, ctx.now));
    const added = lanes.filter((l) => !this.lanes.has(l.id)).length;
    if (this.lanes.size - gone.length + added > MAX_LANES)
      return refuse(msg.id, "bad_message", `this room is full: it keeps at most ${MAX_LANES} lanes`);
    // The user's lanes that stay, on this machine and their others.
    const kept = [...this.lanes.values()].filter(
      (l) =>
        !goneIds.has(l.id) &&
        (l.machineId === ctx.machineId || this.machines.get(l.machineId) === ctx.userId),
    );
    if (kept.length + added > MAX_LANES_PER_USER)
      return refuse(msg.id, "bad_message", tooMany(`${MAX_LANES_PER_USER} lanes`));
    const goneBytes = gone.reduce((n, l) => n + this.laneBytes(l.id), 0);
    const grows = lanes.reduce((n, l) => {
      const held = this.lanes.get(l.id);
      return n + sizeOf(l) - (held ? sizeOf(held) : 0);
    }, 0);
    if (this.bytes() - goneBytes + grows > MAX_ROOM_BYTES)
      return refuse(msg.id, "bad_message", `this room is full: it keeps at most ${MAX_ROOM_BYTES} bytes`);
    if (kept.reduce((n, l) => n + this.laneBytes(l.id), 0) + grows > MAX_USER_BYTES)
      return refuse(msg.id, "bad_message", tooMany(`${MAX_USER_BYTES} bytes`));
    const forgottenMachines: string[] = [];
    if (!this.machines.has(ctx.machineId)) {
      if (victim) {
        this.forget(victim);
        forgottenMachines.push(victim);
      }
      this.machines.set(ctx.machineId, ctx.userId);
    }
    this.machineSeen.set(ctx.machineId, ctx.now);
    const delta: Delta = {};
    if (gone.length) delta.removedLanes = gone.flatMap((l) => this.removeLane(l.id));
    // A lane now synced with another key (or none) drops its old change set and claims: plain names must not
    // outlive a switch to hashing, and old tokens could never match again.
    const rekeyed: SyncedChangeSet[] = [];
    const unclaimed: string[] = [];
    for (const l of lanes) {
      const held = this.lanes.get(l.id);
      if (held && keyOf(held) !== keyOf(l)) {
        const cs = this.changeSets.get(l.id);
        if (cs) {
          const empty = { ...cs, files: [], symbolChanges: [], referencesAdded: [], special: [] };
          this.changeSets.set(l.id, empty);
          rekeyed.push(empty);
        }
        for (const c of [...this.claims.values()])
          if (c.laneId === l.id) {
            this.claims.delete(c.id);
            unclaimed.push(c.id);
          }
      }
      this.lanes.set(l.id, l);
    }
    if (lanes.length) delta.lanes = lanes;
    if (rekeyed.length) delta.changeSets = rekeyed;
    if (unclaimed.length) delta.removedClaims = unclaimed;
    const out = this.changed(delta, ctx);
    if (forgottenMachines.length) out.forgottenMachines = forgottenMachines;
    out.reply.unshift(
      { type: "welcome", roomVersion: this.version, serverTime: ctx.now },
      { type: "room_state", version: this.version, state: this.state() },
    );
    out.reply.push({ type: "ack", id: msg.id });
    return out;
  }

  private handle(
    msg: Exclude<ClientMessage, { type: "hello" | "ping" | "watch" }>,
    ctx: RoomContext,
  ): RoomOutput {
    const forbidden = (what: string): RoomOutput => ({
      ...NONE,
      reply: [
        { type: "error", id: msg.id, code: "forbidden", message: `${what} belongs to another machine` },
      ],
    });
    const notFound = (what: string): RoomOutput => ({
      ...NONE,
      reply: [{ type: "error", id: msg.id, code: "not_found", message: `${what} not found` }],
    });
    const owns = (laneId: string) => {
      const l = this.lanes.get(laneId);
      return !l || l.machineId === ctx.machineId;
    };
    switch (msg.type) {
      case "lane_update": {
        if (msg.lane.machineId !== ctx.machineId || !owns(msg.lane.id))
          return forbidden(`lane ${msg.lane.id}`);
        if (
          !this.lanes.has(msg.lane.id) &&
          [...this.lanes.values()].filter((l) => l.machineId === ctx.machineId).length >=
            MAX_LANES_PER_MACHINE
        )
          return refuse(msg.id, "bad_message", `at most ${MAX_LANES_PER_MACHINE} lanes per machine`);
        if (msg.changeSet.laneId !== msg.lane.id)
          return {
            ...NONE,
            reply: [
              { type: "error", id: msg.id, code: "bad_message", message: "change set is for another lane" },
            ],
          };
        if (!this.lanes.has(msg.lane.id) && this.lanes.size >= MAX_LANES)
          return refuse(msg.id, "bad_message", `this room is full: it keeps at most ${MAX_LANES} lanes`);
        if (!this.lanes.has(msg.lane.id) && this.userLanes(ctx.userId).length >= MAX_LANES_PER_USER)
          return refuse(msg.id, "bad_message", tooMany(`${MAX_LANES_PER_USER} lanes`));
        // Over the cap, a trimmed copy replaces the lane's change set: refusing would leave the old one, and
        // teammates would miss every clash the new edits make.
        const { changeSet, trimmed } = shrinkChangeSet(msg.changeSet);
        const lane = received(msg.lane, ctx.now);
        const size = sizeOf(changeSet);
        const held = this.lanes.get(lane.id);
        const old = this.changeSets.get(lane.id);
        const was = (held ? sizeOf(held) : 0) + (old ? sizeOf(old) : 0);
        if (this.bytes() - was + sizeOf(lane) + size > MAX_ROOM_BYTES)
          return refuse(msg.id, "bad_message", `this room is full: it keeps at most ${MAX_ROOM_BYTES} bytes`);
        if (this.userBytes(ctx.userId) - was + sizeOf(lane) + size > MAX_USER_BYTES)
          return refuse(msg.id, "bad_message", tooMany(`${MAX_USER_BYTES} bytes`));
        this.lanes.set(lane.id, lane);
        this.changeSets.set(lane.id, changeSet);
        const out = this.changed({ lanes: [lane], changeSets: [changeSet] }, ctx);
        if (trimmed.length)
          out.reply.push({
            type: "warning",
            id: msg.id,
            code: "change_set_trimmed",
            message: `this change set is ${sizeOf(msg.changeSet)} bytes; the room keeps at most ${MAX_CHANGE_SET_BYTES} per lane, so it ${trimmed.join(", ")}`,
          });
        return out;
      }
      case "lane_remove": {
        if (!this.lanes.has(msg.laneId)) return notFound(`lane ${msg.laneId}`);
        if (!owns(msg.laneId)) return forbidden(`lane ${msg.laneId}`);
        return this.changed({ removedLanes: this.removeLane(msg.laneId) }, ctx);
      }
      case "claim_create": {
        if (!this.lanes.has(msg.laneId)) return notFound(`lane ${msg.laneId}`);
        if (!owns(msg.laneId)) return forbidden(`lane ${msg.laneId}`);
        if (msg.mode === "exclusive") {
          // Only lanes synced the same way: another key's targets can't be compared (only wildcards would match).
          const held = [...this.claims.values()].find(
            (c) =>
              c.mode === "exclusive" &&
              c.laneId !== msg.laneId &&
              this.lanes.get(c.laneId)?.keyFingerprint === this.lanes.get(msg.laneId)?.keyFingerprint &&
              claimTargetsOverlap(c.target, msg.target),
          );
          if (held)
            return {
              ...NONE,
              reply: [
                {
                  type: "claim_result",
                  id: msg.id,
                  ok: false,
                  conflict: { claim: held, laneLabel: this.label(held.laneId) },
                },
              ],
            };
        }
        const held = [...this.claims.values()].filter((c) => c.laneId === msg.laneId).length;
        if (held >= MAX_CLAIMS_PER_LANE)
          return refuse(
            msg.id,
            "bad_message",
            `a lane holds at most ${MAX_CLAIMS_PER_LANE} claims; release one first`,
          );
        if (this.claims.size >= MAX_CLAIMS)
          return refuse(msg.id, "bad_message", `this room is full: it keeps at most ${MAX_CLAIMS} claims`);
        const mine = new Set(this.userLanes(ctx.userId).map((l) => l.id));
        if ([...this.claims.values()].filter((c) => mine.has(c.laneId)).length >= MAX_CLAIMS_PER_USER)
          return refuse(msg.id, "bad_message", tooMany(`${MAX_CLAIMS_PER_USER} claims`));
        const claim: Claim = {
          id: syncClaimId(ctx.machineId, msg.id),
          laneId: msg.laneId,
          ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
          target: msg.target,
          intent: msg.intent,
          mode: msg.mode,
          createdAt: ctx.now,
          expiresAt: plusMinutes(ctx.now, msg.ttlMinutes),
        };
        if (this.bytes() + sizeOf(claim) > MAX_ROOM_BYTES)
          return refuse(msg.id, "bad_message", `this room is full: it keeps at most ${MAX_ROOM_BYTES} bytes`);
        if (this.userBytes(ctx.userId) + sizeOf(claim) > MAX_USER_BYTES)
          return refuse(msg.id, "bad_message", tooMany(`${MAX_USER_BYTES} bytes`));
        this.claims.set(claim.id, claim);
        const out = this.changed({ claims: [claim] }, ctx);
        out.reply.push({ type: "claim_result", id: msg.id, ok: true, claim });
        return out;
      }
      case "claim_release":
      case "claim_renew": {
        const claim = this.claims.get(msg.claimId);
        if (!claim) return notFound(`claim ${msg.claimId}`);
        if (!owns(claim.laneId)) return forbidden(`claim ${msg.claimId}`);
        if (msg.type === "claim_release") {
          this.claims.delete(claim.id);
          return this.changed({ removedClaims: [claim.id] }, ctx, new Set(), [claim]);
        }
        const renewed = { ...claim, expiresAt: plusMinutes(ctx.now, msg.ttlMinutes) };
        this.claims.set(claim.id, renewed);
        return this.changed({ claims: [renewed] });
      }
      case "clash_ack": {
        const clash = this.clashes.get(msg.clashId);
        if (!clash) return notFound(`clash ${msg.clashId}`);
        // Whoever owns one of the clash's lanes may acknowledge it, from that machine or the dashboard.
        if (!clash.lanes.some((id) => this.machines.get(this.lanes.get(id)?.machineId ?? "") === ctx.userId))
          return forbidden(`clash ${msg.clashId} (it is between other machines' lanes)`);
        const acked: Clash = { ...clash, state: "acknowledged" };
        this.clashes.set(clash.id, acked);
        return this.changed({ clashes: [acked] });
      }
      case "session_event": {
        const l = this.lanes.get(msg.laneId);
        if (!l) return notFound(`lane ${msg.laneId}`);
        if (!owns(msg.laneId)) return forbidden(`lane ${msg.laneId}`);
        const others = l.agents.filter((a) => a.sessionId !== msg.sessionId);
        const previous = l.agents.find((a) => a.sessionId === msg.sessionId);
        const intent = msg.intent ?? previous?.intent;
        const agents =
          msg.event === "end"
            ? others
            : [...others, { sessionId: msg.sessionId, kind: msg.kind, ...(intent ? { intent } : {}) }];
        const next: SyncedLane = { ...l, agents, lastActivityAt: ctx.now, status: "active" };
        this.lanes.set(l.id, next);
        return this.changed({ lanes: [next] });
      }
    }
  }

  /** Removes a lane with its change set and claims; returns the removed lane id. */
  private removeLane(id: string): string[] {
    this.lanes.delete(id);
    this.changeSets.delete(id);
    for (const c of [...this.claims.values()]) if (c.laneId === id) this.claims.delete(c.id);
    return [id];
  }

  /** Serialized size of a lane with its change set and claims. */
  private laneBytes(id: string): number {
    const lane = this.lanes.get(id);
    const cs = this.changeSets.get(id);
    let n = (lane ? sizeOf(lane) : 0) + (cs ? sizeOf(cs) : 0);
    for (const c of this.claims.values()) if (c.laneId === id) n += sizeOf(c);
    return n;
  }

  /** Every lane's label for messages; lanes with the same label get their owner appended. */
  private currentLabels(): Map<string, string> {
    const count = new Map<string, number>();
    for (const l of this.lanes.values()) count.set(l.label, (count.get(l.label) ?? 0) + 1);
    return new Map(
      [...this.lanes.values()].map((l) => [
        l.id,
        (count.get(l.label) ?? 0) > 1 ? `${l.label} (${l.owner.login ?? l.machineId})` : l.label,
      ]),
    );
  }

  /** Lane label for messages; lanes with the same label on different machines get their owner appended. */
  private label(laneId: string): string {
    return this.currentLabels().get(laneId) ?? laneId;
  }

  /**
   * Records a change: with a context, clashes are recomputed and their differences added to the delta. Only what
   * the change can affect is recomputed: pairs with a lane the delta (or `lanes`) names, the claims the delta
   * creates (or `removedClaims` lists), and every claim of a lane that left, was relabeled or changed key.
   * Clashes are bounded: each rule's per pair, and the room's (the most severe kept). Returns the broadcast
   * (nothing when nothing changed).
   */
  private changed(
    delta: Delta,
    ctx?: Pick<RoomContext, "now" | "config" | "crossRepo">,
    lanes: Set<string> = new Set(),
    removedClaims: readonly Claim[] = [],
  ): RoomOutput {
    const newHighClashes: Clash[] = [];
    if (ctx) {
      const claimed = new Set<string>();
      const claimIds = new Set((delta.claims ?? []).map((c) => c.id));
      // A removed claim's clashes, by the ids detection gave them (rule, claimer and editor lanes, claim id).
      const removedR5 = new Set<string>();
      for (const c of this.clashes.values())
        if (c.rule === "R5")
          for (const claim of removedClaims)
            if (claim.laneId === c.lanes[0] && c.id === clashId("R5", c.lanes, [claim.id]))
              removedR5.add(c.id);
      // A lane's claims are compared again only when the lane leaves, is relabeled or changes key (R5 doesn't
      // depend on the claiming lane's own edits, which change on every update).
      const rescope = new Set(delta.removedLanes ?? []);
      for (const id of lanes) rescope.add(id);
      const labels = this.currentLabels();
      for (const [id, label] of labels) if (this.labels.get(id) !== label) rescope.add(id);
      this.labels = labels;
      for (const l of delta.lanes ?? []) if (this.keys.get(l.id) !== keyOf(l)) rescope.add(l.id);
      this.keys = new Map([...this.lanes.values()].map((l) => [l.id, keyOf(l)]));
      for (const id of rescope) {
        lanes.add(id);
        claimed.add(id);
      }
      for (const l of delta.lanes ?? []) lanes.add(l.id);
      for (const c of delta.changeSets ?? []) lanes.add(c.laneId);
      const previous = [...this.clashes.values()];
      const affected = (c: Clash) =>
        c.rule === "R5"
          ? lanes.has(c.lanes[1]) || claimed.has(c.lanes[0]) || removedR5.has(c.id)
          : c.rule === "R11"
            ? // Its second lane is another repository ("repo:<id>"), never a room lane. Without the surface (a host
              // that couldn't load it) the room keeps what it has, except for a lane that left.
              !this.lanes.has(c.lanes[0]) || (ctx.crossRepo !== undefined && lanes.has(c.lanes[0]))
            : lanes.has(c.lanes[0]) || lanes.has(c.lanes[1]);
      const info = [...this.lanes.values()].map((l) => ({
        id: l.id,
        label: labels.get(l.id) ?? l.id,
        baseRef: l.baseRef,
      }));
      // Lanes are compared only with lanes synced the same way (the same key, or plain): names hashed with
      // different keys never compare equal, and each machine reports the lanes it can't compare (lk sync status).
      const groups = new Map<string, Set<string>>();
      for (const l of this.lanes.values())
        groups.set(keyOf(l), (groups.get(keyOf(l)) ?? new Set()).add(l.id));
      const fresh = [...groups.values()].flatMap((ids) => {
        const sets: LaneChangeSet[] = [...this.changeSets.values()].filter((c) => ids.has(c.laneId));
        const claims = [...this.claims.values()].filter((c) => ids.has(c.laneId));
        return detectClashes(sets, claims, ctx.config, {
          now: ctx.now,
          lanes: info,
          previous,
          only: { lanes, claimLanes: claimed, claims: claimIds },
          maxPerPair: MAX_CLASHES_PER_PAIR,
          maxListed: MAX_LISTED,
        });
      });
      // Against other repositories (R11): the changed lanes synced the way the surfaces are (plain with plain, hashed
      // with hashed), each against the org's consumers of what this repository builds.
      const cross = ctx.crossRepo;
      const crossFresh = cross
        ? crossRepoClashes(
            [...this.changeSets.values()].filter((c) => {
              const l = this.lanes.get(c.laneId);
              return l !== undefined && lanes.has(c.laneId) && (keyOf(l) !== "plain") === cross.hashed;
            }),
            cross,
            ctx.config,
            { now: ctx.now, previous },
          )
        : [];
      const next = [...previous.filter((c) => !affected(c)), ...fresh, ...crossFresh]
        .sort(bySeverity)
        .slice(0, MAX_CLASHES);
      const before = new Map(previous.map((c) => [c.id, c]));
      const after = new Map(next.map((c) => [c.id, c]));
      const opened = next.filter((c) => !sameClash(before.get(c.id), c));
      const resolved = previous.filter((c) => !after.has(c.id)).map((c) => c.id);
      newHighClashes.push(...next.filter((c) => !before.has(c.id) && c.severity === "high"));
      this.clashes = after;
      if (opened.length) delta.clashes = [...(delta.clashes ?? []), ...opened];
      if (resolved.length) delta.resolvedClashes = resolved;
    }
    if (Object.keys(delta).length === 0) return { reply: [], broadcast: [], newHighClashes };
    this.version++;
    return { reply: [], broadcast: [{ type: "delta", version: this.version, delta }], newHighClashes };
  }
}

/** How a lane's names were synced: its key fingerprint, or "plain". */
function keyOf(lane: SyncedLane): string {
  return lane.keyFingerprint ?? "plain";
}

/** The order detection reports clashes in: most severe and most confident first. */
function bySeverity(x: Clash, y: Clash): number {
  return (
    SEVERITY_RANK[y.severity] - SEVERITY_RANK[x.severity] ||
    y.confidence - x.confidence ||
    Number(x.rule.slice(1)) - Number(y.rule.slice(1)) ||
    (x.id < y.id ? -1 : 1)
  );
}

/** Same clash as far as readers are concerned (lastSeenAt moves on every recompute). */
function sameClash(a: Clash | undefined, b: Clash): boolean {
  if (!a) return false;
  const { lastSeenAt: _a, ...ra } = a;
  const { lastSeenAt: _b, ...rb } = b;
  return JSON.stringify(ra) === JSON.stringify(rb);
}

function plusMinutes(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString();
}
