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
  type Hunk,
  LaneStatusSchema,
  ReferenceAddedSchema,
  SpecialChangeSchema,
  SymbolChangeSchema,
} from "./model.ts";
import { isPlainLine, plainText } from "./text.ts";

export { plainText } from "./text.ts";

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

/**
 * Hunks a synced file and a synced change set keep. More are collapsed, not refused (a regenerated lockfile or a
 * formatter run is a legitimate edit): touching and overlapping hunks merge first, which loses nothing, then the
 * closest neighbours. Every changed line stays covered, so R4 can over-report for such an edit but never miss one.
 */
export const MAX_HUNKS_PER_FILE = 1_000;
export const MAX_HUNKS_PER_CHANGE_SET = 20_000;
const MAX_SYNCED_FILES = 20_000;

/** The old-side lines a hunk touches, as the rules compare them (see `span` in rules/detect.ts). */
function spanOf(h: Hunk): [number, number] {
  return h.oldLines === 0
    ? [h.oldStart + 0.5, h.oldStart + 0.5]
    : [h.oldStart - 0.5, h.oldStart + h.oldLines - 0.5];
}

/** At most `max` hunks covering every line `hunks` cover (the same array when it is already small enough). */
export function collapseHunks(hunks: readonly Hunk[], max: number): readonly Hunk[] {
  if (hunks.length <= max) return hunks;
  interface Run {
    lo: number;
    hi: number;
    newLo: number;
    newHi: number;
  }
  const runs: Run[] = hunks
    .map((h) => {
      const [lo, hi] = spanOf(h);
      return { lo, hi, newLo: h.newStart, newHi: h.newStart + Math.max(0, h.newLines) };
    })
    .sort((a, b) => a.lo - b.lo);
  const join = (a: Run, b: Run): Run => ({
    lo: a.lo,
    hi: Math.max(a.hi, b.hi),
    newLo: Math.min(a.newLo, b.newLo),
    newHi: Math.max(a.newHi, b.newHi),
  });
  // Union first: touching or overlapping hunks are one region for the rules anyway.
  const union: Run[] = [];
  for (const r of runs) {
    const last = union.at(-1);
    if (last && r.lo <= last.hi) union[union.length - 1] = join(last, r);
    else union.push(r);
  }
  let out = union;
  if (union.length > max) {
    // Then close the smallest gaps until `max` regions remain.
    const gaps = union.slice(1).map((r, i) => ({ i, gap: r.lo - union[i]!.hi }));
    gaps.sort((a, b) => a.gap - b.gap || a.i - b.i);
    const merge = new Set(gaps.slice(0, union.length - max).map((g) => g.i));
    out = [];
    union.forEach((r, i) => {
      if (i > 0 && merge.has(i - 1)) out[out.length - 1] = join(out.at(-1)!, r);
      else out.push(r);
    });
  }
  return out.map((r) =>
    r.hi === r.lo
      ? { oldStart: r.lo - 0.5, oldLines: 0, newStart: r.newLo, newLines: r.newHi - r.newLo }
      : { oldStart: r.lo + 0.5, oldLines: r.hi - r.lo, newStart: r.newLo, newLines: r.newHi - r.newLo },
  );
}

/** Each file within MAX_HUNKS_PER_FILE, and the change set within MAX_HUNKS_PER_CHANGE_SET (small files keep theirs). */
function capHunks<T extends { files: { hunks: Hunk[] }[] }>(cs: T): T {
  let files = cs.files.map((f) => {
    const hunks = collapseHunks(f.hunks, MAX_HUNKS_PER_FILE);
    return hunks === f.hunks ? f : { ...f, hunks: [...hunks] };
  });
  const total = files.reduce((n, f) => n + f.hunks.length, 0);
  if (total > MAX_HUNKS_PER_CHANGE_SET) {
    // The largest share every file can have: files under it keep all their hunks (at least one each).
    const counts = files.map((f) => f.hunks.length).sort((a, b) => a - b);
    let left = MAX_HUNKS_PER_CHANGE_SET;
    let share = 1;
    for (let i = 0; i < counts.length; i++) {
      share = Math.max(1, Math.floor(left / (counts.length - i)));
      if (counts[i]! > share) break;
      left -= counts[i]!;
    }
    files = files.map((f) =>
      f.hunks.length > share ? { ...f, hunks: [...collapseHunks(f.hunks, share)] } : f,
    );
  }
  return files.every((f, i) => f === cs.files[i]) ? cs : { ...cs, files };
}

const SyncedChangeSetObject = z.object({
  laneId: Id,
  baseCommit: Hash,
  computedAt: Timestamp,
  files: z.array(FileChangeSchema).max(MAX_SYNCED_FILES),
  symbolChanges: z.array(SyncedSymbolChangeSchema).max(20_000),
  referencesAdded: z.array(ReferenceAddedSchema).max(50_000),
  special: z.array(SpecialChangeSchema).max(5_000),
});
export const SyncedChangeSetSchema = SyncedChangeSetObject.transform(capHunks);
export type SyncedChangeSet = z.infer<typeof SyncedChangeSetObject>;

/** Serialized size of one lane's change set the room keeps (ADR 0025); past it the room stores a trimmed copy. */
export const MAX_CHANGE_SET_BYTES = 1_000_000;

/** Line ranges per file tried, in turn, when a change set's files alone are over the cap. */
const SHRINK_HUNKS_PER_FILE = [100, 10, 1];

/**
 * A change set within `max` serialized characters, and what was given up to get there (nothing: the same object).
 * File-level detection comes first: every file with its line ranges, collapsed (R4 may over-report, never miss),
 * and only past that the files that fit, in order. Then, while they fit, special changes and uses (as many as
 * fit: fewer only means fewer clashes found) and symbol changes (all or none: a partial list could tell other
 * lanes a symbol was removed when it was renamed).
 */
export function shrinkChangeSet(
  cs: SyncedChangeSet,
  max = MAX_CHANGE_SET_BYTES,
): { changeSet: SyncedChangeSet; trimmed: string[] } {
  const size = (x: unknown) => JSON.stringify(x).length;
  if (size(cs) <= max) return { changeSet: cs, trimmed: [] };
  const trimmed: string[] = [];
  let out: SyncedChangeSet = { ...cs, files: [], symbolChanges: [], referencesAdded: [], special: [] };
  const fixed = size(out);
  let files = cs.files;
  for (const per of SHRINK_HUNKS_PER_FILE) {
    if (fixed + size(files) <= max) break;
    files = files.map((f) => {
      const hunks = collapseHunks(f.hunks, per);
      return hunks === f.hunks ? f : { ...f, hunks: [...hunks] };
    });
    trimmed[0] = `merged line ranges to at most ${per} per file`;
  }
  /** The longest prefix of `items` that keeps the change set within `max` (each item costs its size and a comma). */
  const fitting = <T>(items: readonly T[], used: number): T[] => {
    let n = used;
    let i = 0;
    for (; i < items.length; i++) {
      n += size(items[i]) + 1;
      if (n > max) break;
    }
    return items.slice(0, i);
  };
  if (fixed + size(files) > max) {
    const kept = fitting(files, fixed);
    trimmed.push(`left out ${files.length - kept.length} of ${files.length} files`);
    files = kept;
  }
  out = { ...out, files };
  const special = fitting(cs.special, size(out));
  if (special.length < cs.special.length)
    trimmed.push(`left out ${cs.special.length - special.length} of ${cs.special.length} special changes`);
  out = { ...out, special };
  if (cs.symbolChanges.length && size({ ...out, symbolChanges: cs.symbolChanges }) <= max)
    out = { ...out, symbolChanges: cs.symbolChanges };
  else if (cs.symbolChanges.length) trimmed.push(`left out all ${cs.symbolChanges.length} symbol changes`);
  const uses = fitting(cs.referencesAdded, size(out));
  if (uses.length < cs.referencesAdded.length)
    trimmed.push(`left out ${cs.referencesAdded.length - uses.length} of ${cs.referencesAdded.length} uses`);
  return { changeSet: { ...out, referencesAdded: uses }, trimmed };
}

/** Every string in a synced change set (paths, symbol ids, names) is one bounded line, like lane labels. */
function plainStrings(value: unknown, max = 2048): boolean {
  if (typeof value === "string") return value.length <= max && isPlainLine(value);
  if (Array.isArray(value)) return value.every((v) => plainStrings(v, max));
  if (value && typeof value === "object") return Object.values(value).every((v) => plainStrings(v, max));
  return true;
}
const CheckedChangeSetSchema = SyncedChangeSetObject.refine((cs) => plainStrings(cs), {
  message: "change set strings must be single lines of at most 2048 characters",
}).transform(capHunks);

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

/** Something the room did with a message it applied that the sender should know (the message is acknowledged). */
export const WarningCodeSchema = z.enum([
  /** The change set was over MAX_CHANGE_SET_BYTES: the room keeps and sends a trimmed copy (shrinkChangeSet). */
  "change_set_trimmed",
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
  z.object({ type: z.literal("warning"), id: z.string(), code: WarningCodeSchema, message: z.string() }),
]);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;
