// One repository's team room (PLAN.md §18): the lanes of every connected machine, their change sets, claims
// and the clashes between them. Pure and synchronous: the host (a Durable Object, the self-hosted server, a
// test) feeds it validated client messages and alarm ticks, persists its snapshot, and delivers its output.
import {
  type Claim,
  type Clash,
  type ClientMessage,
  type Delta,
  type LaneChangeSet,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  type RoomState,
  type ServerMessage,
  type SyncedChangeSet,
  type SyncedLane,
  syncClaimId,
} from "@lanekeeper/protocol";
import { claimTargetsOverlap, detectClashes, type RulesConfig } from "@lanekeeper/rules";

/** A lane with no update for this long is idle, then stale (PLAN.md §18). */
export const IDLE_AFTER_MS = 15 * 60_000;
export const STALE_AFTER_MS = 24 * 60 * 60_000;
/** Message ids remembered per machine for replay de-duplication. */
const SEEN_PER_MACHINE = 500;
/** Bounds on what one room holds (abuse, and the size of the persisted state). */
export const MAX_MACHINES = 200;
export const MAX_LANES_PER_MACHINE = 50;
/** Claim answers remembered so a replayed claim_create gets the same answer. */
const CLAIM_RESULTS = 1000;

export interface RoomContext {
  /** The machine the message came from, as the socket said hello. */
  machineId: string;
  /** The signed-in user behind the socket (authenticated by the host); a machine id belongs to one user. */
  userId: string;
  now: string;
  config: RulesConfig;
}

export interface RoomOutput {
  /** Messages for the sender only. */
  reply: ServerMessage[];
  /** Messages for every connected machine, the sender included. */
  broadcast: ServerMessage[];
  /** High-severity clashes that just opened (for notifications). */
  newHighClashes: Clash[];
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
}

const NONE: RoomOutput = { reply: [], broadcast: [], newHighClashes: [] };

function refuse(
  id: string,
  code: "forbidden" | "not_found" | "bad_message" | "rate_limited",
  message: string,
): RoomOutput {
  return { ...NONE, reply: [{ type: "error", id, code, message }] };
}

export class Room {
  version: number;
  private readonly lanes = new Map<string, SyncedLane>();
  private readonly changeSets = new Map<string, SyncedChangeSet>();
  private readonly claims = new Map<string, Claim>();
  private clashes = new Map<string, Clash>();
  private readonly seen = new Map<string, string[]>();
  private readonly machines = new Map<string, string>();
  private readonly claimResults = new Map<string, ServerMessage>();

  constructor(snapshot?: RoomSnapshot) {
    this.version = snapshot?.version ?? 0;
    for (const l of snapshot?.lanes ?? []) this.lanes.set(l.id, l);
    for (const c of snapshot?.changeSets ?? []) this.changeSets.set(c.laneId, c);
    for (const c of snapshot?.claims ?? []) this.claims.set(c.id, c);
    for (const c of snapshot?.clashes ?? []) this.clashes.set(c.id, c);
    for (const [m, ids] of Object.entries(snapshot?.seen ?? {})) this.seen.set(m, ids);
    for (const [m, u] of Object.entries(snapshot?.machines ?? {})) this.machines.set(m, u);
    for (const [id, r] of Object.entries(snapshot?.claimResults ?? {})) this.claimResults.set(id, r);
  }

  snapshot(): RoomSnapshot {
    return {
      ...this.state(),
      version: this.version,
      seen: Object.fromEntries(this.seen),
      machines: Object.fromEntries(this.machines),
      claimResults: Object.fromEntries(this.claimResults),
    };
  }

  /** What the host persists after a message from `machineId` besides the delta: its seen ids and owner. */
  machineRecord(machineId: string): { seen: string[]; userId: string | undefined } {
    return { seen: this.seen.get(machineId) ?? [], userId: this.machines.get(machineId) };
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

  /** When the host should call tick() next: the earliest claim expiry or lane status change. */
  nextAlarm(): string | null {
    const times: number[] = [...this.claims.values()].map((c) => Date.parse(c.expiresAt));
    for (const l of this.lanes.values()) {
      const t = Date.parse(l.lastActivityAt);
      if (l.status === "active") times.push(t + IDLE_AFTER_MS);
      else if (l.status === "idle") times.push(t + STALE_AFTER_MS);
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

  /** Alarm: expire claims and age quiet lanes. */
  tick(now: string, config: RulesConfig): RoomOutput {
    const t = Date.parse(now);
    const delta: Delta = {};
    const expired = [...this.claims.values()].filter((c) => Date.parse(c.expiresAt) <= t).map((c) => c.id);
    for (const id of expired) this.claims.delete(id);
    if (expired.length) delta.removedClaims = expired;
    const aged: SyncedLane[] = [];
    for (const l of this.lanes.values()) {
      const quiet = t - Date.parse(l.lastActivityAt);
      const status = quiet >= STALE_AFTER_MS ? "stale" : quiet >= IDLE_AFTER_MS ? "idle" : l.status;
      if (status !== l.status && l.status !== "merged") {
        const next = { ...l, status };
        this.lanes.set(l.id, next);
        aged.push(next);
      }
    }
    if (aged.length) delta.lanes = aged;
    // Expired claims can close R5 clashes, so they trigger a recompute.
    return expired.length ? this.changed(delta, { now, config }) : this.changed(delta);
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
    if (!this.machines.has(ctx.machineId)) {
      if (this.machines.size >= MAX_MACHINES)
        return refuse(msg.id, "rate_limited", `this room already has ${MAX_MACHINES} machines`);
      this.machines.set(ctx.machineId, ctx.userId);
    }
    if (msg.lanes.length > MAX_LANES_PER_MACHINE)
      return refuse(msg.id, "bad_message", `at most ${MAX_LANES_PER_MACHINE} lanes per machine`);
    const delta: Delta = {};
    const reported = new Set(msg.lanes.map((l) => l.id));
    // Lanes this machine no longer has (worktrees removed while it was offline) leave the room.
    const gone = [...this.lanes.values()].filter((l) => l.machineId === ctx.machineId && !reported.has(l.id));
    if (gone.length) delta.removedLanes = gone.flatMap((l) => this.removeLane(l.id));
    // A machine reports only its own lanes; ids another machine already holds are not taken over.
    const lanes = msg.lanes.filter((l) => {
      const held = this.lanes.get(l.id);
      return l.machineId === ctx.machineId && (!held || held.machineId === ctx.machineId);
    });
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
        this.lanes.set(msg.lane.id, msg.lane);
        this.changeSets.set(msg.lane.id, msg.changeSet);
        return this.changed({ lanes: [msg.lane], changeSets: [msg.changeSet] }, ctx);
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
          return this.changed({ removedClaims: [claim.id] }, ctx);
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

  /** Lane label for messages; lanes with the same label on different machines get their owner appended. */
  private label(laneId: string): string {
    const l = this.lanes.get(laneId);
    if (!l) return laneId;
    const twin = [...this.lanes.values()].some((o) => o.id !== l.id && o.label === l.label);
    return twin ? `${l.label} (${l.owner.login ?? l.machineId})` : l.label;
  }

  /**
   * Records a change: with a context, clashes are recomputed across every lane and their differences added to
   * the delta. Returns the broadcast (nothing when nothing changed).
   */
  private changed(delta: Delta, ctx?: Pick<RoomContext, "now" | "config">): RoomOutput {
    const newHighClashes: Clash[] = [];
    if (ctx) {
      const previous = [...this.clashes.values()];
      const lanes = [...this.lanes.values()].map((l) => ({
        id: l.id,
        label: this.label(l.id),
        baseRef: l.baseRef,
      }));
      // Lanes are compared only with lanes synced the same way (the same key, or plain): names hashed with
      // different keys never compare equal, and each machine reports the lanes it can't compare (lk sync status).
      const groups = new Map<string, Set<string>>();
      for (const l of this.lanes.values())
        groups.set(keyOf(l), (groups.get(keyOf(l)) ?? new Set()).add(l.id));
      const next = [...groups.values()].flatMap((ids) => {
        const sets: LaneChangeSet[] = [...this.changeSets.values()].filter((c) => ids.has(c.laneId));
        const claims = [...this.claims.values()].filter((c) => ids.has(c.laneId));
        return detectClashes(sets, claims, ctx.config, { now: ctx.now, lanes, previous });
      });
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
