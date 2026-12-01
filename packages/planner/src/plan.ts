// Tasks to a lane plan (ADR 0034). A task's footprint comes from what its text names, resolved against the code
// (one lookup for every task), plus files that often changed together with a path it names. Precision over recall:
// a bare word counts only when it names exactly one symbol, and a task with no footprint runs last, on its own.
import {
  type ClaimTarget,
  type LanePlan,
  LanePlanSchema,
  type PlanEvidence,
  type PlannedTask,
  type PlanOverlap,
  type Task,
} from "@lanekeeper/protocol";
import { claimTargetsOverlap } from "@lanekeeper/rules";

/** Where the planner looks things up: the daemon's `symbols` and `coChanges` RPCs in `lk plan`, a fake in tests. */
export interface PlanResolver {
  symbols(q: { names: string[]; paths: string[] }): Promise<{
    baseCommit: string;
    byName: Record<string, string[]>;
    files: string[];
    /** Files holding a route, env var or dependency of that name (names without hits are left out). */
    special?: Record<string, string[]>;
  }>;
  coChanges(paths: string[]): Promise<{ pairs: { path: string; with: string; times: number }[] }>;
}

export interface PlanOptions {
  now?: Date;
}

/** A co-change counts from this many shared commits. */
const MIN_COCHANGE = 3;
const MAX_COCHANGE_PER_TASK = 5;
/** Backticked code may name a few symbols (overloads, same name in two files); more is too vague to claim. */
const MAX_CODE_MATCHES = 3;
const MAX_NAMES_PER_TASK = 60;

const STOPWORDS = new Set(
  "about after again also because before being both could does done each from have here into just like make many more most much must only other over same should some such than that their them then there these they this those through under very want were what when where which while will with would your".split(
    " ",
  ),
);

const EXT = "ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|cs|php|md|json|ya?ml|toml|sql|css|html";
// A path with a directory and an extension, a bare file with a known extension, or a dotfile (.env, .gitignore).
const PATH = new RegExp(
  `^(?:[\\w.-]+/)+[\\w.-]+\\.\\w{1,8}$|^[\\w-]+\\.(?:${EXT})$|^\\.[A-Za-z0-9][\\w.-]*$`,
);
/** Repository-relative, the way the index names files. */
const repoPath = (s: string) => s.replace(/^(?:\.\/)+/, "");
const IDENT = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\(\))?/g;

/** Code-shaped: dotted, snake_case, camelCase, or written as a call. */
const codeShaped = (s: string) => s.endsWith("()") || /[._]/.test(s) || /[a-z][A-Z]/.test(s);

export interface Mentions {
  /** Backticked code and code-shaped names. */
  code: string[];
  paths: string[];
  /** Route paths such as /users/{id}/items. */
  routes: string[];
  /** Other words of four letters or more. */
  words: string[];
}

/** What a task's text names, in order of first mention. */
export function mentionsIn(text: string): Mentions {
  const code: string[] = [];
  const paths: string[] = [];
  const routes: string[] = [];
  const words: string[] = [];
  const add = (list: string[], s: string) => {
    if (s && !list.includes(s)) list.push(s);
  };
  const rest = text.replace(/`([^`\n]{1,200})`/g, (_, inner: string) => {
    const s = inner.trim();
    if (PATH.test(s)) add(paths, repoPath(s));
    else add(code, s.replace(/\(.*$/, ""));
    return " ";
  });
  // Routes come out before the text is split, since their {params} would split them.
  const prose = rest.replace(/(^|\s)(\/[\w{}:.\-/]*[\w}])/g, (_, before: string, route: string) => {
    if (/[A-Za-z]/.test(route)) add(routes, route);
    return before;
  });
  for (const token of prose.split(/[\s,;:!?"'()[\]{}<>]+/)) {
    const t = token.replace(/\.+$/, "");
    if (PATH.test(t)) {
      add(paths, repoPath(t));
      continue;
    }
    for (const m of t.match(IDENT) ?? []) {
      if (codeShaped(m)) add(code, m.replace(/\(\)$/, ""));
      else if (m.length >= 4 && !STOPWORDS.has(m.toLowerCase())) add(words, m);
    }
  }
  return { code, paths, routes, words };
}

const keyOf = (t: ClaimTarget) => (t.type === "symbol" ? `s:${t.symbolId}` : `p:${t.glob}`);
const symbol = (symbolId: string): ClaimTarget => ({ type: "symbol", symbolId });
const path = (glob: string): ClaimTarget => ({ type: "path", glob });

class Footprint {
  readonly items = new Map<string, { target: ClaimTarget; evidence: PlanEvidence[] }>();
  add(target: ClaimTarget, evidence: PlanEvidence) {
    const item = this.items.get(keyOf(target));
    if (!item) this.items.set(keyOf(target), { target, evidence: [evidence] });
    else if (item.evidence.length < 5) item.evidence.push(evidence);
  }
}

/** The plan for `tasks`: footprints, overlaps, waves (unknown tasks last, each alone) and claims. */
export async function planLanes(
  tasks: readonly Task[],
  r: PlanResolver,
  opts: PlanOptions = {},
): Promise<LanePlan> {
  const mentions = tasks.map((t) => mentionsIn(t.text));
  const names = [
    ...new Set(mentions.flatMap((m) => [...m.code, ...m.routes, ...m.words].slice(0, MAX_NAMES_PER_TASK))),
  ];
  const asked = [...new Set(mentions.flatMap((m) => m.paths))];
  const found = await r.symbols({ names, paths: asked });
  const files = new Set(found.files);
  const prints = mentions.map((m) => {
    const f = new Footprint();
    for (const p of m.paths) if (files.has(p)) f.add(path(p), { kind: "mention", quote: p });
    for (const n of m.code) {
      const ids = found.byName[n] ?? [];
      if (ids.length <= MAX_CODE_MATCHES)
        for (const id of ids) f.add(symbol(id), { kind: "mention", quote: n });
    }
    for (const w of m.words) {
      const ids = found.byName[w] ?? [];
      if (ids.length === 1) f.add(symbol(ids[0]!), { kind: "mention", quote: w });
    }
    // Routes, env vars and dependencies live in files, not symbols: their files are the targets (a dependency's is
    // its manifest), with the same rule as symbols for how many a mention may name.
    const special = found.special ?? {};
    for (const [names, most] of [
      [[...m.code, ...m.routes], MAX_CODE_MATCHES],
      [m.words, 1],
    ] as const)
      for (const n of names) {
        const at = special[n] ?? [];
        if (at.length <= most) for (const file of at) f.add(path(file), { kind: "mention", quote: n });
      }
    return f;
  });
  // Files that often changed together with a path a task names: predicted, never claimed.
  const named = [...new Set(mentions.flatMap((m) => m.paths.filter((p) => files.has(p))))];
  if (named.length) {
    const { pairs } = await r.coChanges(named);
    mentions.forEach((m, i) => {
      const often = pairs
        .filter((c) => c.times >= MIN_COCHANGE && m.paths.includes(c.path))
        .sort((a, b) => b.times - a.times || a.with.localeCompare(b.with))
        .slice(0, MAX_COCHANGE_PER_TASK);
      for (const c of often) prints[i]!.add(path(c.with), { kind: "cochange", with: c.path, times: c.times });
    });
  }

  const overlaps: PlanOverlap[] = [];
  const shared = new Map<string, Set<string>>(); // task id → symbols it shares with another task
  for (let i = 0; i < tasks.length; i++)
    for (let j = i + 1; j < tasks.length; j++) {
      const targets = new Map<string, ClaimTarget>();
      let high = false;
      for (const a of prints[i]!.items.values())
        for (const b of prints[j]!.items.values())
          if (claimTargetsOverlap(a.target, b.target)) {
            targets.set(keyOf(a.target), a.target);
            targets.set(keyOf(b.target), b.target);
            if (a.target.type === "symbol" && b.target.type === "symbol") {
              high = true;
              for (const id of [tasks[i]!.id, tasks[j]!.id])
                shared.set(id, (shared.get(id) ?? new Set()).add(a.target.symbolId));
            }
          }
      if (targets.size)
        overlaps.push({
          tasks: [tasks[i]!.id, tasks[j]!.id],
          targets: [...targets.values()].slice(0, 20),
          severity: high ? "high" : "warn",
          suggested: false,
        });
    }

  // Waves: each predicted task goes after every earlier task it shares a symbol with; unknown tasks follow alone.
  const wave = new Map<string, number>();
  const unknown = tasks.filter((_, i) => prints[i]!.items.size === 0).map((t) => t.id);
  for (const t of tasks) {
    if (unknown.includes(t.id)) continue;
    const after = overlaps
      .filter((o) => o.severity === "high" && o.tasks[1] === t.id)
      // The earlier task shares a symbol, so it has a footprint and a wave already.
      .map((o) => wave.get(o.tasks[0])!);
    wave.set(t.id, after.length ? Math.max(...after) + 1 : 0);
  }
  const waves: string[][] = [];
  for (const [id, w] of wave) {
    const at = waves[w] ?? [];
    at.push(id);
    waves[w] = at;
  }
  const ordered = [...waves.filter(Boolean), ...unknown.map((id) => [id])];

  const planned: PlannedTask[] = tasks.map((t, i) => {
    const footprint = [...prints[i]!.items.values()];
    return {
      id: t.id,
      title: t.title,
      footprint,
      claims: footprint
        .filter((f) => f.evidence.some((e) => e.kind === "mention"))
        .map((f) => ({
          target: f.target,
          mode: f.target.type === "symbol" && shared.get(t.id)?.has(f.target.symbolId) ? "exclusive" : "soft",
        })),
    };
  });
  return LanePlanSchema.parse({
    version: 1,
    baseCommit: found.baseCommit,
    createdAt: (opts.now ?? new Date()).toISOString(),
    usedModel: false,
    tasks: planned,
    overlaps,
    waves: ordered,
    unknown,
  });
}
