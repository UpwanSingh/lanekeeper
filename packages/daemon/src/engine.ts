// The daemon's brain, independent of sockets and watchers: lanes, change sets, clashes, claims, sessions.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  baseUses,
  type ChangeContext,
  computeChangeSet,
  computeCommitChangeSet,
  createChangeContext,
  defaultBase,
  emptyChangeSet,
  gitCommonDir,
  includedPath,
  isMigrationPath,
  listWorktrees,
  mergeTree,
  type PendingEdit,
  projectEdit,
  repoSurface,
  revParse,
  runGit,
} from "@lanekeeper/analysis";
import { type CoChange, coChangedFiles, realPath } from "@lanekeeper/analysis/git";
import {
  type AgentKind,
  type Claim,
  type ClaimMode,
  type ClaimTarget,
  type Clash,
  canonicalJson,
  DEFAULT_CONFIG,
  type Decision,
  type Hasher,
  type LaneChangeSet,
  type LanekeeperConfig,
  LanekeeperConfigSchema,
  laneIdFor,
  type MergePlan,
  type ProducedPackage,
  parseDuration,
  parseSymbolId,
  type RepairBrief,
  type RepairOutcome,
  type RepoConsumers,
  RepoConsumersSchema,
  type RepoSurface,
  repoIdFromCommonDir,
  repoIdFromRemote,
  SEVERITY_RANK,
  type Severity,
  type SyncedAgent,
  type SyncedLane,
  symbolNamed,
  type TriageReport,
  tokensIn,
  unhashDeep,
} from "@lanekeeper/protocol";
import {
  type CrossRepoSurface,
  claimTargetsOverlap,
  clashUses,
  costOf,
  crossRepoClashes,
  DEFAULT_PRICING,
  decide,
  detectClashes,
  type LaneInfo,
  normalizeRoutePath,
  type OwnerRule,
  ownersFor,
  type Pricing,
  pairKey,
  parseCodeowners,
  planItemSize,
  planMerge,
  repairBrief,
  rulesConfigFrom,
  type TokenUsage,
  triage,
  withOverrides,
} from "@lanekeeper/rules";
import {
  type CiPolicy,
  EMPTY_POLICY,
  evaluateCi as evaluatePolicyCi,
  evaluateEdit as evaluatePolicyEdit,
  evaluateSpend,
  mergePolicies,
  type Policy,
  type PolicyDecision,
  parsePolicy,
  type SpendContext,
} from "@lanekeeper/rules/policy";
import {
  type AuditEvent,
  type LaneRecord,
  type SessionRecord,
  Store,
  type UsageRecord,
} from "@lanekeeper/store";
import { parse as parseYaml } from "yaml";
import { remoteName } from "./sync.ts";
import { parseUsageChunk, parseUsageImport } from "./usage.ts";

/** A file's module name: its stem, or its folder's name for an index or __init__ file (`app/crud/__init__.py`: crud). */
function moduleOf(path: string): string {
  const parts = path.split("/");
  const stem = (parts.at(-1) ?? "").replace(/\.[^.]+$/, "");
  return stem === "index" || stem === "__init__" ? (parts.at(-2) ?? stem) : stem;
}

/** Most time each of `lk repair --check --build`'s commands may take. */
const REPAIR_COMMAND_TIMEOUT_MS = 20 * 60_000;

/** Runs one of the project's own commands in the lane's worktree (the developer's machine, their config). */
function runInLane(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ ok: true } | { ok: false; exitCode?: number }> {
  return new Promise((resolve) => {
    // shell: true passes the command to cmd.exe verbatim on Windows (spawning cmd /c ourselves re-quotes it, so
    // node -e "process.exit(3)" ran a string literal and exited 0) and to /bin/sh elsewhere.
    const child = spawn(command, { cwd, shell: true, stdio: "ignore" });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ ok: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(
        code === 0
          ? { ok: true }
          : { ok: false, ...(code !== null && code <= 255 ? { exitCode: code } : {}) },
      );
    });
  });
}

export interface EngineOptions {
  repoRoot: string;
  machineId?: string;
  now?: () => Date;
  log?: (msg: string) => void;
}

/** A lane on another machine, from the team room (team sync). */
export interface RemoteLane {
  id: string;
  label: string;
  machineId: string;
  owner: string | null;
  branch: string | null;
  baseRef: string;
  status: SyncedLane["status"];
  agents: SyncedAgent[];
  changedSymbols: number;
  changedFiles: number;
}

/** What the team room knows about other machines; set by the sync client. */
export interface RemoteState {
  lanes: RemoteLane[];
  changeSets: LaneChangeSet[];
  claims: Claim[];
}

/** Team sync's say in claims: the room grants exclusive claims across machines and hears about releases. */
export interface ClaimArbiter {
  /** The room's answer, or a provisional claim while offline (the room decides on replay). */
  request(request: {
    laneId: string;
    sessionId?: string;
    target: ClaimTarget;
    intent: string;
    mode: ClaimMode;
    ttlMinutes: number;
  }): Promise<ClaimResult>;
  released(claimIds: string[]): void;
  renewed(claimIds: string[], ttlMinutes: number): void;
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
  /** Lanes on other machines (team sync); empty when sync is off. */
  remoteLanes: RemoteLane[];
  /** Teammates' pushed branches compared as read-only lanes (ADR 0036); empty with `pushedBranches: false`. */
  pushedBranches: PushedBranch[];
  /** Whether team sync is on in the config (`sync.enabled`). */
  syncEnabled: boolean;
}

/** A teammate's pushed branch, compared as a read-only lane (ADR 0036). */
export interface PushedBranch {
  /** Its lane id in clashes: `pushed:<ref>`. */
  id: string;
  /** "<ref> (pushed by <author>)", both reshaped like other machines' names (sync.ts remoteName). */
  label: string;
  /** The remote-tracking ref, e.g. "origin/feature-x". */
  ref: string;
  tip: string;
  author: string;
  /** Its newest commit's time (ISO). */
  at: string;
}

/** At most this many pushed branches are compared, newest first, none older than 14 days (ADR 0036). */
const PUSHED_MAX = 10;
const PUSHED_MAX_AGE_MS = 14 * 24 * 60 * 60_000;
/** Merge-base checks per pick, so a repository with hundreds of fresh remote branches stays cheap. */
const PUSHED_MAX_CHECKS = 30;

/** Lane id → label, sent along with clashes so clients can name lanes in messages. */
export type LaneLabels = Record<string, string>;

/** The parse cache is never trimmed below this many entries (the in-memory cache's limit). */
const PARSE_CACHE_MIN_ROWS = 20_000;
/**
 * An answer this close to the hook's deadline may still miss it (the reply has to be written, read and parsed), so
 * its clashes aren't counted as told.
 */
const DELIVERY_MARGIN_MS = 25;

export interface CheckEditResult {
  laneId: string;
  labels: LaneLabels;
  decision: Decision;
  /** Open clashes involving the lane after the edit. */
  clashes: Clash[];
  /** Clashes the edit would create (absent before it). */
  introduced: Clash[];
  /** Repository-policy decisions this edit triggers (PLAN.md §23). */
  policy: PolicyDecision[];
}

/**
 * A claim granted, refused for an overlapping exclusive claim (`conflict`), or refused by the team room for another
 * reason, such as its limit on claims per lane (`reason`, one line written by the server).
 */
export type ClaimResult =
  | { ok: true; claim: Claim }
  | { ok: false; conflict: { claim: Claim; laneLabel: string } }
  | { ok: false; reason: string };

const LANE_IDLE_MS = 15 * 60_000;
const LANE_STALE_MS = 24 * 60 * 60_000;

/** Store key for the organization's policy YAML as last fetched. */
const ORG_POLICY_KEY = "org_policy_yaml";
/** Store key for the org's consumers of this repository's packages as last fetched (ADR 0037). */
const CONSUMERS_KEY = "cross_repo_consumers";

/** CODEOWNERS where GitHub looks for it: .github/, the root, then docs/ (the first found wins). */
export function loadCodeowners(repoRoot: string): OwnerRule[] {
  for (const rel of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
    try {
      return parseCodeowners(readFileSync(join(repoRoot, rel), "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return [];
}

/** Reads a YAML file for loadConfig/loadPolicy: a missing file is `{yaml: undefined}`, any other error is `error`. */
function readYamlFile(path: string): { yaml: unknown; error: string | null } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { yaml: undefined, error: null };
    return { yaml: undefined, error: String(err) };
  }
  return yamlOf(text);
}

/** YAML text as a value (`null` text: no file, `{yaml: undefined}`). */
function yamlOf(text: string | null): { yaml: unknown; error: string | null } {
  if (text === null) return { yaml: undefined, error: null };
  try {
    return { yaml: parseYaml(text) ?? {}, error: null };
  } catch (err) {
    return { yaml: undefined, error: `invalid YAML: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function configOf({ yaml, error }: { yaml: unknown; error: string | null }): {
  config: LanekeeperConfig;
  error: string | null;
} {
  if (error || yaml === undefined) return { config: DEFAULT_CONFIG, error };
  const parsed = LanekeeperConfigSchema.safeParse(yaml);
  if (parsed.success) return { config: parsed.data, error: null };
  return {
    config: DEFAULT_CONFIG,
    error: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "),
  };
}

function policyOf({ yaml, error }: { yaml: unknown; error: string | null }): {
  policy: Policy;
  error: string | null;
} {
  if (error || yaml === undefined) return { policy: EMPTY_POLICY, error };
  return parsePolicy(yaml);
}

/** Loads `.lanekeeper/config.yml` (or `path`); an invalid file falls back to defaults and reports why (fail open). */
export function loadConfig(
  repoRoot: string,
  path = join(repoRoot, ".lanekeeper", "config.yml"),
): { config: LanekeeperConfig; error: string | null } {
  return configOf(readYamlFile(path));
}

/** loadConfig for the file's text (`null`: there is no file), e.g. as another commit has it. */
export function parseConfigText(text: string | null): { config: LanekeeperConfig; error: string | null } {
  return configOf(yamlOf(text));
}

/** Loads `.lanekeeper/policy.yml` (fail open): a missing file is an empty policy, an invalid one enforces nothing and reports why. */
export function loadPolicy(
  repoRoot: string,
  path = join(repoRoot, ".lanekeeper", "policy.yml"),
): { policy: Policy; error: string | null } {
  return policyOf(readYamlFile(path));
}

/** loadPolicy for the file's text (`null`: there is no file). */
export function parsePolicyText(text: string | null): { policy: Policy; error: string | null } {
  return policyOf(yamlOf(text));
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
      return join(realPath(head), ...tail.reverse());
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
  /** The policy in force: the organization's rules (team sync) merged over the repository's `policy.yml`. */
  policy: Policy;
  policyError: string | null;
  private repoPolicy: Policy;
  /** The organization's policy as last fetched from the team service (kept across restarts, so it holds offline). */
  private orgPolicy: Policy | null = null;
  orgPolicyError: string | null = null;
  /** CODEOWNERS rules, when the policy sets `owners: { from: CODEOWNERS }`. */
  private owners: OwnerRule[] = [];
  base = "";
  baseCommit = "";
  private ctx: ChangeContext | null = null;
  private readonly lanes = new Map<string, LaneRecord>();
  private readonly changeSets = new Map<string, LaneChangeSet>();
  /** Per lane, its open clashes and change when `repair` last ran (for `repairCheck`). */
  private readonly repairBaseline = new Map<string, { clashes: Set<string>; change: string }>();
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
  private remote: RemoteState = { lanes: [], changeSets: [], claims: [] };
  /** Pushed branches picked by syncPushed, the refs fingerprint they were picked from, and their change sets. */
  private pushed: PushedBranch[] = [];
  private pushedPrint = "";
  private readonly pushedChangeSets = new Map<string, LaneChangeSet>();
  /** The org's other repositories using this one's packages (ADR 0037), as the server sent them, and if hashed. */
  private consumers: { hashed: boolean; list: RepoConsumers["consumers"] } = { hashed: false, list: [] };
  /** This repository's public symbols at a base commit, from the last baseSurface(). */
  private produced: { base: string; produces: ProducedPackage[] } | null = null;
  /** consumers translated for R11 against `produced` (null: not built since either changed). */
  private crossCache: CrossRepoSurface | null = null;
  /** merge-tree conflicts by snapshot pair: commits don't change, so neither does the answer. */
  private readonly mergeCache = new Map<string, string[]>();
  private arbiter: ClaimArbiter | null = null;
  /** Hashed-metadata sync (`sync.hashedSymbols`): other machines' names arrive hashed with this team key. */
  private hasher: Hasher | null = null;
  private learned = new WeakSet<LaneChangeSet>();
  /** Unhashed remote state by the object it came from and the dictionary size it was unhashed with. */
  private plainCache = new WeakMap<object, { size: number; value: unknown; tokens: Set<string> }>();
  /** Called when local lanes or their sessions change (team sync publishes then). */
  onLocalChange: (() => void) | null = null;
  /** Called after usage is recorded (team sync uploads the daily totals). */
  onUsage: (() => void) | null = null;
  /** Called when the base branch moved (team sync uploads the repository's surface then, ADR 0037). */
  onBaseMoved: (() => void) | null = null;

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
    const loaded = loadPolicy(opts.repoRoot);
    this.repoPolicy = loaded.policy;
    this.policy = loaded.policy;
    this.policyError = loaded.error;
    if (loaded.error) this.log(`policy: ${loaded.error} (ignoring the policy file)`);
    this.applyOrgPolicy(store.getMeta(ORG_POLICY_KEY));
    this.loadConsumers(store.getMeta(CONSUMERS_KEY));
    if (this.repoPolicy.owners?.from === "CODEOWNERS") {
      try {
        this.owners = loadCodeowners(opts.repoRoot);
      } catch (err) {
        this.log(
          `CODEOWNERS: ${err instanceof Error ? err.message : String(err)} (suggestions won't name owners)`,
        );
      }
    }
  }

  /**
   * Sets the organization's policy (YAML from the team service; null when the org has none) and keeps it for
   * restarts. An invalid org policy enforces none of its rules and says why, like an invalid policy.yml.
   */
  setOrgPolicy(yaml: string | null): void {
    if (yaml === this.store.getMeta(ORG_POLICY_KEY)) return;
    this.store.setMeta(ORG_POLICY_KEY, yaml ?? "");
    this.applyOrgPolicy(yaml);
    this.generation++;
  }

  private applyOrgPolicy(yaml: string | null): void {
    this.orgPolicy = null;
    this.orgPolicyError = null;
    if (yaml) {
      try {
        const { policy, error } = parsePolicy(parseYaml(yaml) ?? {});
        if (error) this.orgPolicyError = error;
        else this.orgPolicy = policy;
      } catch (err) {
        this.orgPolicyError = `invalid YAML: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (this.orgPolicyError) this.log(`org policy: ${this.orgPolicyError} (enforcing none of its rules)`);
    }
    this.policy = mergePolicies(this.orgPolicy, this.repoPolicy);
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
    // Pending edits and snapshots add parse-cache rows nothing else removes: trim it at each new base (and on
    // start), leaving room for the whole tree twice over so the base index stays warm across restarts.
    const pruned = this.store.pruneParseCache(Math.max(PARSE_CACHE_MIN_ROWS, 2 * ctx.index.paths.size));
    if (pruned) this.log(`parse cache: dropped ${pruned} old entries`);
    this.onBaseMoved?.();
    return true;
  }

  /**
   * The org's consumers of this repository's packages (GET /v1/repos/:id/consumers; ADR 0037), kept for restarts.
   * Recomputes the clash set, so an R11 opens or closes without waiting for an edit.
   */
  setConsumers(list: RepoConsumers["consumers"], hashed: boolean): Promise<void> {
    return this.serial(async () => {
      const value = JSON.stringify({ hashed, consumers: list });
      if (value === this.store.getMeta(CONSUMERS_KEY)) return;
      this.store.setMeta(CONSUMERS_KEY, value);
      this.consumers = { hashed, list };
      this.crossCache = null;
      if (this.ctx) this.lastOpened = await this.recomputeClashes();
    });
  }

  private loadConsumers(text: string | null): void {
    if (!text) return;
    try {
      const raw = JSON.parse(text) as { hashed?: unknown; consumers?: unknown };
      const list = RepoConsumersSchema.shape.consumers.parse(raw.consumers);
      this.consumers = { hashed: raw.hashed === true, list };
    } catch (err) {
      // A cached copy we can't read only means no R11 until the next fetch.
      this.log(
        `cross-repo consumers: cached copy unreadable, ignored: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * What R11 compares lanes with (ADR 0037): this repository's public symbols at the current base and the org's
   * consumers of them. In hashed mode the server's names are team-key tokens: the ones that can matter are this
   * repository's own package, entry, symbol and keyword names, so they're turned back by hashing those; anything
   * else can't match and is dropped. Consumers' paths stay unreadable and read "a file in <repository>".
   */
  private crossRepo(): CrossRepoSurface | null {
    if (!this.produced || this.produced.base !== this.baseCommit || this.consumers.list.length === 0)
      return null;
    if (this.crossCache) return this.crossCache;
    const produces = this.produced.produces;
    let consumers = this.consumers.list;
    if (this.consumers.hashed) {
      const h = this.hasher;
      if (!h) return null;
      const entry = (e: string) => (e === "." ? e : `./${h.path(e.replace(/^\.\//, ""))}`);
      const pkgs = new Map(produces.map((p) => [h.path(p.name), p.name]));
      const entries = new Map(
        produces.flatMap((p) => p.symbols.map((s) => [entry(s.entry), s.entry] as const)),
      );
      const names = new Map(produces.flatMap((p) => p.symbols.map((s) => [h.name(s.name), s.name] as const)));
      const keywords = new Map(
        produces.flatMap((p) =>
          p.symbols.flatMap((s) => (s.arity?.keywords ?? []).map((k) => [h.token(k), k] as const)),
        ),
      );
      consumers = consumers.map((c) => ({
        ...c,
        uses: c.uses.flatMap((u) => {
          const pkg = pkgs.get(u.package);
          const symbol = names.get(u.symbol);
          const at = entries.get(u.entry) ?? (u.entry === "." ? "." : undefined);
          if (!pkg || !symbol || at === undefined) return [];
          const known = (u.keywords ?? []).flatMap((k) => (keywords.has(k) ? [keywords.get(k)!] : []));
          const { keywords: _, ...rest } = u;
          return [
            {
              ...rest,
              package: pkg,
              entry: at,
              symbol,
              paths: [`a file in ${c.displayName}`],
              ...(known.length ? { keywords: known } : {}),
            },
          ];
        }),
      }));
    }
    this.crossCache = { produces, consumers };
    return this.crossCache;
  }

  /**
   * The repository's surface at the base commit (ADR 0037): the packages it builds and its uses of packages from
   * elsewhere, plain (team sync hashes it in hashed mode). Runs in the serial queue; null before the first index.
   */
  baseSurface(): Promise<{ surface: RepoSurface; truncated: boolean } | null> {
    return this.serial(async () => {
      if (!this.ctx) return null;
      const ctx = this.ctx;
      const at = await runGit(["show", "-s", "--format=%cI", ctx.baseCommit], { cwd: this.repoRoot });
      const r = await repoSurface(ctx);
      // R11 compares lanes with the public symbols at this base (ADR 0037): keep them, and recheck the lanes.
      this.produced = { base: ctx.baseCommit, produces: r.produces };
      this.crossCache = null;
      if (this.consumers.list.length) this.lastOpened = await this.recomputeClashes();
      return {
        surface: {
          baseCommit: ctx.baseCommit,
          baseCommittedAt: new Date(at.stdout.trim()).toISOString(),
          hashed: false,
          produces: r.produces,
          consumes: r.consumes,
        },
        truncated: r.truncated,
      };
    });
  }

  private context(): ChangeContext {
    if (!this.ctx) throw new Error("engine not initialised");
    return this.ctx;
  }

  /**
   * Reads the remote-tracking refs (ADR 0036). Read-only, so it runs outside the serial queue; returns the refs
   * listing when the pick may have changed (refs, base or local branches moved), null when nothing did.
   */
  async pushedRefsIfMoved(): Promise<string | null> {
    if (!this.config.pushedBranches || !this.baseCommit) return this.pushed.length ? "" : null;
    const refs = await runGit(
      [
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname:short)%09%(objectname)%09%(committerdate:unix)%09%(authorname)",
        "refs/remotes",
      ],
      { cwd: this.repoRoot },
    );
    return this.pushedFingerprint(refs.stdout) === this.pushedPrint ? null : refs.stdout;
  }

  private pushedFingerprint(refs: string): string {
    return `${this.baseCommit}\n${[...this.lanes.values()].map((l) => l.branch).join(",")}\n${refs}`;
  }

  /**
   * Picks the pushed branches to compare from a refs listing (pushedRefsIfMoved), inside the serial queue: newest
   * first, at most 10, none older than 14 days, merged into the base, checked out here as a lane, or reported by team
   * sync, and at most 30 merge-base checks per pick. True when the pick changed. Never fetches.
   */
  async pickPushed(refs: string): Promise<boolean> {
    if (!this.config.pushedBranches || !this.baseCommit) {
      const had = this.pushed.length > 0;
      this.pushed = [];
      this.pushedPrint = "";
      return had;
    }
    this.pushedPrint = this.pushedFingerprint(refs);
    const local = new Set([...this.lanes.values()].map((l) => l.branch).filter((b): b is string => !!b));
    const synced = new Set(this.plain(this.remote.lanes).map((l) => l.branch));
    const oldest = this.now().getTime() - PUSHED_MAX_AGE_MS;
    const picked: PushedBranch[] = [];
    let checks = 0;
    for (const line of refs.split("\n")) {
      if (picked.length >= PUSHED_MAX || checks >= PUSHED_MAX_CHECKS) break;
      const [ref, tip, unix, author] = line.split("\t");
      if (!ref || !tip || !unix) continue;
      const at = Number(unix) * 1000;
      if (at < oldest) break; // newest first: the rest are older still
      const branch = ref.includes("/") ? ref.slice(ref.indexOf("/") + 1) : "";
      if (!branch || branch === "HEAD" || ref === this.base || tip === this.baseCommit) continue;
      if (local.has(branch) || synced.has(branch)) continue;
      checks++;
      const merged = await runGit(["merge-base", "--is-ancestor", tip, this.baseCommit], {
        cwd: this.repoRoot,
        okCodes: [0, 1],
      });
      if (merged.exitCode === 0) continue;
      // Branch and author names are other people's text an agent will read: same reshaping as synced names.
      const who = remoteName(author?.trim() || "someone");
      picked.push({
        id: `pushed:${ref}`,
        label: `${remoteName(ref)} (pushed by ${who})`,
        ref,
        tip,
        author: who,
        at: new Date(at).toISOString(),
      });
    }
    const changed = JSON.stringify(picked) !== JSON.stringify(this.pushed);
    this.pushed = picked;
    return changed;
  }

  /** Both steps at once (tests, start-up): true when the pick changed. */
  async syncPushed(): Promise<boolean> {
    const refs = await this.pushedRefsIfMoved();
    return refs === null ? false : this.pickPushed(refs);
  }

  /** Change sets of the picked pushed branches, one at a time (cached per commit), dropping ones no longer picked. */
  private async refreshPushed(ctx: ChangeContext): Promise<void> {
    const keep = new Set(this.pushed.map((p) => p.id));
    for (const id of [...this.pushedChangeSets.keys()]) if (!keep.has(id)) this.pushedChangeSets.delete(id);
    for (const p of this.pushed) {
      try {
        const result = await computeCommitChangeSet(p.id, this.repoRoot, p.tip, ctx);
        this.pushedChangeSets.set(p.id, result.changeSet);
      } catch (err) {
        this.log(`pushed branch ${p.ref}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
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

  /**
   * The clashes in `clashes` this session hasn't heard about yet; marks them as heard, unless the answer comes too
   * close to or after `deadline` (when the hook stops waiting): a hook that gave up showed its agent nothing, so a
   * slow first index mustn't use up the warning. The next call tells them instead.
   */
  private unheard(sessionId: string | undefined, clashes: Clash[], deadline?: number): Clash[] {
    if (!sessionId) return clashes;
    let seen = this.notified.get(sessionId);
    if (!seen) {
      // Sessions that crash never send SessionEnd; keep the record bounded by forgetting the oldest.
      if (this.notified.size >= 500) this.notified.delete(this.notified.keys().next().value!);
      seen = new Set();
      this.notified.set(sessionId, seen);
    }
    const fresh = clashes.filter((c) => !seen.has(c.id));
    // The hook's own clock: same machine, so wall time, not the engine's injectable one.
    if (deadline === undefined || Date.now() < deadline - DELIVERY_MARGIN_MS)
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
    return [
      ...[...this.lanes.values()].map((l) => ({ id: l.id, label: l.label, baseRef: l.baseRef })),
      ...this.plain(this.remote.lanes).map((l) => ({ id: l.id, label: l.label, baseRef: l.baseRef })),
      ...this.pushed.map((p) => ({ id: p.id, label: p.label, baseRef: this.base })),
    ];
  }

  /** Local change sets, other machines' with team sync (as the room has them), and pushed branches' (ADR 0036). */
  private allChangeSets(): LaneChangeSet[] {
    const remote = new Set(this.remote.lanes.map((l) => l.id));
    return [
      ...[...this.changeSets.values()].filter((cs) => this.lanes.has(cs.laneId)),
      ...this.plain(this.remote.changeSets).filter((cs) => remote.has(cs.laneId)),
      ...this.pushed.flatMap((p) => {
        const cs = this.pushedChangeSets.get(p.id);
        return cs ? [cs] : [];
      }),
    ];
  }

  /** Local claims plus other machines' claims from the room. */
  private allClaims(): Claim[] {
    const local = this.store.listClaims(this.iso());
    // Hashed mode: this machine's claimed names, so other machines' edits and claims on them read back.
    const h = this.hasher;
    if (h)
      for (const c of local) {
        if (c.target.type === "symbol") h.symbolId(c.target.symbolId);
        else h.glob(c.target.glob);
      }
    return [...local, ...this.plain(this.remote.claims)];
  }

  /** Turns hashed remote state back into names (hashed mode). */
  setHashing(hasher: Hasher | null): void {
    this.hasher = hasher;
    this.learned = new WeakSet();
    this.plainCache = new WeakMap();
    this.generation++;
  }

  /** Adds every name in these local change sets to the hashing dictionary (hashed mode). */
  private learn(sets: LaneChangeSet[]): void {
    if (!this.hasher) return;
    for (const cs of sets) {
      if (this.learned.has(cs)) continue;
      this.hasher.changeSet(cs);
      this.learned.add(cs);
    }
  }

  /** Hashed mode: learns what a projected edit adds to `current` (projectEdit keeps the other entries as they are). */
  private learnEdit(projected: LaneChangeSet, current: LaneChangeSet): void {
    if (!this.hasher || projected === current) return;
    this.learn([current]);
    const added = <T>(next: T[], old: T[]) => {
      const kept = new Set(old);
      return next.filter((x) => !kept.has(x));
    };
    this.hasher.changeSet({
      ...projected,
      files: added(projected.files, current.files),
      symbolChanges: added(projected.symbolChanges, current.symbolChanges),
      referencesAdded: added(projected.referencesAdded, current.referencesAdded),
      special: added(projected.special, current.special),
    });
  }

  /**
   * Other machines' state as plain names where this machine knows them (hashed mode; otherwise as is). A clash
   * always needs both sides to mention the same name, and every name in a local change set (a pending edit's
   * included, via learnEdit()) is in the dictionary, so the remote side of any clash comes back readable. Names
   * only another machine has stay hashed. The result is cached and only redone when a newly learned name occurs
   * in the remote state; then clash ids may change, so the generation moves on and cached clashes are recomputed.
   */
  private plain<T extends object>(remote: T[]): T[] {
    const h = this.hasher;
    if (!h) return remote;
    this.learn([...this.changeSets.values()]);
    for (const l of this.lanes.values()) h.token(l.baseRef);
    const size = h.dictionary.size;
    // Per item (a lane, change set or claim), so a new name only redoes the items it occurs in.
    return remote.map((item) => {
      const hit = this.plainCache.get(item);
      if (hit) {
        if (hit.size === size || !h.added(hit.size).some((t) => hit.tokens.has(t))) {
          hit.size = size;
          return hit.value as T;
        }
        this.generation++;
      }
      const value = unhashDeep(item, h.dictionary);
      this.plainCache.set(item, { size, value, tokens: tokensIn(item) });
      return value;
    });
  }

  /** Replaces what is known about other machines and recomputes clashes with it. */
  setRemote(state: RemoteState): Promise<void> {
    this.remote = state;
    // Cached "before" clashes were computed against the old state.
    this.generation++;
    return this.serial(async () => {
      this.lastOpened = await this.recomputeClashes();
    });
  }

  /** Lets team sync arbitrate claims (null when sync stops). */
  setClaimArbiter(arbiter: ClaimArbiter | null): void {
    this.arbiter = arbiter;
  }

  /** The local lanes as they are now, for the sync client. */
  localLanes(): {
    lane: LaneRecord;
    changeSet: LaneChangeSet | undefined;
    agents: { sessionId: string; kind: AgentKind; intent?: string }[];
  }[] {
    const sessions = this.store.listSessions();
    return [...this.lanes.values()].map((lane) => ({
      lane,
      changeSet: this.changeSets.get(lane.id),
      agents: sessions
        .filter((s) => s.laneId === lane.id)
        .map((s) => ({ sessionId: s.id, kind: s.kind, ...(s.intent ? { intent: s.intent } : {}) })),
    }));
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
    if (!laneIds) await this.refreshPushed(ctx);
    this.updateLaneStatuses();
    this.lastOpened = await this.recomputeClashes();
    this.onLocalChange?.();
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
        const cached = this.mergeCache.get(`${sa}|${sb}`);
        if (cached) {
          out.set(pairKey(a.laneId, b.laneId), cached);
          continue;
        }
        jobs.push(
          mergeTree(this.repoRoot, sa, sb).then(
            (r) => {
              if (this.mergeCache.size > 2000) this.mergeCache.clear();
              // Ignored and always-skipped files never make a clash, here as in the change sets.
              const conflicted = r.conflictedPaths.filter((path) => includedPath(this.config, path));
              this.mergeCache.set(`${sa}|${sb}`, conflicted);
              out.set(pairKey(a.laneId, b.laneId), conflicted);
            },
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
    const config = rulesConfigFrom(this.config);
    const cross = this.crossRepo();
    const clashes = [
      ...detectClashes(sets, inputs.claims, config, {
        now: this.iso(),
        lanes: this.laneInfos(),
        previous: inputs.previous,
        ...(inputs.mergeConflicts ? { mergeConflicts: inputs.mergeConflicts } : {}),
      }),
      // R11 for this machine's lanes (ADR 0037): the same detector the room runs.
      ...(cross
        ? crossRepoClashes(
            sets.filter((cs) => this.lanes.has(cs.laneId)),
            cross,
            config,
            { now: this.iso(), previous: inputs.previous },
          )
        : []),
    ];
    return this.owners.length ? clashes.map((c) => this.withOwners(c)) : clashes;
  }

  /** Names the CODEOWNERS of a clash's files in its suggestion (PLAN.md §23 `owners`). */
  private withOwners(clash: Clash): Clash {
    const owners = [...new Set(clash.files.flatMap((f) => ownersFor(this.owners, f)))];
    if (owners.length === 0 || clash.suggestion.includes("Owners:")) return clash;
    return { ...clash, suggestion: `${clash.suggestion} Owners: ${owners.join(", ")}.` };
  }

  /** Recomputes and stores the clash set; returns the clashes that are new. */
  private async recomputeClashes(): Promise<Clash[]> {
    const sets = this.allChangeSets();
    const previous = this.store.listClashes();
    // Clashes between two other machines are theirs to see; this machine keeps the ones involving its lanes.
    const clashes = this.detect(sets, {
      claims: this.allClaims(),
      previous,
      mergeConflicts: await this.mergeConflicts(sets.filter((cs) => this.lanes.has(cs.laneId))),
    }).filter((c) => c.lanes.some((l) => this.lanes.has(l)));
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
      remoteLanes: this.plain(this.remote.lanes),
      pushedBranches: this.pushed.filter((p) => this.pushedChangeSets.has(p.id)),
      syncEnabled: this.config.sync.enabled,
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

  /**
   * Repair briefs for the lane containing cwd (PLAN-V3 F3): its open R2/R3/R6 clashes where it is the side that
   * adds the broken uses (all of them, or one by id or prefix). Remembers the lane's clashes and change at this
   * point, so the check after the fix can tell a new clash and an untouched lane apart.
   */
  async repair(p: { cwd: string; clashId?: string }): Promise<{ briefs: RepairBrief[] }> {
    const lane = this.requireLane(p.cwd);
    await this.refresh([lane.id]);
    const open = this.selectClashes(lane, {});
    const wanted = p.clashId ? this.findClash(p.clashId)?.id : undefined;
    const labels = this.labels();
    const sets = this.allChangeSets();
    const baseCommit = this.changeSets.get(lane.id)?.baseCommit ?? lane.baseCommit;
    const briefs = open
      .filter((c) => c.lanes[1] === lane.id && (!p.clashId || c.id === wanted))
      .map((c) =>
        repairBrief(c, sets, {
          now: this.iso(),
          baseCommit,
          party: (id) => ({ kind: "lane", id, ...(labels[id] ? { label: labels[id] } : {}) }),
        }),
      )
      .filter((b): b is RepairBrief => b !== null);
    this.repairBaseline.set(lane.id, {
      clashes: new Set(open.map((c) => c.id)),
      change: this.changeOf(lane.id),
    });
    return { briefs };
  }

  /**
   * Re-checks the lane after its agent's fix: `resolved` when the clash no longer breaks any use (it's gone, or an R2
   * whose calls all fit the new signature now) and no new clash involves the lane.
   * New means not open when `repair` last ran for the lane; without that (a restarted daemon), every other open
   * high clash on the lane counts as new, so a fix is never called clean on a guess. With `build`, the config's
   * build and test commands run in the lane's worktree too.
   */
  async repairCheck(p: { cwd: string; clashId: string; build?: boolean }): Promise<RepairOutcome> {
    const lane = this.requireLane(p.cwd);
    await this.refresh([lane.id]);
    const target = this.findClash(p.clashId);
    const clashId = target?.id ?? p.clashId;
    const open = this.selectClashes(lane, {});
    const baseline = this.repairBaseline.get(lane.id);
    // Still there means it still breaks a use: an R2 whose new calls all fit stays as a warning, but it's fixed.
    const still = open.find((c) => c.id === clashId);
    // R6 reports any use of a changed shape: only the project's build or tests can confirm a fix of one.
    const shapeOnly = still?.rule === "R6";
    const canConfirm = Boolean(p.build && (this.config.ci.buildCommand || this.config.ci.testCommand));
    if (still && (shapeOnly ? !canConfirm : clashUses(still, this.allChangeSets())))
      return {
        clashId,
        outcome: baseline && baseline.change === this.changeOf(lane.id) ? "no_change" : "still_clashing",
      };
    const fresh = open.filter((c) =>
      baseline ? !baseline.clashes.has(c.id) : c.severity === "high" && c.id !== clashId,
    );
    if (fresh.length) return { clashId, outcome: "new_clash", clashes: fresh.map((c) => c.id).slice(0, 50) };
    if (p.build) {
      for (const step of ["build", "test"] as const) {
        const command = step === "build" ? this.config.ci.buildCommand : this.config.ci.testCommand;
        if (!command) continue;
        const r = await runInLane(command, lane.worktreePath, REPAIR_COMMAND_TIMEOUT_MS);
        if (!r.ok)
          return {
            clashId,
            outcome: step === "build" ? "build_failed" : "test_failed",
            step,
            ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
          };
      }
    }
    return { clashId, outcome: "resolved" };
  }

  /** What the lane's change is, as one string: equal before and after means its agent changed nothing. */
  private changeOf(laneId: string): string {
    const cs = this.changeSets.get(laneId);
    return cs ? canonicalJson({ files: cs.files, symbols: cs.symbolChanges, uses: cs.referencesAdded }) : "";
  }

  /** The lane's latest change set as analyzed (read-only; null before its first analysis). For the bench and tools. */
  changeSetOf(laneId: string): Readonly<LaneChangeSet> | null {
    return this.changeSets.get(laneId) ?? null;
  }

  /** Most symbol ids one name resolves to: a name that common doesn't point at one thing. */
  private static readonly MAX_IDS_PER_NAME = 20;

  /**
   * Name lookups on the base branch's index for the lane planner (PLAN-V3 F4):
   * - `byName`: the top-level symbols with each name. A dotted name is a member (`AuthService.login`: the member in
   *   that class's file) or, failing that, a name in a module (`crud.create_item`: `create_item` in files named crud).
   * - `special`: files for names that aren't code symbols: a route path (`/items/export`, compared as R9 compares
   *   routes), an environment variable (`REDIS_URL`), or a dependency (`sqlmodel`). Names without any are left out.
   * - `files`: which of `paths` exist.
   */
  symbols(p: { cwd: string; names?: string[]; paths?: string[] }): {
    baseCommit: string;
    byName: Record<string, string[]>;
    special: Record<string, string[]>;
    files: string[];
  } {
    this.requireLane(p.cwd);
    const ctx = this.ctx;
    if (!ctx) return { baseCommit: "", byName: {}, special: {}, files: [] };
    const { index } = ctx;
    const cap = (ids: Iterable<string>) => [...new Set(ids)].sort().slice(0, Engine.MAX_IDS_PER_NAME);
    const byName: Record<string, string[]> = {};
    const special: Record<string, string[]> = {};
    for (const name of p.names ?? []) {
      const parts = name.split(".");
      const ids = index.lookupName(parts[0] ?? "");
      let found =
        parts.length > 1
          ? ids.flatMap((id) => {
              const file = parseSymbolId(id)?.file;
              const member = file ? index.file(file)?.symbols.get(name) : undefined;
              return member ? [member] : [];
            })
          : ids;
      if (parts.length > 1 && found.length === 0) {
        const module = parts.at(-2)!;
        found = index
          .lookupName(parts.at(-1)!)
          .filter((id) => moduleOf(parseSymbolId(id)?.file ?? "") === module);
      }
      byName[name] = cap(found);
      const files = name.startsWith("/")
        ? [...index.routes()].flatMap(([route, at]) =>
            normalizeRoutePath(route) === normalizeRoutePath(name) ? [...at] : [],
          )
        : /^[A-Z][A-Z0-9_]{2,}$/.test(name)
          ? index.filesWithEnv(name)
          : index.filesWithDependency(name);
      if (files.length) special[name] = cap(files);
    }
    return {
      baseCommit: ctx.baseCommit,
      byName,
      special,
      files: (p.paths ?? []).filter((f) => index.hasPath(f)),
    };
  }

  /** Files that changed together with each of `paths` in the base branch's recent history (the planner's evidence). */
  async coChanges(p: { cwd: string; paths: string[]; commits?: number }): Promise<{ pairs: CoChange[] }> {
    this.requireLane(p.cwd);
    const ctx = this.ctx;
    if (!ctx) return { pairs: [] };
    return {
      pairs: await coChangedFiles(ctx.repoRoot, ctx.baseCommit, p.paths, {
        ...(p.commits ? { commits: p.commits } : {}),
      }),
    };
  }

  /**
   * Blast-radius triage of the lane containing `cwd` (PLAN-V3.md F1): its API changes with their users on main and
   * in the other lanes (team sync included), its special changes, clashes, and files it couldn't fully analyze.
   * Null outside a lane or before the first analysis.
   */
  async triage(p: { cwd: string }): Promise<TriageReport | null> {
    const lane = this.laneFor(p.cwd);
    const ctx = this.ctx;
    if (!lane || !ctx) return null;
    const changeSet = this.changeSets.get(lane.id) ?? emptyChangeSet(lane.id, ctx.baseCommit);
    const uses = await baseUses(
      ctx,
      changeSet.symbolChanges.map((c) => c.symbolId),
    );
    return triage({
      subject: { kind: "lane", id: lane.id },
      lane: changeSet,
      others: this.allChangeSets().filter((cs) => cs.laneId !== lane.id),
      clashes: this.selectClashes(lane, {}),
      baseUses: (id) => uses.get(id) ?? [],
      migration: isMigrationPath,
      now: this.iso(),
    });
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
  async checkEdit(p: {
    cwd: string;
    sessionId?: string;
    edit: PendingEdit;
    quiet?: boolean;
    deadline?: number;
  }): Promise<CheckEditResult> {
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
    const projected = await projectEdit(current, lane.worktreePath, ctx, {
      ...p.edit,
      file: isAbsolute(p.edit.file) ? canonicalPath(p.edit.file) : p.edit.file,
    });
    // Hashed mode: the edit's names first, so other machines' side of a clash it would open is readable.
    this.learnEdit(projected, current);
    const others = this.allChangeSets().filter((cs) => cs.laneId !== lane.id);
    const involves = (c: Clash) => c.lanes.includes(lane.id) && c.state === "open";
    const inputs = { claims: this.allClaims(), previous: this.store.listClashes() };
    const cached = this.beforeCache.get(lane.id);
    const before =
      cached && cached.generation === this.generation && cached.current === current
        ? cached.clashes
        : this.detect([current, ...others], inputs).filter(involves);
    this.beforeCache.set(lane.id, { generation: this.generation, current, clashes: before });
    const after = this.detect([projected, ...others], inputs).filter(involves);
    const existing = new Set(before.map((c) => c.id));
    const introduced = after.filter((c) => !existing.has(c.id));
    const clashDecision = decide(lane.id, after, this.config.mode, {
      introduced: new Set(introduced.map((c) => c.id)),
    });
    const policy = this.evaluatePolicy(lane, p.edit.file, p.sessionId);
    // A policy `deny` is a hard rule: it blocks regardless of warn/block mode (unlike a clash, which only
    // blocks in block mode). Both reasons are folded into the decision so every consumer (hook, MCP, future
    // CLI, audit) sees the complete why.
    const policyDenies = policy.filter((d) => d.effect === "deny");
    const policyReason = policyDenies.map((d) => d.message).join("\n");
    const decision: Decision =
      clashDecision.kind === "deny"
        ? {
            ...clashDecision,
            reason: policyReason ? `${policyReason}\n\n${clashDecision.reason}` : clashDecision.reason,
          }
        : policyDenies.length
          ? { kind: "deny", clashes: [], reason: policyReason }
          : clashDecision;
    this.store.appendEvent({
      type: "edit.checked",
      laneId: lane.id,
      sessionId: p.sessionId ?? null,
      data: {
        decision: decision.kind,
        introduced: introduced.map((c) => ({ id: c.id, rule: c.rule, severity: c.severity })),
        ...(policy.length ? { policy: policy.map((d) => ({ rule: d.ruleId, effect: d.effect })) } : {}),
      },
    });
    if (!p.quiet) this.unheard(p.sessionId, introduced, p.deadline);
    return { laneId: lane.id, labels: this.labels(), decision, clashes: after, introduced, policy };
  }

  /** Repository-policy decisions for an edit to `file` in `lane` (PLAN.md §23). */
  evaluatePolicy(
    lane: LaneRecord,
    file: string,
    sessionId?: string,
    agentKind?: AgentKind,
  ): PolicyDecision[] {
    if (this.policy.rules.length === 0) return [];
    // Repo paths use "/" on every platform (as git does); Windows' relative() returns backslashes.
    const rel = (isAbsolute(file) ? relative(lane.worktreePath, canonicalPath(file)) : file)
      .split(sep)
      .join("/");
    const session = sessionId ? this.store.getSession(sessionId) : null;
    const claims = this.store.listClaims(this.iso());
    const lanes = [...this.lanes.values()].map((l) => ({
      laneId: l.id,
      files: (this.changeSets.get(l.id)?.files ?? []).map((f) => f.path),
    }));
    const kind = agentKind ?? session?.kind ?? "other";
    const decisions = evaluatePolicyEdit(this.policy, {
      file: rel,
      agentKind: kind,
      laneId: lane.id,
      heldClaims: claims.filter((c) => c.laneId === lane.id).map((c) => ({ mode: c.mode, target: c.target })),
      lanes,
    });
    if (!this.policy.rules.some((r) => r.budget)) return decisions;
    return [
      ...decisions,
      ...evaluateSpend(this.policy, { agentKind: kind, spent: this.spent(lane.id, kind, sessionId) }),
    ];
  }

  /**
   * What has been spent, in USD, for budget rules: this session in all, and today (UTC, as `lk usage --by day`
   * groups it) this lane and this agent kind across the repository's sessions. Usage lands when a turn ends, so
   * a cap is noticed on the agent's next edit after it is crossed.
   */
  private spent(laneId: string, kind: AgentKind, sessionId?: string): SpendContext["spent"] {
    const sessions = new Map(this.store.listSessions().map((sn) => [sn.id, sn]));
    const spent = { session: 0, laneDay: 0, agentDay: 0 };
    for (const s of this.store.spendBySession(this.iso().slice(0, 10))) {
      if (s.sessionId === sessionId) spent.session = s.total;
      const sn = sessions.get(s.sessionId);
      if (sn?.laneId === laneId) spent.laneDay += s.since;
      if (sn?.kind === kind) spent.agentDay += s.since;
    }
    return spent;
  }

  /** `lk audit verify`: recompute the tamper-evident event chain (PLAN.md §24). */
  auditVerify(): ReturnType<Store["verifyEvents"]> {
    return this.store.verifyEvents();
  }

  /** The audit events in order, for `lk audit export`. */
  auditEvents(afterSeq?: number): AuditEvent[] {
    return this.store.listEvents(afterSeq !== undefined ? { afterSeq } : {});
  }

  /**
   * Reads new transcript bytes for a session and records per-model token usage and estimated cost (PLAN.md §25).
   * Incremental (byte offset, per transcript path — Claude Code `--resume` keeps writing to the same file) and
   * fail-open: a Stop/SessionEnd that fires again, or a missing/odd transcript, never double-counts or throws.
   * A shorter file (rotation/clear) resets the cursor.
   */
  ingestUsage(p: { sessionId: string; transcriptPath: string }): void {
    try {
      let buf: Buffer;
      try {
        buf = readFileSync(p.transcriptPath);
      } catch {
        return; // no transcript (another agent, or already gone)
      }
      const stored = this.store.transcriptOffset(p.transcriptPath);
      // Treat a file shorter than the cursor as a new transcript (rotation/clear): start from the top.
      const offset = buf.length < stored ? 0 : stored;
      if (buf.length <= offset) return;
      const { usage, consumed } = parseUsageChunk(buf.subarray(offset).toString("utf8"));
      const at = this.iso();
      for (const u of usage)
        this.store.addUsage({ sessionId: p.sessionId, ...u, costUsd: costOf(this.pricing(), u) ?? 0, at });
      this.store.setTranscriptOffset(p.transcriptPath, offset + consumed);
      if (usage.length) this.onUsage?.();
    } catch (err) {
      this.log(`usage: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The built-in rates with this repository's `cost.pricing` laid over them. */
  pricing(): Pricing {
    return withOverrides(DEFAULT_PRICING, this.config.cost.pricing);
  }

  /** Records usage an agent reported itself (MCP `lanekeeper_report_usage`), only when config opts in. */
  reportUsage(p: { sessionId: string; usage: TokenUsage }): {
    recorded: boolean;
    costUsd: number | null;
    reason?: string;
  } {
    if (!this.config.cost.acceptReportedUsage)
      return {
        recorded: false,
        costUsd: null,
        reason:
          "Reported usage is off for this repository (cost.acceptReportedUsage in .lanekeeper/config.yml).",
      };
    const costUsd = costOf(this.pricing(), p.usage);
    this.store.addUsage({ sessionId: p.sessionId, ...p.usage, costUsd: costUsd ?? 0, at: this.iso() });
    this.onUsage?.();
    return { recorded: true, costUsd };
  }

  /** Imports usage from a transcript or usage JSONL file (`lk usage import`), recorded under `sessionId`. */
  importUsage(p: { path: string; sessionId: string }): { models: number; costUsd: number; skipped: number } {
    const { usage, skipped } = parseUsageImport(readFileSync(p.path, "utf8"));
    const at = this.iso();
    let costUsd = 0;
    for (const u of usage) {
      const cost = costOf(this.pricing(), u) ?? 0;
      costUsd += cost;
      this.store.addUsage({ sessionId: p.sessionId, ...u, costUsd: cost, at });
    }
    if (usage.length) this.onUsage?.();
    return { models: usage.length, costUsd, skipped };
  }

  /** Daily totals per model and agent kind since `sinceDay` (YYYY-MM-DD), for the team's cost rollup. */
  usageDays(sinceDay: string): {
    day: string;
    model: string;
    agent: string;
    inputTokens: number;
    outputTokens: number;
    cacheRead: number;
    cacheWrite: number;
    costUsd: number;
  }[] {
    const kinds = new Map(this.store.listSessions().map((sn) => [sn.id, sn.kind]));
    const days = new Map<string, ReturnType<Engine["usageDays"]>[number]>();
    for (const u of this.store.listUsage()) {
      const day = u.at.slice(0, 10);
      if (day < sinceDay) continue;
      const agent = kinds.get(u.sessionId) ?? "other";
      const key = `${day}\u0000${u.model}\u0000${agent}`;
      const d = days.get(key) ?? {
        day,
        model: u.model,
        agent,
        inputTokens: 0,
        outputTokens: 0,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0,
      };
      d.inputTokens += u.inputTokens;
      d.outputTokens += u.outputTokens;
      d.cacheRead += u.cacheRead;
      d.cacheWrite += u.cacheWrite;
      d.costUsd += u.costUsd;
      days.set(key, d);
    }
    return [...days.values()].sort((a, b) => a.day.localeCompare(b.day) || a.model.localeCompare(b.model));
  }

  /** Cost rollup for `lk usage`, grouped by model (default), day, session, lane or agent kind. */
  usageReport(by: "model" | "day" | "session" | "lane" | "agent" = "model"): {
    by: string;
    rows: {
      key: string;
      inputTokens: number;
      outputTokens: number;
      cacheRead: number;
      cacheWrite: number;
      costUsd: number;
    }[];
    total: {
      inputTokens: number;
      outputTokens: number;
      cacheRead: number;
      cacheWrite: number;
      costUsd: number;
    };
  } {
    const sessions = new Map(this.store.listSessions().map((sn) => [sn.id, sn]));
    const keyOf = (u: UsageRecord): string => {
      if (by === "model") return u.model;
      if (by === "day") return u.at.slice(0, 10);
      if (by === "session") return u.sessionId;
      const session = sessions.get(u.sessionId);
      if (by === "agent") return session?.kind ?? "unknown";
      return session ? (this.lanes.get(session.laneId)?.label ?? session.laneId) : "unknown";
    };
    const empty = () => ({ inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
    const groups = new Map<string, ReturnType<typeof empty>>();
    const total = empty();
    for (const u of this.store.listUsage()) {
      const g = groups.get(keyOf(u)) ?? empty();
      for (const f of ["inputTokens", "outputTokens", "cacheRead", "cacheWrite", "costUsd"] as const) {
        g[f] += u[f];
        total[f] += u[f];
      }
      groups.set(keyOf(u), g);
    }
    return {
      by,
      rows: [...groups.entries()].map(([key, v]) => ({ key, ...v })).sort((a, b) => b.costUsd - a.costUsd),
      total,
    };
  }

  /** `lk policy test`: the loaded policy's status, and (with a file) what an edit to it would trigger. */
  policyTest(p: { cwd: string; file?: string; agentKind?: AgentKind }): {
    error: string | null;
    orgError: string | null;
    rules: { id: string; from: "org" | "repo" }[];
    ci: CiPolicy;
    decisions: PolicyDecision[] | null;
  } {
    const decisions = p.file
      ? this.evaluatePolicy(this.requireLane(p.cwd), p.file, undefined, p.agentKind)
      : null;
    return {
      error: this.policyError,
      orgError: this.orgPolicyError,
      rules: this.policy.rules.map((r) => ({
        id: r.id,
        from: this.orgPolicy?.rules.some((o) => o.id === r.id) ? ("org" as const) : ("repo" as const),
      })),
      ci: evaluatePolicyCi(this.policy),
      decisions,
    };
  }

  /** An edit happened in a lane: recompute it now and renew the session's claims. */
  async recordEdit(p: {
    cwd: string;
    sessionId?: string;
    deadline?: number;
  }): Promise<{ laneId: string; clashes: Clash[]; labels: LaneLabels }> {
    const lane = this.requireLane(p.cwd);
    this.touch(lane);
    if (p.sessionId) this.renewClaims(lane.id, p.sessionId);
    await this.refresh([lane.id]);
    // Per session: everything open on this lane it hasn't heard about (the watcher may have refreshed first).
    const clashes = p.sessionId
      ? this.unheard(p.sessionId, this.selectClashes(lane, {}), p.deadline)
      : this.lastOpened.filter((c) => c.lanes.includes(lane.id) && c.state === "open");
    return { laneId: lane.id, clashes, labels: this.labels() };
  }

  labels(): LaneLabels {
    return {
      ...Object.fromEntries(this.consumers.list.map((c) => [`repo:${c.repoId}`, c.displayName])),
      ...Object.fromEntries(this.laneInfos().map((l) => [l.id, l.label])),
    };
  }

  private renewClaims(laneId: string, sessionId: string): void {
    const ttl = parseDuration(this.config.claims.defaultTtl);
    const renewed: string[] = [];
    for (const c of this.store.listClaims(this.iso())) {
      if (c.laneId === laneId && c.sessionId === sessionId) {
        this.store.putClaim({ ...c, expiresAt: new Date(this.now().getTime() + ttl).toISOString() });
        renewed.push(c.id);
      }
    }
    // The room expires claims on its own clock: renew them there too, or another machine could take them.
    if (renewed.length) this.arbiter?.renewed(renewed, Math.round(ttl / 60_000));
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
    queueMicrotask(() => this.onLocalChange?.());
    return session;
  }

  /**
   * Records the session's latest intent and returns the high clashes on its lane that appeared since its
   * previous prompt, so the agent hears about each one once.
   */
  /** Records what the session is doing; unless `quiet`, also hands over high clashes it hasn't heard of. */
  sessionIntent(p: {
    cwd: string;
    sessionId: string;
    intent: string;
    kind?: AgentKind;
    quiet?: boolean;
    deadline?: number;
  }): {
    laneId: string;
    clashes: Clash[];
    labels: LaneLabels;
  } {
    const lane = this.requireLane(p.cwd);
    this.store.setSessionIntent(p.sessionId, lane.id, p.intent, this.iso(), p.kind);
    return {
      laneId: lane.id,
      clashes: p.quiet
        ? []
        : this.unheard(p.sessionId, this.selectClashes(lane, { severity: "high" }), p.deadline),
      labels: this.labels(),
    };
  }

  /** Ends a session: the agent disappears from the lane and its soft claims are released. */
  sessionEnd(p: { cwd: string; sessionId: string; transcriptPath?: string }): void {
    this.notified.delete(p.sessionId);
    if (p.transcriptPath) this.ingestUsage({ sessionId: p.sessionId, transcriptPath: p.transcriptPath });
    const lane = this.requireLane(p.cwd);
    this.store.removeSession(p.sessionId);
    const released: string[] = [];
    for (const c of this.store.listClaims(this.iso())) {
      if (c.sessionId === p.sessionId && c.mode === "soft") {
        this.store.releaseClaims({ id: c.id });
        released.push(c.id);
      }
    }
    if (released.length) this.arbiter?.released(released);
    this.store.appendEvent({ type: "session.end", laneId: lane.id, sessionId: p.sessionId, data: {} });
    this.onLocalChange?.();
  }

  listClaims(): Claim[] {
    return this.store.listClaims(this.iso());
  }

  /**
   * Creates a claim. Exclusive claims are refused when another lane (on this machine or, with team sync, any
   * other) holds an overlapping exclusive claim. With team sync connected the room arbitrates; offline, the claim
   * is kept locally and the room decides when the request is replayed.
   */
  async claim(p: {
    cwd: string;
    sessionId?: string;
    target: ClaimTarget;
    intent: string;
    mode?: "soft" | "exclusive";
    ttlMinutes?: number;
  }): Promise<ClaimResult> {
    const lane = this.requireLane(p.cwd);
    const mode = p.mode ?? "soft";
    const refuse = (claim: Claim, laneLabel: string): ClaimResult => {
      this.store.appendEvent({
        type: "claim.conflict",
        laneId: lane.id,
        sessionId: p.sessionId ?? null,
        data: { with: claim.id },
      });
      return { ok: false, conflict: { claim, laneLabel } };
    };
    // Hashed mode: learn the target's names, so other machines' claims on them come back readable.
    if (this.hasher) {
      if (p.target.type === "symbol") this.hasher.symbolId(p.target.symbolId);
      else this.hasher.glob(p.target.glob);
    }
    const conflict = this.allClaims().find(
      (c) => c.laneId !== lane.id && c.mode === "exclusive" && claimTargetsOverlap(c.target, p.target),
    );
    if (conflict && mode === "exclusive")
      return refuse(conflict, this.labels()[conflict.laneId] ?? conflict.laneId);
    const ttlMinutes = p.ttlMinutes ?? Math.round(parseDuration(this.config.claims.defaultTtl) / 60_000);
    const granted = this.arbiter
      ? await this.arbiter.request({
          laneId: lane.id,
          ...(p.sessionId ? { sessionId: p.sessionId } : {}),
          target: p.target,
          intent: p.intent,
          mode,
          ttlMinutes,
        })
      : null;
    if (granted && !granted.ok)
      return "conflict" in granted ? refuse(granted.conflict.claim, granted.conflict.laneLabel) : granted;
    const claim: Claim = granted?.ok
      ? { ...granted.claim, laneId: lane.id }
      : {
          id: randomUUID().slice(0, 8),
          laneId: lane.id,
          target: p.target,
          intent: p.intent,
          mode,
          createdAt: this.iso(),
          expiresAt: new Date(this.now().getTime() + ttlMinutes * 60_000).toISOString(),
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

  /** Drops a local claim the team room refused after an offline replay. */
  revokeClaim(id: string, reason: string): void {
    if (this.store.releaseClaims({ id }) === 0) return;
    this.generation++;
    this.store.appendEvent({ type: "claim.revoked", laneId: null, sessionId: null, data: { id, reason } });
  }

  release(p: { cwd: string; claimId?: string; all?: boolean }): number {
    const lane = this.requireLane(p.cwd);
    const ids = this.store
      .listClaims(this.iso())
      .filter((c) => (p.claimId ? c.id === p.claimId : p.all && c.laneId === lane.id))
      .map((c) => c.id);
    const n = p.claimId
      ? this.store.releaseClaims({ id: p.claimId })
      : p.all
        ? this.store.releaseClaims({ laneId: lane.id })
        : 0;
    if (n > 0) this.generation++;
    if (ids.length) this.arbiter?.released(ids);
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
