import { isAbsolute, relative } from "node:path";
import {
  type FileChange,
  type LaneChangeSet,
  type LanekeeperConfig,
  parseSymbolId,
  type ReferenceAdded,
  type SymbolChange,
} from "@lanekeeper/protocol";
import { matchesGlob } from "@lanekeeper/rules";
import { structuredPatch } from "diff";
import {
  type Blob,
  catFileBatch,
  diffNameStatus,
  diffTreeHunks,
  mergeBase,
  readWorking,
  snapshotWorktree,
} from "../git/index.ts";
import { isSkippedPath, type ParsedFile, type ParsedSymbol } from "../parse/index.ts";
import {
  contentKey,
  diffFile,
  type FileDiff,
  gitBlobOid,
  pairRenames,
  subtractRefs,
} from "./file-changes.ts";
import { findExport } from "./resolve.ts";
import {
  buildSymbolIndex,
  type IndexedFile,
  type IndexView,
  MemoryParseCache,
  type ParseCache,
  parseCached,
  type SymbolIndex,
  toIndexed,
} from "./symbol-index.ts";

export { parseSuppressions } from "./file-changes.ts";
export { findExport, resolveModule } from "./resolve.ts";
export * from "./symbol-index.ts";

export interface ChangeContext {
  repoRoot: string;
  baseCommit: string;
  config: LanekeeperConfig;
  index: SymbolIndex;
  parseCache: ParseCache;
  /** Last change set per lane with the snapshot it was computed from and the lane's view of the index. */
  laneCache: Map<string, LaneCacheEntry>;
}

interface LaneCacheEntry {
  key: string;
  changeSet: LaneChangeSet;
  /** The lane's changed files as the index sees them (null = deleted). */
  overlay: Map<string, IndexedFile | null>;
  /** Base versions of the lane's changed files, reused by pre-edit projection. */
  baseBlobs: Map<string, Blob>;
  /** Each changed file's references and its base version's reference keys, for lane-wide subtraction. */
  fileRefs: Map<string, Pick<FileDiff, "refs" | "baseRefKeys">>;
}

/** References new to the lane: every file's references minus every file's base references (by target). */
function laneRefs(files: Iterable<Pick<FileDiff, "refs" | "baseRefKeys">>): ReferenceAdded[] {
  const all = [...files];
  return subtractRefs(
    all.flatMap((d) => d.refs),
    all.flatMap((d) => d.baseRefKeys),
  );
}

/** Whether the analysis looks at `path`: not ignored in the config and not a file it always skips. */
export function includedPath(config: LanekeeperConfig, path: string): boolean {
  return !isSkippedPath(path) && !config.ignore.some((g) => matchesGlob(path, g));
}

/** Builds the base symbol index once; every lane's change set is computed against it. */
export async function createChangeContext(
  repoRoot: string,
  baseCommit: string,
  config: LanekeeperConfig,
  parseCache: ParseCache = new MemoryParseCache(),
): Promise<ChangeContext> {
  const index = await buildSymbolIndex(repoRoot, baseCommit, parseCache, (p) => includedPath(config, p));
  return { repoRoot, baseCommit, config, index, parseCache, laneCache: new Map() };
}

/** A lane with no changes (or not analyzed yet). */
export function emptyChangeSet(laneId: string, baseCommit: string): LaneChangeSet {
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

export interface ChangeSetResult {
  changeSet: LaneChangeSet;
  /** Snapshot commit of the worktree the change set describes. */
  snapshot: string;
  cached: boolean;
}

interface Version {
  parsed: ParsedFile | null;
  content: string | undefined;
}

function sortSet(cs: LaneChangeSet): LaneChangeSet {
  const by =
    <T>(key: (x: T) => string) =>
    (a: T, b: T) =>
      key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
  cs.files.sort(by((f) => f.path));
  cs.symbolChanges.sort(by((c) => c.symbolId));
  cs.referencesAdded.sort(by((r) => `${r.file}\0${String(r.line).padStart(8, "0")}\0${r.targetName}`));
  cs.special.sort(by((s) => `${s.kind}\0${s.file}\0${JSON.stringify(s)}`));
  return cs;
}

/**
 * A top-level symbol that left its file but is still importable from there (`from ._internal import unquote`
 * kept for backwards compatibility) hasn't gone away for callers: it is reported as changed in place, with the
 * signature of wherever it now lives.
 */
function keepReexported(changes: SymbolChange[], view: IndexView): SymbolChange[] {
  return changes.map((c) => {
    if (c.changeType !== "removed" && c.changeType !== "moved" && c.changeType !== "renamed") return c;
    const at = parseSymbolId(c.symbolId);
    if (!at || at.qualifiedName.includes(".") || !view.file(at.file)) return c;
    const now = findExport(at.file, at.qualifiedName, view);
    if (!now || now === c.symbolId || (c.renamedTo && now !== c.renamedTo)) return c;
    const { renamedTo: _to, ...rest } = c;
    const newArity = c.renamedTo && JSON.stringify(c.arityBefore) !== JSON.stringify(c.arityAfter);
    return { ...rest, changeType: newArity ? "signature_changed" : "body_changed" };
  });
}

function assemble(
  laneId: string,
  baseCommit: string,
  files: FileChange[],
  diffs: FileDiff[],
  contents: { before: (path: string) => string | undefined; after: (path: string) => string | undefined },
  view: IndexView,
): LaneChangeSet {
  const removed: ParsedSymbol[] = [];
  const added: ParsedSymbol[] = [];
  const suppressed = new Map<string, string[]>();
  const cs: LaneChangeSet = {
    laneId,
    baseCommit,
    computedAt: new Date().toISOString(),
    files,
    symbolChanges: [],
    referencesAdded: [],
    special: [],
  };
  for (const d of diffs) {
    cs.symbolChanges.push(...d.changes);
    cs.special.push(...d.special);
    removed.push(...d.removed);
    added.push(...d.added);
    for (const [id, rules] of d.suppressedSymbols) suppressed.set(id, rules);
  }
  // Compare references lane-wide by target, so code that moved between functions or files isn't "new".
  cs.referencesAdded = laneRefs(diffs);
  cs.symbolChanges.push(...pairRenames(laneId, removed, added, contents, suppressed));
  cs.symbolChanges = keepReexported(cs.symbolChanges, view);
  return sortSet(cs);
}

/**
 * Change set of one lane: everything in the worktree (committed, staged, unstaged, untracked) relative to
 * its merge base with the context's base. Cached per worktree snapshot.
 */
export async function computeChangeSet(
  laneId: string,
  worktree: string,
  ctx: ChangeContext,
): Promise<ChangeSetResult> {
  const snap = await snapshotWorktree(worktree);
  return computeCommitChangeSet(laneId, worktree, snap.commit, ctx);
}

/**
 * Change set of a commit (a worktree snapshot, a pull request head) relative to its merge base with the
 * context's base. `worktree` is any directory of the repository. Cached per commit.
 */
export async function computeCommitChangeSet(
  laneId: string,
  worktree: string,
  commit: string,
  ctx: ChangeContext,
): Promise<ChangeSetResult> {
  const key = `${ctx.baseCommit}|${commit}`;
  const hit = ctx.laneCache.get(laneId);
  if (hit?.key === key) return { changeSet: hit.changeSet, snapshot: commit, cached: true };

  const base = await mergeBase(worktree, commit, ctx.baseCommit);
  const files = (await diffNameStatus(worktree, base, commit)).filter((f) =>
    includedPath(ctx.config, f.path),
  );
  const hunkPaths = files.flatMap((f) => (f.oldPath ? [f.oldPath, f.path] : [f.path]));
  const [hunks, blobs] = await Promise.all([
    diffTreeHunks(worktree, base, commit, hunkPaths),
    catFileBatch(worktree, [
      ...files.filter((f) => f.status !== "A").map((f) => `${base}:${f.oldPath ?? f.path}`),
      ...files.filter((f) => f.status !== "D").map((f) => `${commit}:${f.path}`),
    ]),
  ]);
  const version = async (spec: string, path: string): Promise<Version> => {
    const blob = blobs.get(spec);
    if (!blob) return { parsed: null, content: undefined };
    return {
      parsed: await parseCached(ctx.parseCache, path, blob.oid || contentKey(blob.content), blob.content),
      content: blob.content,
    };
  };

  const before = new Map<string, string | undefined>();
  const after = new Map<string, string | undefined>();
  const versions: { file: FileChange; oldPath: string; b: Version; a: Version }[] = [];
  const overlay = new Map<string, IndexedFile | null>();
  for (const f of files) {
    const oldPath = f.oldPath ?? f.path;
    const none: Version = { parsed: null, content: undefined };
    const b = f.status === "A" ? none : await version(`${base}:${oldPath}`, oldPath);
    const a = f.status === "D" ? none : await version(`${commit}:${f.path}`, f.path);
    before.set(oldPath, b.content);
    after.set(f.path, a.content);
    if (f.oldPath) overlay.set(f.oldPath, null);
    overlay.set(f.path, a.parsed && !a.parsed.skipped ? toIndexed(a.parsed) : null);
    // The new content's blob id, so lanes (also on other machines) that end with the same file can tell (R4).
    const contentHash = f.status === "D" ? undefined : blobs.get(`${commit}:${f.path}`)?.oid || undefined;
    versions.push({
      file: {
        ...f,
        hunks: hunks.get(f.path) ?? hunks.get(oldPath) ?? [],
        ...(contentHash ? { contentHash } : {}),
      },
      oldPath,
      b,
      a,
    });
  }
  const view = ctx.index.overlay(overlay);
  const diffs = versions.map(({ file, oldPath, b, a }) =>
    diffFile({
      laneId,
      path: file.path,
      oldPath,
      before: b.parsed,
      after: a.parsed,
      afterContent: a.content ?? null,
      view,
      baseView: ctx.index,
    }),
  );
  const changeSet = assemble(
    laneId,
    base,
    versions.map((v) => v.file),
    diffs,
    { before: (p) => before.get(p), after: (p) => after.get(p) },
    view,
  );
  const baseBlobs = new Map<string, Blob>();
  for (const f of files) {
    const blob = f.status === "A" ? undefined : blobs.get(`${base}:${f.oldPath ?? f.path}`);
    if (blob) baseBlobs.set(f.oldPath ?? f.path, blob);
  }
  const fileRefs = new Map(
    versions.map(
      (v, i) => [v.file.path, { refs: diffs[i]!.refs, baseRefKeys: diffs[i]!.baseRefKeys }] as const,
    ),
  );
  ctx.laneCache.set(laneId, { key, changeSet, overlay, baseBlobs, fileRefs });
  return { changeSet, snapshot: commit, cached: false };
}

export interface PendingEdit {
  /** Absolute path, or relative to the worktree root. */
  file: string;
  /** Full new content (Write). */
  content?: string;
  /** String replacements (Edit / MultiEdit), applied in order to the current content. */
  edits?: { oldString: string; newString: string; replaceAll?: boolean }[];
}

/** Applies Edit-style replacements; returns null when an `oldString` is not found (the edit would fail). */
export function applyEdits(content: string, edits: NonNullable<PendingEdit["edits"]>): string | null {
  let out = content;
  for (const e of edits) {
    if (e.oldString === "") {
      out = e.newString + out;
      continue;
    }
    if (!out.includes(e.oldString)) return null;
    out = e.replaceAll
      ? out.split(e.oldString).join(e.newString)
      : out.replace(e.oldString, () => e.newString);
  }
  return out;
}

function hunksBetween(a: string, b: string) {
  return structuredPatch("a", "b", a, b, "", "", { context: 0 }).hunks.map((h) => ({
    oldStart: h.oldLines === 0 ? h.oldStart - 1 : h.oldStart,
    oldLines: h.oldLines,
    newStart: h.newLines === 0 ? h.newStart - 1 : h.newStart,
    newLines: h.newLines,
  }));
}

/**
 * The lane's change set as it would be after `edit`, computed in memory for that one file. Returns the
 * current change set unchanged when the edit can't be applied or the file isn't analyzed.
 */
export async function projectEdit(
  current: LaneChangeSet,
  worktree: string,
  ctx: ChangeContext,
  edit: PendingEdit,
): Promise<LaneChangeSet> {
  const path = (isAbsolute(edit.file) ? relative(worktree, edit.file) : edit.file).split("\\").join("/");
  if (path.startsWith("..") || !includedPath(ctx.config, path)) return current;
  const existing = current.files.find((f) => f.path === path);
  const oldPath = existing?.oldPath ?? path;
  const working = await readWorking(worktree, path);
  const next = edit.content ?? (edit.edits ? applyEdits(working ?? "", edit.edits) : null);
  if (next === null) return current;

  const baseSpec = `${current.baseCommit}:${oldPath}`;
  // The full computation already read the base version of every file the lane changed. A file the lane hasn't
  // touched yet (an agent's first edit to it, the usual case) is read from git once and kept: the base commit
  // doesn't change, and a git spawn per hook call is most of the budget on Windows.
  const cache = ctx.laneCache.get(current.laneId);
  let baseBlob: Blob | null = existing?.status === "A" ? null : (cache?.baseBlobs.get(oldPath) ?? null);
  if (baseBlob === null && existing?.status !== "A") {
    baseBlob = (await catFileBatch(worktree, [baseSpec])).get(baseSpec) ?? null;
    if (baseBlob) cache?.baseBlobs.set(oldPath, baseBlob);
  }
  const before = baseBlob ? await parseCached(ctx.parseCache, oldPath, baseBlob.oid, baseBlob.content) : null;
  const after = await parseCached(ctx.parseCache, path, gitBlobOid(next), next);

  // Same view as the full computation (all of the lane's files), with this file's projected version.
  const overlay = new Map(ctx.laneCache.get(current.laneId)?.overlay ?? []);
  overlay.set(path, after.skipped ? null : toIndexed(after));
  const view = ctx.index.overlay(overlay);
  const diff = diffFile({
    laneId: current.laneId,
    path,
    oldPath,
    before,
    after,
    afterContent: next,
    view,
    baseView: ctx.index,
  });

  // Moves between this file and another one stay as they were: the other side isn't re-analyzed here.
  const inFile = (id: string) => {
    const file = parseSymbolId(id)?.file;
    return file === path || file === oldPath;
  };
  const afterIds = new Set(after.symbols.map((s) => s.id));
  const movesIn = current.symbolChanges.filter(
    (c) => !inFile(c.symbolId) && c.renamedTo && inFile(c.renamedTo),
  );
  const movesOut = current.symbolChanges.filter(
    (c) => inFile(c.symbolId) && c.renamedTo && !inFile(c.renamedTo),
  );
  const keptIn = movesIn.filter((c) => afterIds.has(c.renamedTo!));
  const lostIn = movesIn
    .filter((c) => !afterIds.has(c.renamedTo!))
    .map((c) => {
      const { renamedTo: _to, after: _after, arityAfter: _arity, ...rest } = c;
      return { ...rest, changeType: "removed" as const };
    });
  const movedTargets = new Set(keptIn.map((c) => c.renamedTo!));
  const movedSources = new Set(movesOut.map((c) => c.symbolId));
  const others = current.symbolChanges.filter(
    (c) => !inFile(c.symbolId) && !(c.renamedTo && inFile(c.renamedTo)),
  );
  const local = pairRenames(
    current.laneId,
    diff.removed.filter((s) => !movedSources.has(s.id)),
    diff.added.filter((s) => !movedTargets.has(s.id)),
    { before: () => baseBlob?.content, after: () => next },
    diff.suppressedSymbols,
  );
  const file: FileChange = {
    path,
    status: baseBlob ? (oldPath !== path ? "R" : "M") : "A",
    hunks: hunksBetween(baseBlob?.content ?? "", next),
    contentHash: gitBlobOid(next),
  };
  if (oldPath !== path) file.oldPath = oldPath;
  const projected: LaneChangeSet = {
    ...current,
    computedAt: new Date().toISOString(),
    files: [...current.files.filter((f) => f.path !== path), ...(baseBlob?.content === next ? [] : [file])],
    symbolChanges: keepReexported(
      [...others, ...keptIn, ...lostIn, ...movesOut, ...diff.changes, ...local],
      view,
    ),
    // Lane-wide, as the full computation does: a call that left another file cancels one arriving here.
    referencesAdded:
      cache?.changeSet === current
        ? laneRefs(new Map(cache.fileRefs).set(path, diff).values())
        : [
            ...current.referencesAdded.filter((r) => r.file !== path),
            ...subtractRefs(diff.refs, diff.baseRefKeys),
          ],
    special: [...current.special.filter((s) => s.file !== path), ...diff.special],
  };
  return sortSet(projected);
}

export { baseUses, MAX_BASE_USE_FILES } from "./base-uses.ts";
