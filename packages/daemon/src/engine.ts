// The daemon's brain, independent of sockets and watchers: lanes, change sets, clashes, claims, sessions.
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type ChangeContext,
  computeChangeSet,
  createChangeContext,
  defaultBase,
  emptyChangeSet,
  gitCommonDir,
  listWorktrees,
  mergeTree,
  type PendingEdit,
  projectEdit,
  revParse,
  runGit,
} from "@lanekeeper/analysis";
import {
  type AgentKind,
  type Claim,
  type ClaimTarget,
  type Clash,
  DEFAULT_CONFIG,
  type Decision,
  type LaneChangeSet,
  type LanekeeperConfig,
  LanekeeperConfigSchema,
  laneIdFor,
  type MergePlan,
  parseDuration,
  parseSymbolId,
  repoIdFromCommonDir,
  repoIdFromRemote,
  SEVERITY_RANK,
  type Severity,
  symbolNamed,
} from "@lanekeeper/protocol";
import {
  claimTargetsOverlap,
  decide,
  detectClashes,
  type LaneInfo,
  pairKey,
  planItemSize,
  planMerge,
  rulesConfigFrom,
} from "@lanekeeper/rules";
import { type LaneRecord, type SessionRecord, Store } from "@lanekeeper/store";
import { parse as parseYaml } from "yaml";

export interface EngineOptions {
  repoRoot: string;
  machineId?: string;
  now?: () => Date;
  log?: (msg: string) => void;
}

export interface LaneStatus extends LaneRecord {
  agents: { sessionId: string; kind: AgentKind; intent?: string; lastSeenAt: string }[];
  changedSymbols: number;
  changedFiles: number;
}

export interface StatusResult {
  repoId: string;
  base: string;
  baseCommit: string;
  mode: LanekeeperConfig["mode"];
  lanes: LaneStatus[];
  clashes: Clash[];
  claims: Claim[];
  configError: string | null;
  /** The caller's lane when `status` was asked with a cwd inside a worktree. */
  laneId: string | null;
}

/** Lane id → label, sent along with clashes so clients can name lanes in messages. */
export type LaneLabels = Record<string, string>;

export interface CheckEditResult {
  laneId: string;
  labels: LaneLabels;
  decision: Decision;
  /** Open clashes involving the lane after the edit. */
  clashes: Clash[];
  /** Clashes the edit would create (absent before it). */
  introduced: Clash[];
}

export type ClaimResult =
  | { ok: true; claim: Claim }
  | { ok: false; conflict: { claim: Claim; laneLabel: string } };

const LANE_IDLE_MS = 15 * 60_000;
const LANE_STALE_MS = 24 * 60 * 60_000;

/** Loads `.lanekeeper/config.yml` (or `path`); an invalid file falls back to defaults and reports why (fail open). */
export function loadConfig(
  repoRoot: string,
  path = join(repoRoot, ".lanekeeper", "config.yml"),
): { config: LanekeeperConfig; error: string | null } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { config: DEFAULT_CONFIG, error: null };
    return { config: DEFAULT_CONFIG, error: String(err) };
  }
  try {
    const parsed = LanekeeperConfigSchema.safeParse(parseYaml(text) ?? {});
    if (parsed.success) return { config: parsed.data, error: null };
    return {
      config: DEFAULT_CONFIG,
      error: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "),
    };
  } catch (err) {
    return {
      config: DEFAULT_CONFIG,
      error: `invalid YAML: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function repoIdentity(repoRoot: string, commonDir: string): Promise<string> {
  const r = await runGit(["config", "--get", "remote.origin.url"], { cwd: repoRoot, okCodes: [0, 1] });
  const url = r.stdout.trim();
  return url ? repoIdFromRemote(url) : repoIdFromCommonDir(commonDir);
}

/** Real path of `path`, resolving the nearest existing ancestor (new files and dirs don't exist yet). */
function canonicalPath(path: string): string {
  let head = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const parent = dirname(head);
      if (parent === head) return resolve(path);
      tail.push(basename(head));
      head = parent;
    }
  }
}

export class Engine {
  readonly repoRoot: string;
  readonly commonDir: string;
  readonly repoId: string;
  readonly store: Store;
  readonly machineId: string;
  config: LanekeeperConfig;
  configError: string | null;
  base = "";
  baseCommit = "";
  private ctx: ChangeContext | null = null;
  private readonly lanes = new Map<string, LaneRecord>();
  private readonly changeSets = new Map<string, LaneChangeSet>();
  private readonly snapshots = new Map<string, string>();
  private readonly now: () => Date;
  private readonly log: (msg: string) => void;
  /** Refreshes and rebuilds run one at a time so their clash writes never interleave. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Bumped whenever inputs to clash detection change (refresh, claims, clash states). */
  private generation = 0;
  /** checkEdit's "before" clashes per lane, valid while the generation and change set are unchanged. */
  private readonly beforeCache = new Map<
    string,
    { generation: number; current: LaneChangeSet; clashes: Clash[] }
  >();
  private lastOpened: Clash[] = [];

  private constructor(opts: EngineOptions, commonDir: string, repoId: string, store: Store) {
    this.repoRoot = opts.repoRoot;
    this.commonDir = commonDir;
    this.repoId = repoId;
    this.store = store;
    this.machineId = opts.machineId ?? "local";
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? (() => {});
    const { config, error } = loadConfig(opts.repoRoot);
    this.config = config;
    this.configError = error;
    if (error) this.log(`config: ${error} (using defaults)`);
  }

  static async open(opts: EngineOptions): Promise<Engine> {
    const commonDir = await gitCommonDir(opts.repoRoot);
    const repoId = await repoIdentity(opts.repoRoot, commonDir);
    const store = Store.open(join(commonDir, "lanekeeper"));
    const engine = new Engine(opts, commonDir, repoId, store);
    for (const lane of store.listLanes()) engine.lanes.set(lane.id, lane);
    await engine.syncBase();
    await engine.syncWorktrees();
    return engine;
  }

  close(): void {
    this.store.close();
  }

  private iso(): string {
    return this.now().toISOString();
  }

  /** Runs `fn` after every earlier queued refresh/rebuild has finished. */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Waits for queued work to finish (used on shutdown). */
  idle(): Promise<void> {
    return this.queue.then(() => undefined);
  }

  /**
   * Re-resolves the base ref; rebuilds the symbol index when it moved (or when forced). The new context is
   * swapped in only once built, so readers never see a missing index. Returns true when it changed.
   */
  async syncBase(force = false): Promise<boolean> {
    const base = await defaultBase(this.repoRoot, this.config.base);
    const commit = await revParse(this.repoRoot, base);
    if (this.ctx && commit === this.baseCommit && !force) return false;
    const ctx = await createChangeContext(this.repoRoot, commit, this.config, this.store.parseCache());
    this.base = base;
    this.baseCommit = commit;
    this.ctx = ctx;
    return true;
  }

  private context(): ChangeContext {
    if (!this.ctx) throw new Error("engine not initialised");
    return this.ctx;
  }

  /** Adds lanes for new worktrees and drops lanes whose worktree is gone. */
  async syncWorktrees(): Promise<void> {
    const worktrees = (await listWorktrees(this.repoRoot)).filter((w) => !w.bare && !w.prunable);
    const seen = new Set<string>();
    for (const w of worktrees) {
      const id = laneIdFor(this.repoId, w.path, w.branch);
      seen.add(id);
      const existing = this.lanes.get(id);
      const lane: LaneRecord = {
        id,
        worktreePath: w.path,
        label: w.isMain ? (w.branch ?? "main") : basename(w.path),
        branch: w.branch,
        baseRef: this.base,
        baseCommit: this.baseCommit,
        headCommit: w.head,
        status: existing?.status ?? "active",
        lastActivityAt: existing?.lastActivityAt ?? this.iso(),
        machineId: this.machineId,
      };
      this.lanes.set(id, lane);
      this.store.upsertLane(lane);
    }
    for (const id of [...this.lanes.keys()]) {
      if (seen.has(id)) continue;
      this.lanes.delete(id);
      this.changeSets.delete(id);
      this.store.removeLane(id);
    }
  }

  /** The lane whose worktree contains `path` (longest match, so nested worktrees resolve correctly). */
  laneFor(path: string): LaneRecord | null {
    const real = canonicalPath(path);
    let best: LaneRecord | null = null;
    for (const lane of this.lanes.values()) {
      const root = lane.worktreePath;
      if ((real === root || real.startsWith(root + sep)) && (!best || root.length > best.worktreePath.length))
        best = lane;
    }
    return best;
  }

  /** Clash ids each agent session has already been told about, so every clash reaches it once. */
  private readonly notified = new Map<string, Set<string>>();

  /** The clashes in `clashes` this session hasn't heard about yet; marks them as heard. */
  private unheard(sessionId: string | undefined, clashes: Clash[]): Clash[] {
    if (!sessionId) return clashes;
    let seen = this.notified.get(sessionId);
    if (!seen) {
      // Sessions that crash never send SessionEnd; keep the record bounded by forgetting the oldest.
      if (this.notified.size >= 500) this.notified.delete(this.notified.keys().next().value!);
      seen = new Set();
      this.notified.set(sessionId, seen);
    }
    const fresh = clashes.filter((c) => !seen.has(c.id));
    for (const c of fresh) seen.add(c.id);
    return fresh;
  }

  private requireLane(cwd: string): LaneRecord {
    const lane = this.laneFor(cwd);
    if (!lane)
      throw Object.assign(new Error(`${cwd} is not inside a worktree of ${this.repoRoot}`), {
        code: "NO_LANE",
      });
    return lane;
  }

  private laneInfos(): LaneInfo[] {
    return [...this.lanes.values()].map((l) => ({ id: l.id, label: l.label, baseRef: l.baseRef }));
  }

  private touch(lane: LaneRecord): void {
    lane.lastActivityAt = this.iso();
    lane.status = "active";
    this.store.upsertLane(lane);
  }

  /** Recomputes change sets (all lanes, or the given ones) and the clash set. Serialized. */
  refresh(laneIds?: readonly string[]): Promise<void> {
    return this.serial(() => this.refreshNow(laneIds));
  }

  private async refreshNow(laneIds?: readonly string[]): Promise<void> {
    const ctx = this.context();
    const targets = laneIds
      ? laneIds.map((id) => this.lanes.get(id)).filter((l): l is LaneRecord => !!l)
      : [...this.lanes.values()];
    await Promise.all(
      targets.map(async (lane) => {
        try {
          const result = await computeChangeSet(lane.id, lane.worktreePath, ctx);
          this.changeSets.set(lane.id, result.changeSet);
          if (!result.cached) this.snapshots.set(lane.id, result.snapshot);
        } catch (err) {
          this.log(`lane ${lane.label}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );
    this.updateLaneStatuses();
    this.lastOpened = await this.recomputeClashes();
  }

  private updateLaneStatuses(): void {
    const now = this.now().getTime();
    for (const lane of this.lanes.values()) {
      const idle = now - Date.parse(lane.lastActivityAt);
      const status = idle > LANE_STALE_MS ? "stale" : idle > LANE_IDLE_MS ? "idle" : "active";
      if (status !== lane.status) {
        lane.status = status;
        this.store.upsertLane(lane);
      }
    }
  }

  /** Conflicted paths from `git merge-tree` for lane pairs that touch the same files. */
  private async mergeConflicts(sets: readonly LaneChangeSet[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    const jobs: Promise<void>[] = [];
    for (let i = 0; i < sets.length; i++) {
      for (let j = i + 1; j < sets.length; j++) {
        const a = sets[i]!;
        const b = sets[j]!;
        const sa = this.snapshots.get(a.laneId);
        const sb = this.snapshots.get(b.laneId);
        const files = new Set(a.files.map((f) => f.path));
        if (!sa || !sb || !b.files.some((f) => files.has(f.path))) continue;
        jobs.push(
          mergeTree(this.repoRoot, sa, sb).then(
            (r) => void out.set(pairKey(a.laneId, b.laneId), r.conflictedPaths),
            (err: unknown) => this.log(`merge-tree ${a.laneId}/${b.laneId}: ${String(err)}`),
          ),
        );
      }
    }
    await Promise.all(jobs);
    return out;
  }

  private detect(
    sets: readonly LaneChangeSet[],
    inputs: { claims: Claim[]; previous: Clash[]; mergeConflicts?: Map<string, string[]> },
  ): Clash[] {
    return detectClashes(sets, inputs.claims, rulesConfigFrom(this.config), {
      now: this.iso(),
      lanes: this.laneInfos(),
      previous: inputs.previous,
      ...(inputs.mergeConflicts ? { mergeConflicts: inputs.mergeConflicts } : {}),
    });
  }

  /** Recomputes and stores the clash set; returns the clashes that are new. */
  private async recomputeClashes(): Promise<Clash[]> {
    const sets = [...this.changeSets.values()].filter((cs) => this.lanes.has(cs.laneId));
    const previous = this.store.listClashes();
    const clashes = this.detect(sets, {
      claims: this.store.listClaims(this.iso()),
      previous,
      mergeConflicts: await this.mergeConflicts(sets),
    });
    this.store.replaceClashes(clashes);
    this.generation++;
    const before = new Set(previous.map((c) => c.id));
    const now = new Set(clashes.map((c) => c.id));
    const opened = clashes.filter((c) => !before.has(c.id));
    for (const c of opened) {
      this.store.appendEvent({
        type: "clash.open",
        laneId: c.lanes[1],
        data: { id: c.id, rule: c.rule, severity: c.severity },
      });
    }
    for (const c of previous) {
      if (!now.has(c.id))
        this.store.appendEvent({
          type: "clash.resolve",
          laneId: c.lanes[1],
          data: { id: c.id, rule: c.rule },
        });
    }
    return opened;
  }

  status(cwd?: string): StatusResult {
    const sessions = this.store.listSessions();
    const lanes = [...this.lanes.values()]
      .map((l) => {
        const cs = this.changeSets.get(l.id);
        return {
          ...l,
          agents: sessions
            .filter((s) => s.laneId === l.id)
            .map((s) => ({
              sessionId: s.id,
              kind: s.kind,
              lastSeenAt: s.lastSeenAt,
              ...(s.intent ? { intent: s.intent } : {}),
            })),
          changedSymbols: cs?.symbolChanges.length ?? 0,
          changedFiles: cs?.files.length ?? 0,
        };
      })
      .sort((a, b) => (a.label < b.label ? -1 : 1));
    return {
      repoId: this.repoId,
      base: this.base,
      baseCommit: this.baseCommit,
      mode: this.config.mode,
      lanes,
      clashes: this.clashes({}),
      claims: this.listClaims(),
      configError: this.configError,
      laneId: cwd ? (this.laneFor(cwd)?.id ?? null) : null,
    };
  }

  clashes(p: { cwd?: string; all?: boolean; severity?: Severity; since?: string }): Clash[] {
    return this.selectClashes(p.cwd ? this.laneFor(p.cwd) : null, p);
  }

  /** Clashes of `lane` (all lanes when null), worst first. */
  private selectClashes(
    lane: LaneRecord | null,
    p: { all?: boolean; severity?: Severity; since?: string; file?: string },
  ): Clash[] {
    return this.store
      .listClashes()
      .filter(
        (c) =>
          (p.all || c.state === "open") &&
          (!lane || c.lanes.includes(lane.id)) &&
          (!p.severity || SEVERITY_RANK[c.severity] >= SEVERITY_RANK[p.severity]) &&
          (!p.since || c.lastSeenAt >= p.since) &&
          (!p.file || c.files.includes(p.file)),
      )
      .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.confidence - a.confidence);
  }

  /** Accepts a full clash id or a unique prefix (as printed by the CLI). */
  private findClash(idOrPrefix: string): Clash | null {
    const all = this.store.listClashes();
    const exact = all.find((c) => c.id === idOrPrefix);
    if (exact) return exact;
    const matches = all.filter((c) => c.id.startsWith(idOrPrefix));
    return matches.length === 1 ? matches[0]! : null;
  }

  ack(idOrPrefix: string): boolean {
    return this.setState(idOrPrefix, "acknowledged");
  }

  suppress(idOrPrefix: string): boolean {
    return this.setState(idOrPrefix, "suppressed");
  }

  private setState(idOrPrefix: string, state: "acknowledged" | "suppressed"): boolean {
    const clash = this.findClash(idOrPrefix);
    if (!clash) return false;
    this.store.setClashState(clash.id, state);
    this.generation++;
    this.store.appendEvent({
      type: state === "acknowledged" ? "clash.ack" : "clash.suppress",
      data: { id: clash.id, rule: clash.rule },
    });
    return true;
  }

  explain(idOrPrefix: string): (Clash & { laneLabels: string[] }) | null {
    const clash = this.findClash(idOrPrefix);
    if (!clash) return null;
    return { ...clash, laneLabels: clash.lanes.map((id) => this.lanes.get(id)?.label ?? id) };
  }

  /**
   * Clashes the lane would have after `edit`, computed in memory. "Introduced" are the ones that don't exist
   * now; only those can block (block mode) or be announced to the agent.
   */
  async checkEdit(p: { cwd: string; sessionId?: string; edit: PendingEdit }): Promise<CheckEditResult> {
    const lane = this.requireLane(p.cwd);
    const ctx = this.context();
    // One consistent snapshot of every lane's change set: "before" and "after" differ only by this edit, so
    // a refresh landing mid-check can't make old clashes look introduced. A lane not analyzed yet (or whose
    // analysis failed) starts from an empty change set; a background refresh fills it in.
    const current =
      this.changeSets.get(lane.id) ??
      (() => {
        void this.refresh([lane.id]).catch((err: unknown) =>
          this.log(`refresh ${lane.label}: ${String(err)}`),
        );
        return emptyChangeSet(lane.id, this.baseCommit);
      })();
    const others = [...this.changeSets.values()].filter(
      (cs) => cs.laneId !== lane.id && this.lanes.has(cs.laneId),
    );
    const projected = await projectEdit(current, lane.worktreePath, ctx, {
      ...p.edit,
      file: isAbsolute(p.edit.file) ? canonicalPath(p.edit.file) : p.edit.file,
    });
    const involves = (c: Clash) => c.lanes.includes(lane.id) && c.state === "open";
    const inputs = { claims: this.store.listClaims(this.iso()), previous: this.store.listClashes() };
    const cached = this.beforeCache.get(lane.id);
    const before =
      cached && cached.generation === this.generation && cached.current === current
        ? cached.clashes
        : this.detect([current, ...others], inputs).filter(involves);
    this.beforeCache.set(lane.id, { generation: this.generation, current, clashes: before });
    const after = this.detect([projected, ...others], inputs).filter(involves);
    const existing = new Set(before.map((c) => c.id));
    const introduced = after.filter((c) => !existing.has(c.id));
    const decision = decide(lane.id, after, this.config.mode, {
      introduced: new Set(introduced.map((c) => c.id)),
    });
    this.store.appendEvent({
      type: "edit.checked",
      laneId: lane.id,
      sessionId: p.sessionId ?? null,
      data: {
        decision: decision.kind,
        introduced: introduced.map((c) => ({ id: c.id, rule: c.rule, severity: c.severity })),
      },
    });
    this.unheard(p.sessionId, introduced);
    return { laneId: lane.id, labels: this.labels(), decision, clashes: after, introduced };
  }

  /** An edit happened in a lane: recompute it now and renew the session's claims. */
  async recordEdit(p: {
    cwd: string;
    sessionId?: string;
  }): Promise<{ clashes: Clash[]; labels: LaneLabels }> {
    const lane = this.requireLane(p.cwd);
    this.touch(lane);
    if (p.sessionId) this.renewClaims(lane.id, p.sessionId);
    await this.refresh([lane.id]);
    // Per session: everything open on this lane it hasn't heard about (the watcher may have refreshed first).
    const clashes = p.sessionId
      ? this.unheard(p.sessionId, this.selectClashes(lane, {}))
      : this.lastOpened.filter((c) => c.lanes.includes(lane.id) && c.state === "open");
    return { clashes, labels: this.labels() };
  }

  labels(): LaneLabels {
    return Object.fromEntries([...this.lanes.values()].map((l) => [l.id, l.label]));
  }

  private renewClaims(laneId: string, sessionId: string): void {
    const ttl = parseDuration(this.config.claims.defaultTtl);
    for (const c of this.store.listClaims(this.iso())) {
      if (c.laneId === laneId && c.sessionId === sessionId)
        this.store.putClaim({ ...c, expiresAt: new Date(this.now().getTime() + ttl).toISOString() });
    }
  }

  sessionStart(p: { cwd: string; sessionId: string; kind: AgentKind; intent?: string }): SessionRecord {
    const lane = this.requireLane(p.cwd);
    this.touch(lane);
    const now = this.iso();
    const session: SessionRecord = {
      id: p.sessionId,
      laneId: lane.id,
      kind: p.kind,
      startedAt: now,
      lastSeenAt: now,
    };
    if (p.intent) session.intent = p.intent;
    this.store.upsertSession(session);
    this.store.appendEvent({
      type: "session.start",
      laneId: lane.id,
      sessionId: p.sessionId,
      data: { kind: p.kind },
    });
    return session;
  }

  /**
   * Records the session's latest intent and returns the high clashes on its lane that appeared since its
   * previous prompt, so the agent hears about each one once.
   */
  /** Records what the session is doing; unless `quiet`, also hands over high clashes it hasn't heard of. */
  sessionIntent(p: { cwd: string; sessionId: string; intent: string; kind?: AgentKind; quiet?: boolean }): {
    clashes: Clash[];
    labels: LaneLabels;
  } {
    const lane = this.requireLane(p.cwd);
    this.store.setSessionIntent(p.sessionId, lane.id, p.intent, this.iso(), p.kind);
    return {
      clashes: p.quiet ? [] : this.unheard(p.sessionId, this.selectClashes(lane, { severity: "high" })),
      labels: this.labels(),
    };
  }

  /** Ends a session: the agent disappears from the lane and its soft claims are released. */
  sessionEnd(p: { cwd: string; sessionId: string }): void {
    this.notified.delete(p.sessionId);
    const lane = this.requireLane(p.cwd);
    this.store.removeSession(p.sessionId);
    for (const c of this.store.listClaims(this.iso())) {
      if (c.sessionId === p.sessionId && c.mode === "soft") this.store.releaseClaims({ id: c.id });
    }
    this.store.appendEvent({ type: "session.end", laneId: lane.id, sessionId: p.sessionId, data: {} });
  }

  listClaims(): Claim[] {
    return this.store.listClaims(this.iso());
  }

  /** Creates a claim; exclusive claims are refused when another lane holds an overlapping exclusive claim. */
  claim(p: {
    cwd: string;
    sessionId?: string;
    target: ClaimTarget;
    intent: string;
    mode?: "soft" | "exclusive";
    ttlMinutes?: number;
  }): ClaimResult {
    const lane = this.requireLane(p.cwd);
    const mode = p.mode ?? "soft";
    const conflict = this.listClaims().find(
      (c) => c.laneId !== lane.id && c.mode === "exclusive" && claimTargetsOverlap(c.target, p.target),
    );
    if (conflict && mode === "exclusive") {
      this.store.appendEvent({
        type: "claim.conflict",
        laneId: lane.id,
        sessionId: p.sessionId ?? null,
        data: { with: conflict.id },
      });
      return {
        ok: false,
        conflict: { claim: conflict, laneLabel: this.lanes.get(conflict.laneId)?.label ?? conflict.laneId },
      };
    }
    const ttl = p.ttlMinutes ? p.ttlMinutes * 60_000 : parseDuration(this.config.claims.defaultTtl);
    const claim: Claim = {
      id: randomUUID().slice(0, 8),
      laneId: lane.id,
      target: p.target,
      intent: p.intent,
      mode,
      createdAt: this.iso(),
      expiresAt: new Date(this.now().getTime() + ttl).toISOString(),
    };
    if (p.sessionId) claim.sessionId = p.sessionId;
    this.store.putClaim(claim);
    this.generation++;
    this.store.appendEvent({
      type: "claim.create",
      laneId: lane.id,
      sessionId: p.sessionId ?? null,
      data: { id: claim.id, target: claim.target, mode },
    });
    return { ok: true, claim };
  }

  release(p: { cwd: string; claimId?: string; all?: boolean }): number {
    const lane = this.requireLane(p.cwd);
    const n = p.claimId
      ? this.store.releaseClaims({ id: p.claimId })
      : p.all
        ? this.store.releaseClaims({ laneId: lane.id })
        : 0;
    if (n > 0) this.generation++;
    if (n > 0)
      this.store.appendEvent({
        type: "claim.release",
        laneId: lane.id,
        data: { claimId: p.claimId ?? "*", count: n },
      });
    return n;
  }

  mergePlan(): MergePlan & { labels: Record<string, string> } {
    const items = [...this.lanes.values()]
      .filter((l) => (this.changeSets.get(l.id)?.files.length ?? 0) > 0)
      .map((l) => {
        const cs = this.changeSets.get(l.id)!;
        return { id: l.id, size: planItemSize(cs), createdAt: l.lastActivityAt };
      });
    const plan = planMerge(items, this.store.listClashes());
    return { ...plan, labels: Object.fromEntries([...this.lanes.values()].map((l) => [l.id, l.label])) };
  }

  /** Full rebuild: base index, worktrees and every lane. */
  reindex(): Promise<void> {
    return this.serial(async () => {
      await this.syncBase(true);
      await this.syncWorktrees();
      await this.refreshNow();
    });
  }

  /**
   * Other lanes' work on one file (and optionally one symbol name in it): the changes they made there and the
   * open clashes that involve it. Answers "is anyone else working on this?" before an agent starts.
   */
  touching(p: { cwd: string; file: string; symbol?: string }): {
    lanes: {
      laneId: string;
      label: string;
      fileStatus: string | null;
      symbols: { symbolId: string; changeType: string }[];
    }[];
    clashes: Clash[];
    labels: LaneLabels;
  } {
    const lane = this.requireLane(p.cwd);
    const abs = isAbsolute(p.file) ? canonicalPath(p.file) : join(lane.worktreePath, p.file);
    const rel = relative(lane.worktreePath, abs).split(sep).join("/");
    const named = (id: string) => !p.symbol || symbolNamed(id, p.symbol);
    const lanes = [];
    for (const cs of this.changeSets.values()) {
      const other = cs.laneId === lane.id ? undefined : this.lanes.get(cs.laneId);
      if (!other) continue;
      const file = cs.files.find((f) => f.path === rel || f.oldPath === rel);
      const symbols = cs.symbolChanges
        .filter((c) => parseSymbolId(c.symbolId)?.file === rel && named(c.symbolId))
        .map((c) => ({ symbolId: c.symbolId, changeType: c.changeType }));
      if (file || symbols.length)
        lanes.push({ laneId: cs.laneId, label: other.label, fileStatus: file?.status ?? null, symbols });
    }
    const clashes = this.selectClashes(lane, { file: rel }).filter((c) => !p.symbol || c.symbols.some(named));
    return { lanes, clashes, labels: this.labels() };
  }

  /** Paths watched for changes: every lane's worktree. */
  worktreePaths(): string[] {
    return [...this.lanes.values()].map((l) => l.worktreePath);
  }
}
