// Team sync protocol (PLAN.md §17): JSON messages over a WebSocket between each machine's daemon and the
// repository's room in the cloud. What leaves a machine is metadata only: lanes, symbol ids, hashes, file
// paths and line numbers, claims and clashes. Never source text, signature text, diffs or prompts.
import { z } from "zod";
import { hex16 } from "./hash.ts";
import {
  AgentKindSchema,
  ClaimModeSchema,
  ClaimSchema,
  ClaimTargetSchema,
  ClashSchema,
  FileChangeSchema,
  LaneStatusSchema,
  ReferenceAddedSchema,
  SpecialChangeSchema,
  SymbolChangeSchema,
} from "./model.ts";

export const PROTOCOL_VERSION = 1;
/** The room accepts this version and the one before it. */
export const MIN_PROTOCOL_VERSION = 1;

/** A lane's id in the room: local lane ids are only unique per machine. */
export function syncLaneId(machineId: string, localLaneId: string): string {
  return hex16(`${machineId}:${localLaneId}`);
}

/** A claim's id in the room, derived from the claim_create message id (so an offline claim keeps its id). */
export function syncClaimId(machineId: string, messageId: string): string {
  return hex16(`${machineId}:${messageId}`);
}

/**
 * Text that other machines show to their agents and people: one line, no control characters, bounded. A lane label
 * from a teammate's machine must not be able to smuggle instructions into an agent's context.
 */
export const plainText = (max: number) =>
  z.string().max(max).refine(isPlainLine, "a single line without control characters");

/** No control characters (newlines, tabs, escape sequences). */
function isPlainLine(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}
const Id = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[\w.:-]+$/);
const Hash = z.string().max(64);
const Timestamp = z.iso.datetime();

export const SyncedAgentSchema = z.object({
  sessionId: plainText(128).min(1),
  kind: AgentKindSchema,
  /** Only sent when the user opts in (`sync.shareIntents`). */
  intent: plainText(200).optional(),
});
export type SyncedAgent = z.infer<typeof SyncedAgentSchema>;

/** A lane as the room sees it: no worktree path (it names the user's directories). */
export const SyncedLaneSchema = z.object({
  id: Id,
  machineId: Id,
  label: plainText(100),
  branch: plainText(200).nullable(),
  baseRef: plainText(200),
  baseCommit: Hash,
  headCommit: Hash.nullable(),
  owner: z.object({ login: plainText(39).optional() }).default({}),
  agents: z.array(SyncedAgentSchema).max(50).default([]),
  lastActivityAt: Timestamp,
  status: LaneStatusSchema,
  /** Hashed-metadata sync: the team key's fingerprint (absent when names are sent plain). */
  keyFingerprint: z
    .string()
    .regex(/^[0-9a-f]{16}$/)
    .optional(),
});
export type SyncedLane = z.infer<typeof SyncedLaneSchema>;

/**
 * A change set without anything that could contain code: signature text and local line ranges of symbols are
 * dropped (zod strips unknown keys, so parsing a local change set yields the synced one).
 */
export const SyncedSymbolChangeSchema = SymbolChangeSchema.omit({ signatureText: true, range: true });
export const SyncedChangeSetSchema = z.object({
  laneId: Id,
  baseCommit: Hash,
  computedAt: Timestamp,
  files: z.array(FileChangeSchema).max(20_000),
  symbolChanges: z.array(SyncedSymbolChangeSchema).max(20_000),
  referencesAdded: z.array(ReferenceAddedSchema).max(50_000),
  special: z.array(SpecialChangeSchema).max(5_000),
});
export type SyncedChangeSet = z.infer<typeof SyncedChangeSetSchema>;

/** Every string in a synced change set (paths, symbol ids, names) is one bounded line, like lane labels. */
function plainStrings(value: unknown, max = 2048): boolean {
  if (typeof value === "string") return value.length <= max && isPlainLine(value);
  if (Array.isArray(value)) return value.every((v) => plainStrings(v, max));
  if (value && typeof value === "object") return Object.values(value).every((v) => plainStrings(v, max));
  return true;
}
const CheckedChangeSetSchema = SyncedChangeSetSchema.refine((cs) => plainStrings(cs), {
  message: "change set strings must be single lines of at most 2048 characters",
});

/** Every client message carries an id; the room ignores ids it has already applied (offline replay). */
const Msg = z.object({ id: Id });

/** Largest client message the room accepts (bytes); a change set must fit in one storage value (2 MB). */
export const MAX_SYNC_MESSAGE_BYTES = 1_500_000;

export const ClientMessageSchema = z.discriminatedUnion("type", [
  Msg.extend({
    type: z.literal("hello"),
    protocolVersion: z.number().int(),
    machineId: Id,
    clientVersion: plainText(32),
    lanes: z.array(SyncedLaneSchema).max(200),
  }),
  Msg.extend({ type: z.literal("lane_update"), lane: SyncedLaneSchema, changeSet: CheckedChangeSetSchema }),
  Msg.extend({ type: z.literal("lane_remove"), laneId: Id }),
  Msg.extend({
    type: z.literal("claim_create"),
    laneId: Id,
    sessionId: plainText(128).optional(),
    target: ClaimTargetSchema,
    intent: plainText(500).min(1),
    mode: ClaimModeSchema,
    ttlMinutes: z
      .number()
      .int()
      .min(1)
      .max(24 * 60),
  }),
  Msg.extend({ type: z.literal("claim_release"), claimId: Id }),
  Msg.extend({
    type: z.literal("claim_renew"),
    claimId: Id,
    ttlMinutes: z.number().int().min(1).max(1440),
  }),
  Msg.extend({ type: z.literal("clash_ack"), clashId: Id }),
  Msg.extend({
    type: z.literal("session_event"),
    laneId: Id,
    sessionId: plainText(128).min(1),
    kind: AgentKindSchema,
    event: z.enum(["start", "end", "active"]),
    intent: plainText(200).optional(),
  }),
  Msg.extend({ type: z.literal("ping") }),
  /** Read-only observers (the dashboard): the room state, then every delta; no machine, no changes. */
  Msg.extend({ type: z.literal("watch") }),
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;
export type ClientMessageType = ClientMessage["type"];

export const RoomStateSchema = z.object({
  lanes: z.array(SyncedLaneSchema),
  changeSets: z.array(SyncedChangeSetSchema),
  claims: z.array(ClaimSchema),
  clashes: z.array(ClashSchema),
});
export type RoomState = z.infer<typeof RoomStateSchema>;

/** Incremental room changes; every field is optional and lists only what changed. */
export const DeltaSchema = z.object({
  lanes: z.array(SyncedLaneSchema).optional(),
  removedLanes: z.array(z.string()).optional(),
  changeSets: z.array(SyncedChangeSetSchema).optional(),
  claims: z.array(ClaimSchema).optional(),
  removedClaims: z.array(z.string()).optional(),
  clashes: z.array(ClashSchema).optional(),
  resolvedClashes: z.array(z.string()).optional(),
});
export type Delta = z.infer<typeof DeltaSchema>;

/** A client's copy of the room after a delta (what the room itself holds after the same change). */
export function applyDelta(state: RoomState, d: Delta): RoomState {
  const merge = <T>(
    list: T[],
    items: T[] | undefined,
    key: (x: T) => string,
    removed: readonly string[] = [],
  ) => {
    const map = new Map(list.map((x) => [key(x), x]));
    for (const x of items ?? []) map.set(key(x), x);
    for (const id of removed) map.delete(id);
    return [...map.values()];
  };
  return {
    lanes: merge(state.lanes, d.lanes, (l) => l.id, d.removedLanes),
    changeSets: merge(state.changeSets, d.changeSets, (c) => c.laneId, d.removedLanes),
    // A removed lane takes its claims with it.
    claims: merge(state.claims, d.claims, (c) => c.id, d.removedClaims).filter(
      (c) => !d.removedLanes?.includes(c.laneId),
    ),
    clashes: merge(state.clashes, d.clashes, (c) => c.id, d.resolvedClashes),
  };
}

export const ErrorCodeSchema = z.enum([
  "bad_message",
  "unsupported_version",
  "not_found",
  "forbidden",
  "rate_limited",
  "internal",
]);

export const ServerMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("welcome"), roomVersion: z.number().int(), serverTime: z.string() }),
  z.object({ type: z.literal("room_state"), version: z.number().int(), state: RoomStateSchema }),
  z.object({ type: z.literal("delta"), version: z.number().int(), delta: DeltaSchema }),
  /** Acknowledges a client message by id once it is applied (the outbox can drop it). */
  z.object({ type: z.literal("ack"), id: z.string() }),
  z.object({
    type: z.literal("claim_result"),
    id: z.string(),
    ok: z.boolean(),
    claim: ClaimSchema.optional(),
    conflict: z.object({ claim: ClaimSchema, laneLabel: z.string() }).optional(),
  }),
  z.object({
    type: z.literal("error"),
    id: z.string().optional(),
    code: ErrorCodeSchema,
    message: z.string(),
  }),
  z.object({ type: z.literal("pong"), id: z.string() }),
]);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;
