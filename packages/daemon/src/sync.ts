// Team sync client (PLAN.md §17): keeps one WebSocket to the repository's room, publishes this machine's lanes
// (metadata only), mirrors other machines' lanes, change sets and claims into the engine, and lets the room
// arbitrate claims. Every message goes through the store's outbox first and leaves it when the room acknowledges
// it, so work done offline is replayed in order on reconnect (the room ignores ids it has already applied).
import { randomUUID } from "node:crypto";
import {
  applyDelta,
  type Claim,
  type ClaimTarget,
  type ClientMessage,
  canonicalJson,
  fitSurface,
  type Hasher,
  hex16,
  type LaneChangeSet,
  MAX_SYNC_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  RepoConsumersSchema,
  type RoomState,
  type ServerMessage,
  ServerMessageSchema,
  type SyncedChangeSet,
  SyncedChangeSetSchema,
  type SyncedLane,
  shrinkChangeSet,
  syncClaimId,
  syncLaneId,
  unhashDeep,
} from "@lanekeeper/protocol";
import type { Store } from "@lanekeeper/store";
import { z } from "zod";
import type { ClaimArbiter, Engine, RemoteLane } from "./engine.ts";
import { hashSurface } from "./surface.ts";

export interface SyncLink {
  apiUrl: string;
  org: string;
  repoId: string;
  /**
   * The key fingerprint this clone last synced with. Hashing then stays on, whatever branch is checked out: going
   * back to plain names takes `lk sync plain`.
   */
  hashed?: string;
  /**
   * This developer's opt-in to send sessions' one-line intents (the start of each prompt) to the team. Only this
   * per-clone file can turn it on, never the committed config.
   */
  shareIntents?: boolean;
}

export interface SyncOptions {
  link: SyncLink;
  token: string;
  machineId: string;
  clientVersion: string;
  engine: Engine;
  store: Store;
  log: (message: string) => void;
  /** Send sessions' one-line intents: the developer's own opt-in (team.ts shareIntents()). */
  shareIntents: boolean;
  /** Reconnect delays (ms); tests shorten them. */
  backoff?: { minMs: number; maxMs: number };
  /** How long a claim waits for the room before it is kept provisionally. */
  claimTimeoutMs?: number;
  /** Delay before usage is uploaded after it changes, and before a failed upload is retried (ms). */
  usageDelayMs?: { debounce: number; retry: number };
  /** How often the organization's policy is fetched again (ms); default 10 minutes. */
  policyRefreshMs?: number;
  /**
   * How long to wait after the server refuses this machine outright (the org has no Team plan, the token was revoked,
   * the repository isn't linked) before trying again (ms); default 15 minutes.
   */
  refusedRetryMs?: number;
  /**
   * Hashed-metadata sync (`sync.hashedSymbols`): names, paths and branches leave this machine hashed with the team
   * key, and session intents aren't sent at all.
   */
  hasher?: Hasher;
}

export type SyncState = "connecting" | "online" | "offline" | "stopped";

const OrgPolicyResponse = z.object({ yaml: z.string().max(200_000).nullable() });
const ErrorResponse = z.object({ error: z.object({ code: z.string(), message: z.string().max(500) }) });

/** "15 minutes", "1 minute", or seconds below a minute (tests). */
const every = (ms: number) =>
  ms >= 60_000
    ? `${Math.round(ms / 60_000)} minute${Math.round(ms / 60_000) === 1 ? "" : "s"}`
    : `${Math.round(ms / 1000)} s`;

/** Server message types this version knows; anything else is from a newer room and is skipped, not an error. */
const KNOWN_TYPES = new Set<string>(ServerMessageSchema.options.map((o) => o.shape.type.value));
const MessageType = z.object({ type: z.string() });

/** The room's answer to a claim_create: its claim_result, or an error refusing it (a limit, say). */
type ClaimAnswer = Extract<ServerMessage, { type: "claim_result" }> | { type: "refused"; reason: string };

/** WHATWG WebSocket plus undici's `headers` option (Node's global WebSocket). */
type WsCtor = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

export class SyncClient {
  state: SyncState = "offline";
  lastError: string | null = null;
  private helloId: string | null = null;
  /** Other machines' lanes in the room synced with another key (or none), which can't be compared with ours. */
  otherKeyLanes = 0;
  private ws: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private delay: number;
  /** The room as last heard: other machines' lanes, change sets and claims. */
  private room: RoomState = { lanes: [], changeSets: [], claims: [], clashes: [] };
  private readonly published = new Map<string, string>();
  private readonly seqById = new Map<string, number>();
  private readonly waiting = new Map<string, (answer: ClaimAnswer) => void>();
  /** Each claim's queued claim_renew (outbox seq, message id): only the newest renewal is worth sending. */
  private readonly queuedRenew = new Map<string, { seq: number; id: string }>();
  /** The highest outbox seq sent on this connection; anything after it waits while the room rate limits. */
  private sentUpTo = 0;
  /** Outbox seqs the room refused as rate_limited: resent one at a time once its budget has refilled. */
  private readonly refused = new Set<number>();
  /** Set while the room rate limits this machine: nothing new goes out until the refused messages got through. */
  private holding = false;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  /** The one message sent while holding, awaiting its answer. */
  private probe: string | null = null;
  private rateDelay: number;
  /** From a room_state until the outbox is empty: the reconnect backoff starts over only then. */
  private catchingUp = false;
  private readonly o: SyncOptions;
  private usageTimer: ReturnType<typeof setTimeout> | null = null;
  private surfaceTimer: ReturnType<typeof setTimeout> | null = null;
  /** The base commit whose surface this machine last sent. */
  private surfaceSent: string | null = null;
  private policyTimer: ReturnType<typeof setInterval> | null = null;
  /** Set once a 403 for the consumers has been logged, so a Free org's machine says it once, not every 10 minutes. */
  private consumersRefused = false;

  constructor(o: SyncOptions) {
    this.o = o;
    this.delay = this.minDelay;
    this.rateDelay = this.minDelay;
  }

  private get minDelay(): number {
    return this.o.backoff?.minMs ?? 1000;
  }

  start(): void {
    if (this.state === "stopped") this.state = "offline";
    this.o.engine.setClaimArbiter(this.arbiter);
    this.compactRenewals();
    this.connect();
    void this.refreshOrgPolicy();
    void this.refreshConsumers();
    this.policyTimer ??= setInterval(
      () => {
        void this.refreshOrgPolicy();
        void this.refreshConsumers();
      },
      this.o.policyRefreshMs ?? 10 * 60_000,
    );
    this.policyTimer.unref?.();
  }

  stop(): void {
    this.state = "stopped";
    if (this.retry) clearTimeout(this.retry);
    this.resetHold();
    if (this.usageTimer) clearTimeout(this.usageTimer);
    if (this.surfaceTimer) clearTimeout(this.surfaceTimer);
    if (this.policyTimer) clearInterval(this.policyTimer);
    this.policyTimer = null;
    this.o.engine.setClaimArbiter(null);
    this.ws?.close(1000, "daemon stopping");
    this.ws = null;
  }

  /**
   * Fetches the organization's policy (`GET /v1/orgs/:org/policy`) and hands it to the engine, which keeps it across
   * restarts. On failure the last one fetched stays in force (offline-first).
   */
  async refreshOrgPolicy(): Promise<boolean> {
    try {
      const res = await fetch(`${this.o.link.apiUrl.replace(/\/$/, "")}/v1/orgs/${this.o.link.org}/policy`, {
        headers: { Authorization: `Bearer ${this.o.token}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`the server answered ${res.status}`);
      const body = OrgPolicyResponse.parse(await res.json());
      this.o.engine.setOrgPolicy(body.yaml);
      return true;
    } catch (err) {
      this.o.log(
        `sync: organization policy not refreshed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /** Uploads this machine's daily usage (this month and last) soon; repeated calls share one upload. */
  uploadUsageSoon(delayMs = this.o.usageDelayMs?.debounce ?? 2000): void {
    if (this.state === "stopped") return;
    if (this.usageTimer) clearTimeout(this.usageTimer);
    this.usageTimer = setTimeout(() => {
      this.usageTimer = null;
      void this.uploadUsage();
    }, delayMs);
    this.usageTimer.unref?.();
  }

  /**
   * Sends the daily totals per model and agent for this month and last (`POST /v1/repos/:id/usage`); the server
   * replaces this machine's rows, so resending is harmless. A failure is logged and retried later (fail open).
   */
  async uploadUsage(): Promise<boolean> {
    const now = new Date();
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
      .toISOString()
      .slice(0, 10);
    const days = this.o.engine.usageDays(since);
    if (days.length === 0) return true;
    try {
      const res = await fetch(
        `${this.o.link.apiUrl.replace(/\/$/, "")}/v1/repos/${this.o.link.repoId}/usage`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${this.o.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ machineId: this.o.machineId, days: days.slice(-2000) }),
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!res.ok) throw new Error(`the server answered ${res.status}`);
      return true;
    } catch (err) {
      this.o.log(
        `sync: usage upload failed, will retry: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.uploadUsageSoon(this.o.usageDelayMs?.retry ?? 5 * 60_000);
      return false;
    }
  }

  /**
   * Fetches the org's consumers of this repository's packages (`GET /v1/repos/:id/consumers`, ADR 0037) for the
   * engine's R11. Refused (403: no Team plan) clears them, said once; any other failure keeps the last copy
   * (offline-first) and is logged.
   */
  async refreshConsumers(): Promise<boolean> {
    try {
      const res = await fetch(
        `${this.o.link.apiUrl.replace(/\/$/, "")}/v1/repos/${this.o.link.repoId}/consumers`,
        { headers: { Authorization: `Bearer ${this.o.token}` }, signal: AbortSignal.timeout(10_000) },
      );
      if (res.status === 403) {
        if (!this.consumersRefused)
          this.o.log("sync: clashes across repositories need the Team plan; not checking them");
        this.consumersRefused = true;
        await this.o.engine.setConsumers([], false);
        return false;
      }
      if (!res.ok) throw new Error(`the server answered ${res.status}`);
      this.consumersRefused = false;
      const body = RepoConsumersSchema.parse(await res.json());
      await this.o.engine.setConsumers(body.consumers, !!this.o.hasher);
      return true;
    } catch (err) {
      this.o.log(
        `sync: consumers in other repositories not refreshed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /** Uploads the repository's surface after `delayMs` (debounced), once per base commit (ADR 0037). */
  uploadSurfaceSoon(delayMs = this.o.usageDelayMs?.debounce ?? 2000): void {
    if (this.state === "stopped") return;
    if (this.surfaceTimer) clearTimeout(this.surfaceTimer);
    this.surfaceTimer = setTimeout(() => {
      this.surfaceTimer = null;
      void this.uploadSurface();
    }, delayMs);
    this.surfaceTimer.unref?.();
  }

  /**
   * Sends the base branch's surface (`PUT /v1/repos/:id/surface`): hashed in hashed mode, trimmed to the route's body
   * limit. The server keeps the newest base commit's upload, so every machine sending it is harmless. A failure is
   * logged and retried later (fail open); a base already sent from here isn't sent again.
   */
  async uploadSurface(): Promise<boolean> {
    try {
      const base = await this.o.engine.baseSurface();
      if (!base || base.surface.baseCommit === this.surfaceSent) return true;
      const plain = base.surface;
      const h = this.o.hasher;
      const { surface, trimmed } = fitSurface(h ? hashSurface(h, plain) : plain);
      if (base.truncated || trimmed)
        this.o.log("sync: the repository's surface is over the upload's limits; sent the most-used part");
      const res = await fetch(
        `${this.o.link.apiUrl.replace(/\/$/, "")}/v1/repos/${this.o.link.repoId}/surface`,
        {
          method: "PUT",
          headers: { Authorization: `Bearer ${this.o.token}`, "Content-Type": "application/json" },
          body: JSON.stringify(surface),
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (!res.ok) throw new Error(`the server answered ${res.status}`);
      this.surfaceSent = plain.baseCommit;
      // A new base can change who uses what this repository builds.
      void this.refreshConsumers();
      return true;
    } catch (err) {
      this.o.log(
        `sync: surface upload failed, will retry: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.uploadSurfaceSoon(this.o.usageDelayMs?.retry ?? 5 * 60_000);
      return false;
    }
  }

  /** Queues updates for local lanes whose lane or change set changed since they were last published. */
  publish(): void {
    for (const { lane, changeSet, fingerprint, trimmed } of this.localUpdates()) {
      if (this.published.get(lane.id) === fingerprint) continue;
      this.published.set(lane.id, fingerprint);
      if (trimmed.length)
        this.o.log(
          `sync: lane ${lane.label}'s change set is over the room's limit; sent with ${trimmed.join(", ")}`,
        );
      this.enqueue({ id: randomUUID(), type: "lane_update", lane, changeSet });
    }
  }

  /**
   * Each local lane as the room would get it, with the fingerprint of its content. A change set over the room's
   * per-lane cap is trimmed here the way the room would trim it (shrinkChangeSet), so the room keeps what this
   * machine chose and the fingerprint matches the room's copy.
   */
  private localUpdates(): {
    lane: SyncedLane;
    changeSet: SyncedChangeSet;
    fingerprint: string;
    trimmed: string[];
  }[] {
    return this.o.engine.localLanes().map(({ lane, changeSet, agents }) => {
      const synced = this.syncedLane(lane, agents);
      const { changeSet: cs, trimmed } = changeSet
        ? shrinkChangeSet(this.syncedChangeSet(synced.id, changeSet))
        : { changeSet: emptyChangeSet(synced.id, lane.baseCommit), trimmed: [] };
      return { lane: synced, changeSet: cs, fingerprint: laneFingerprint(synced, cs), trimmed };
    });
  }

  // ---------------------------------------------------------------------------------------------------------

  private connect(): void {
    if (this.state === "stopped") return;
    this.state = "connecting";
    const url = `${this.o.link.apiUrl.replace(/^http/, "ws").replace(/\/$/, "")}/v1/repos/${this.o.link.repoId}/room`;
    let ws: WebSocket;
    try {
      ws = new (WebSocket as unknown as WsCtor)(url, {
        headers: { Authorization: `Bearer ${this.o.token}` },
      });
    } catch (err) {
      this.offline(`cannot open ${url}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.ws = ws;
    let opened = false;
    ws.addEventListener("open", () => {
      opened = true;
      this.helloId = randomUUID();
      this.send({
        id: this.helloId,
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        machineId: this.o.machineId,
        clientVersion: this.o.clientVersion,
        lanes: this.o.engine.localLanes().map((l) => this.syncedLane(l.lane, l.agents)),
      });
    });
    ws.addEventListener("message", (e) => this.receive(String(e.data)));
    ws.addEventListener("close", (e) => {
      if (this.ws !== ws) return;
      const closed = `connection closed (${e.code}${e.reason ? `: ${e.reason}` : ""})`;
      if (opened) this.offline(closed);
      else void this.refusedOrOffline(ws, closed);
    });
    ws.addEventListener("error", () => {
      if (this.ws === ws) this.lastError = `cannot reach ${url}`;
    });
  }

  /** Offline: try again after the backoff, or after `retryMs` (a refusal) without growing the backoff. */
  private offline(reason: string, retryMs?: number): void {
    this.ws = null;
    this.resetHold();
    this.catchingUp = false;
    if (this.state === "stopped") return;
    this.state = "offline";
    this.lastError = reason;
    const wait = retryMs ?? this.delay;
    this.o.log(`sync: offline (${reason}); retrying in ${Math.round(wait / 1000)} s`);
    this.retry = setTimeout(() => this.connect(), wait);
    if (retryMs === undefined) this.delay = Math.min(this.delay * 2, this.o.backoff?.maxMs ?? 30_000);
  }

  /**
   * A socket closed before it opened: the server may have refused the upgrade, and a WebSocket can't read why. A plain
   * GET of the same route gets the room's answer (it refuses before checking for an upgrade). A refusal retrying won't
   * fix (no Team plan, a revoked token, an unlinked repository) becomes the status, checked again every 15 minutes
   * instead of twice a minute; anything else (the network, the server) keeps the usual backoff.
   */
  private async refusedOrOffline(ws: WebSocket, closed: string): Promise<void> {
    const refusal = await this.whyRefused();
    if (this.ws !== ws) return;
    if (!refusal) return this.offline(closed);
    const wait = this.o.refusedRetryMs ?? 15 * 60_000;
    this.offline(`${refusal} Checking again every ${every(wait)}.`, wait);
  }

  /** The server's message when it refuses this machine the room outright (401, 403, 404); null otherwise. */
  private async whyRefused(): Promise<string | null> {
    try {
      const res = await fetch(
        `${this.o.link.apiUrl.replace(/\/$/, "")}/v1/repos/${this.o.link.repoId}/room`,
        {
          headers: { Authorization: `Bearer ${this.o.token}` },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (![401, 403, 404].includes(res.status)) return null;
      const body = ErrorResponse.safeParse(
        await res.json().catch((err: unknown) => {
          this.o.log(
            `sync: the room's refusal wasn't JSON: ${err instanceof Error ? err.message : String(err)}`,
          );
          return null;
        }),
      );
      return body.success ? body.data.error.message : `The server refused this machine (${res.status}).`;
    } catch (err) {
      this.o.log(
        `sync: could not ask why the room refused: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  private send(m: ClientMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  /** Stores the message in the outbox, then sends it if connected. */
  private enqueue(m: ClientMessage): void {
    const text = JSON.stringify(m);
    if (Buffer.byteLength(text) > MAX_SYNC_MESSAGE_BYTES) {
      this.o.log(
        `sync: not sending ${m.type} ${"lane" in m ? m.lane.label : ""}: larger than the room accepts`,
      );
      return;
    }
    // Only the newest unsent update of a lane matters, and the newest renewal of a claim (each edit renews).
    if (m.type === "lane_update") this.o.store.dropQueuedLaneUpdates(m.lane.id);
    if (m.type === "claim_renew" || m.type === "claim_release") this.dropQueuedRenewal(m.claimId);
    const seq = this.o.store.pushOutbox(m);
    this.seqById.set(m.id, seq);
    if (m.type === "claim_renew") this.queuedRenew.set(m.claimId, { seq, id: m.id });
    if (this.state === "online" && !this.holding) this.sendQueued(seq, m);
  }

  private sendQueued(seq: number, m: ClientMessage): void {
    this.sentUpTo = Math.max(this.sentUpTo, seq);
    this.send(m);
  }

  /** Sends what the room hasn't acknowledged after outbox seq `after`, oldest first. */
  private sendFrom(after: number): void {
    for (;;) {
      const batch = this.o.store.peekOutbox(1000, after);
      for (const { seq, message } of batch) {
        const m = message as ClientMessage;
        this.seqById.set(m.id, seq);
        this.sendQueued(seq, m);
        after = seq;
      }
      if (batch.length < 1000) return;
    }
  }

  /** Drops the claim's queued renewal, if any: a newer renewal or its release replaces it. */
  private dropQueuedRenewal(claimId: string): void {
    const older = this.queuedRenew.get(claimId);
    if (!older) return;
    this.queuedRenew.delete(claimId);
    this.seqById.delete(older.id);
    this.o.store.dropOutbox(older.seq);
  }

  /** Keeps only the newest queued renewal of each claim (an outage queued one per edit), and remembers them. */
  private compactRenewals(): void {
    this.queuedRenew.clear();
    let after = 0;
    for (;;) {
      const batch = this.o.store.peekOutbox(1000, after);
      for (const { seq, message } of batch) {
        after = seq;
        const m = message as ClientMessage;
        if (m.type !== "claim_renew" && m.type !== "claim_release") continue;
        this.dropQueuedRenewal(m.claimId);
        if (m.type === "claim_renew") this.queuedRenew.set(m.claimId, { seq, id: m.id });
      }
      if (batch.length < 1000) return;
    }
  }

  /** The room applied (or finally answered) message `id`: it leaves the outbox. */
  private acknowledged(id: string): void {
    const seq = this.seqById.get(id);
    if (seq !== undefined) {
      this.seqById.delete(id);
      this.o.store.dropOutbox(seq);
    }
    if (this.probe === id) {
      this.probe = null;
      this.rateDelay = this.minDelay;
      this.next();
    }
    this.settled();
  }

  /**
   * The room refused a queued message as rate_limited: wait for its budget to refill, then resend just the
   * refused messages, one at a time and oldest first, before anything newer. Reconnecting instead would replay
   * the whole outbox into the same limit. `seq` is undefined when the message has left the outbox meanwhile (a
   * newer renewal replaced it): only the wait remains.
   */
  private hold(seq: number | undefined, id: string): void {
    if (seq !== undefined) this.refused.add(seq);
    this.holding = true;
    if (this.probe === id) this.probe = null;
    if (this.holdTimer || this.probe) return;
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      this.next();
    }, this.rateDelay);
    this.holdTimer.unref?.();
    this.rateDelay = Math.min(this.rateDelay * 2, this.o.backoff?.maxMs ?? 30_000);
  }

  /** While holding: sends the oldest refused message alone, or once none is left, everything that waited. */
  private next(): void {
    if (!this.holding || this.probe || this.holdTimer || this.state !== "online") return;
    for (const seq of [...this.refused].sort((x, y) => x - y)) {
      this.refused.delete(seq);
      const queued = this.o.store.peekOutbox(1, seq - 1)[0];
      if (queued?.seq !== seq) continue; // answered meanwhile, or replaced by a newer update
      const m = queued.message as ClientMessage;
      this.probe = m.id;
      this.seqById.set(m.id, seq);
      this.send(m);
      return;
    }
    this.holding = false;
    this.sendFrom(this.sentUpTo);
    this.settled();
  }

  private resetHold(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    this.holding = false;
    this.probe = null;
    this.refused.clear();
    this.sentUpTo = 0;
    this.rateDelay = this.minDelay;
  }

  /** Once everything queued since the last room_state got through, the reconnect backoff starts over. */
  private settled(): void {
    if (this.catchingUp && !this.holding && this.o.store.outboxSize() === 0) {
      this.catchingUp = false;
      this.delay = this.minDelay;
    }
  }

  private receive(text: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      this.o.log(
        `sync: ignoring a malformed message from the room: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    const result = ServerMessageSchema.safeParse(raw);
    if (!result.success) {
      // A newer room may send message types this version doesn't know: skip them, without calling them broken.
      const kind = MessageType.safeParse(raw);
      this.o.log(
        kind.success && !KNOWN_TYPES.has(kind.data.type)
          ? `sync: ignoring a ${JSON.stringify(kind.data.type.slice(0, 40))} message from the room (newer than this version)`
          : `sync: ignoring a malformed message from the room: ${result.error.message.slice(0, 500)}`,
      );
      return;
    }
    const parsed: ServerMessage = result.data;
    switch (parsed.type) {
      case "welcome":
        return;
      case "room_state": {
        this.room = parsed.state;
        this.lastError = null;
        this.resetHold();
        // Lanes the room already holds as they are here aren't sent again (nor any update still queued for
        // them): a reconnect sends only what changed, so a machine with many lanes doesn't spend the room's
        // byte budget on all of them every time.
        const held = new Map<string, string>();
        for (const l of this.room.lanes) {
          const cs = l.machineId === this.o.machineId && this.room.changeSets.find((c) => c.laneId === l.id);
          if (cs) held.set(l.id, laneFingerprint(l, cs));
        }
        this.published.clear();
        for (const { lane, fingerprint } of this.localUpdates())
          if (held.get(lane.id) === fingerprint) {
            this.published.set(lane.id, fingerprint);
            this.o.store.dropQueuedLaneUpdates(lane.id);
          }
        this.publish(); // queued only: not online yet
        this.state = "online";
        // The backoff starts over once the outbox has gone through, not on getting in: a machine whose replay
        // the room keeps refusing must not reconnect and replay at the shortest delay.
        this.catchingUp = true;
        this.sendFrom(0);
        this.settled();
        return void this.mirror();
      }
      case "delta":
        this.room = applyDelta(this.room, parsed.delta);
        return void this.mirror();
      case "ack":
        this.acknowledged(parsed.id);
        return;
      case "claim_result": {
        const waiter = this.waiting.get(parsed.id);
        this.waiting.delete(parsed.id);
        waiter?.(parsed);
        this.acknowledged(parsed.id);
        if (waiter) return;
        // A claim made offline was replayed and refused: the room decides.
        if (!parsed.ok)
          this.o.engine.revokeClaim(
            syncClaimId(this.o.machineId, parsed.id),
            `refused by the team room (held by ${parsed.conflict?.laneLabel ?? "another lane"})`,
          );
        return;
      }
      case "error": {
        this.o.log(`sync: the room refused ${parsed.id ?? "a message"}: ${parsed.code} ${parsed.message}`);
        const seq = parsed.id === undefined ? undefined : this.seqById.get(parsed.id);
        // Rate limited, a message rather than the hello: wait and resend it if it is still queued. One that left
        // the outbox meanwhile (a newer renewal replaced it) needs nothing, save the wait when it was the one
        // message in flight while holding. Never a reconnect, which would replay the outbox into the same limit.
        if (parsed.code === "rate_limited" && parsed.id !== undefined && parsed.id !== this.helloId) {
          if (seq !== undefined || this.probe === parsed.id) this.hold(seq, parsed.id);
          return;
        }
        if (parsed.id !== undefined && seq !== undefined) {
          // A message the room will never accept would block the outbox forever.
          if (parsed.code !== "internal") {
            const queued = this.o.store.peekOutbox(1, seq - 1)[0];
            if (queued?.seq === seq && (queued.message as ClientMessage).type === "claim_create")
              this.claimRefused(parsed.id, parsed.message);
            this.acknowledged(parsed.id);
          }
        }
        // A refused hello keeps this machine out until it's fixed: say why.
        if (parsed.code === "unsupported_version" || parsed.id === this.helloId)
          this.lastError = parsed.message;
        // The room couldn't store a message, or refused the hello (or a message it couldn't tell apart) for its
        // limits: reconnect with backoff, which replays the outbox (the room ignores ids it already applied).
        // Waiting on an open socket would retry nothing until it drops.
        if (parsed.code === "internal" || parsed.code === "rate_limited")
          this.ws?.close(4000, "retrying after a room error");
        return;
      }
      case "pong":
        return;
      case "warning":
        // The room applied the message but changed it (a change set over its limit, trimmed): say so.
        this.o.log(`sync: the room took ${parsed.id} with a warning: ${parsed.code} ${parsed.message}`);
        return;
    }
  }

  /**
   * The room refused a claim_create with an error (its limit on claims, say): the caller still waiting hears so,
   * and a claim kept provisionally (offline, or after the wait timed out) is dropped.
   */
  private claimRefused(id: string, message: string): void {
    const reason = intentLine(message) || "refused";
    const waiter = this.waiting.get(id);
    this.waiting.delete(id);
    if (waiter) waiter({ type: "refused", reason });
    else this.o.engine.revokeClaim(syncClaimId(this.o.machineId, id), `refused by the team room: ${reason}`);
  }

  /** Hands other machines' lanes, change sets and claims to the engine. */
  private mirror(): Promise<void> {
    // Only lanes synced the way this machine syncs can be compared: the same key, or plain names on both sides.
    const key = this.o.hasher?.fingerprint ?? null;
    const others = this.room.lanes.filter((l) => l.machineId !== this.o.machineId);
    const lanes = others.filter((l) => (l.keyFingerprint ?? null) === key);
    this.otherKeyLanes = others.filter(
      (l) => (l.keyFingerprint ?? null) !== key && l.status !== "stale" && l.status !== "merged",
    ).length;
    const twin = (l: SyncedLane) => lanes.some((o) => o.id !== l.id && o.label === l.label);
    // Names and intents written on other machines reach this machine's agents: names keep to git-ref
    // characters (so they read as names), intents to one short line (agent text quotes them as notes).
    const remote: RemoteLane[] = lanes.map((l) => {
      const cs = this.room.changeSets.find((c) => c.laneId === l.id);
      const login = l.owner.login ? remoteName(l.owner.login) : null;
      return {
        id: l.id,
        label: `${remoteName(l.label)} (${login || l.machineId.slice(0, 8)}${twin(l) ? `, ${l.machineId.slice(0, 6)}` : ""})`,
        machineId: l.machineId,
        owner: login,
        branch: l.branch === null ? null : remoteName(l.branch),
        baseRef: remoteName(l.baseRef),
        status: l.status,
        agents: l.agents.map(({ intent, ...a }) => (intent ? { ...a, intent: intentLine(intent) } : a)),
        changedSymbols: cs?.symbolChanges.length ?? 0,
        changedFiles: cs?.files.length ?? 0,
      };
    });
    const remoteIds = new Set(remote.map((l) => l.id));
    return this.o.engine.setRemote({
      lanes: remote,
      changeSets: this.room.changeSets.filter((c) => remoteIds.has(c.laneId)) as LaneChangeSet[],
      claims: this.room.claims
        .filter((c) => remoteIds.has(c.laneId))
        .map((c) => (intentLine(c.intent) === c.intent ? c : { ...c, intent: intentLine(c.intent) })),
    });
  }

  private syncedLane(
    lane: ReturnType<Engine["localLanes"]>[number]["lane"],
    agents: ReturnType<Engine["localLanes"]>[number]["agents"],
  ): SyncedLane {
    const h = this.o.hasher;
    return {
      id: syncLaneId(this.o.machineId, lane.id),
      machineId: this.o.machineId,
      label: h ? h.token(lane.label) : lane.label,
      branch: h && lane.branch ? h.token(lane.branch) : lane.branch,
      baseRef: h ? h.token(lane.baseRef) : lane.baseRef,
      baseCommit: lane.baseCommit,
      headCommit: lane.headCommit,
      owner: {},
      agents: agents.map((a) => ({
        sessionId: a.sessionId,
        kind: a.kind,
        ...(this.o.shareIntents && !this.o.hasher && a.intent ? { intent: intentLine(a.intent) } : {}),
      })),
      lastActivityAt: lane.lastActivityAt,
      status: lane.status,
      ...(h ? { keyFingerprint: h.fingerprint } : {}),
    };
  }

  /** The change set as the room may see it: room lane ids, no signature text or local ranges. */
  private syncedChangeSet(roomLaneId: string, plain: LaneChangeSet): SyncedChangeSet {
    const cs = this.o.hasher ? this.o.hasher.changeSet(plain) : plain;
    return SyncedChangeSetSchema.parse({
      ...cs,
      laneId: roomLaneId,
      symbolChanges: cs.symbolChanges.map((c) => ({ ...c, laneId: roomLaneId })),
      referencesAdded: cs.referencesAdded.map((r) => ({ ...r, laneId: roomLaneId })),
    });
  }

  /** A claim target as the room may see it; null when hashed mode can't express it. */
  private syncedTarget(target: ClaimTarget): ClaimTarget | null {
    const h = this.o.hasher;
    if (!h) return target;
    if (target.type === "symbol") return { type: "symbol", symbolId: h.symbolId(target.symbolId) };
    const glob = h.glob(target.glob);
    return glob ? { type: "path", glob } : null;
  }

  private readonly arbiter: ClaimArbiter = {
    request: (req) => {
      const target = this.syncedTarget(req.target);
      const msg: ClientMessage = {
        id: randomUUID(),
        type: "claim_create",
        laneId: syncLaneId(this.o.machineId, req.laneId),
        ...(req.sessionId ? { sessionId: req.sessionId } : {}),
        target: target ?? req.target,
        intent: this.o.hasher ? this.o.hasher.token(req.intent) : req.intent,
        mode: req.mode,
        ttlMinutes: req.ttlMinutes,
      };
      // The id the room will give the claim, so a provisional claim keeps it once the room accepts.
      const provisional: Claim = {
        id: syncClaimId(this.o.machineId, msg.id),
        laneId: req.laneId,
        target: req.target,
        intent: req.intent,
        mode: req.mode,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + req.ttlMinutes * 60_000).toISOString(),
      };
      // A glob that can't be hashed (a wildcard inside a name) stays on this machine, unarbitrated.
      if (!target) return Promise.resolve({ ok: true, claim: provisional });
      this.enqueue(msg);
      if (this.state !== "online") return Promise.resolve({ ok: true, claim: provisional });
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.waiting.delete(msg.id);
          resolve({ ok: true, claim: provisional });
        }, this.o.claimTimeoutMs ?? 3000);
        this.waiting.set(msg.id, (r) => {
          clearTimeout(timer);
          if (r.type === "refused") return resolve({ ok: false, reason: r.reason });
          // The local copy keeps the plain target and intent; a conflict comes back in names this machine knows.
          if (r.ok && r.claim)
            resolve({
              ok: true,
              claim: { ...r.claim, laneId: req.laneId, target: req.target, intent: req.intent },
            });
          else if (r.conflict)
            resolve({
              ok: false,
              conflict: this.o.hasher ? unhashDeep(r.conflict, this.o.hasher.dictionary) : r.conflict,
            });
          else resolve({ ok: true, claim: provisional });
        });
      });
    },
    released: (ids) => {
      for (const claimId of ids) this.enqueue({ id: randomUUID(), type: "claim_release", claimId });
    },
    renewed: (ids, ttlMinutes) => {
      for (const claimId of ids) this.enqueue({ id: randomUUID(), type: "claim_renew", claimId, ttlMinutes });
    },
  };
}

/**
 * A name from another machine (lane label, branch, login) in git-ref characters, at most 60 of them. Hash tokens
 * (`~…`, hashed mode) pass unchanged, so they still turn back into names this machine knows.
 */
export function remoteName(text: string): string {
  return text.replace(/[^\p{L}\p{N}_.~/-]+/gu, "-").slice(0, 60) || "-";
}

/**
 * An intent as it is synced, both ways: one line (the room refuses control characters, and a prompt often has
 * several lines) of at most 120 characters.
 */
export function intentLine(text: string): string {
  const line = text.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/**
 * What a published lane is: everything but its activity time, its owner (the room fills that in from the sign-in)
 * and when its change set was computed. Key order doesn't matter (the room's copy went through its schema).
 */
function laneFingerprint(lane: SyncedLane, changeSet: SyncedChangeSet): string {
  const { lastActivityAt: _l, owner: _o, ...stable } = lane;
  const { computedAt: _c, ...stableCs } = changeSet;
  return hex16(canonicalJson([stable, stableCs]));
}

function emptyChangeSet(laneId: string, baseCommit: string): SyncedChangeSet {
  return {
    laneId,
    baseCommit,
    computedAt: new Date().toISOString(),
    files: [],
    symbolChanges: [],
    referencesAdded: [],
    special: [],
  };
}
