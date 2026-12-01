# Lanekeeper — Complete Implementation Plan

> **Lanekeeper keeps every AI coding agent in its lane.**
> It watches all the agents working on one codebase, warns them the moment their changes collide,
> tests their work *together* before it merges, and gives teams one live view of every agent.

This document is the single source of truth for building Lanekeeper end to end: v0.1 (local) → v0.2 (agents)
→ v0.3 (CI) → v1 (team cloud) → v2 (enterprise). It is written to be executed by an AI coding agent
(Claude Code) in one continuous run, milestone by milestone. Companion files:

- `DESIGN.md` — visual design system for the website and dashboard (mandatory for any UI work)
- `CLAUDE.md` — repo rules for the building agent (copy to repo root)
- `KICKOFF_PROMPT.md` — the prompt that starts the build

---

## Table of contents

1. Product definition
2. Principles (non-negotiable)
3. System architecture
4. Tech stack
5. Repository layout
6. Core data model (shared types)
7. Git layer
8. Parsing & symbol extraction
9. Change model
10. Clash rules engine
11. Local store (SQLite)
12. Daemon
13. CLI
14. Claude Code integration (hooks + plugin)
15. MCP server & other agents
16. GitHub Action (combined check + merge plan)
17. Sync protocol (local ⇄ cloud)
18. Cloud (Cloudflare) — API, RepoRoom, D1, queues
19. Auth (GitHub OAuth, CLI device flow, API tokens)
20. Dashboard
21. Slack integration
22. Billing
23. Policies (v2)
24. Audit log (v2)
25. Agent cost tracking (v2)
26. SSO (v2)
27. Self-hosted server (v2)
28. Website & docs
29. Quality: testing, bench suite, performance budgets
30. Security & privacy
31. Observability & telemetry
32. Release & distribution
33. Milestones (build order with acceptance gates)
34. Human-required setup (things the agent cannot do)
35. Definition of done (whole product)

---

## 1. Product definition

### The problem
Developers now run several AI coding agents in parallel (Claude Code, Cursor, Codex, Devin…), usually one per
git worktree or branch. Each agent's work is correct on its own and passes its own tests. When the branches are
merged, they break each other:

- Agent A changes `login(user)` → `login(user, opts)`. Agent B adds a new call `login(user)`. Git merges cleanly. `main` is broken.
- Agent A deletes `formatDate()`. Agent B starts using it.
- Both agents add database migration `0042_*.sql`.
- Both edit the same function in different ways.

Git only detects same-line conflicts. CI only tests each branch alone. Nothing checks whether parallel work still
fits together — and the agents cannot see each other.

### What Lanekeeper does
1. **Sees every lane.** A lane = one worktree/branch with one or more agents (or a human) working in it.
2. **Maps changes to code symbols** (functions, classes, types, exports) — not just lines.
3. **Detects clashes between lanes** live, using a deterministic rules engine.
4. **Tells agents before they write the breaking code** (Claude Code hooks, MCP, agent instructions).
5. **Lets agents claim code** ("I'm refactoring `auth/`") so others steer around it.
6. **Checks PRs together in CI** (in-memory merges, combined build/tests on risky pairs) and **suggests a merge order**.
7. **Team mode (paid):** lanes on different machines see each other live; dashboard, Slack alerts.
8. **Company mode (paid):** policies for what agents may touch, tamper-evident audit log, cost per agent/task, SSO, self-hosting.

### Who it is for
- **Primary:** developers and small teams (2–50 engineers) running multiple coding agents in parallel.
- **Secondary:** engineering leaders who need control and visibility over agent work (v2).

### Packaging & pricing (configurable, not hard-coded)
| Plan | Includes | Price |
|---|---|---|
| **Free / OSS** | CLI, daemon, hooks, MCP, GitHub Action on public repos, single machine | $0 |
| **Team** | Cross-machine sync, dashboard, Slack, Action on private repos, 90-day history | $24 per active developer / month (annual $20) |
| **Enterprise** | Policies at org level, audit log export, cost tracking, SSO/SCIM, self-hosted, hashed-metadata mode, SLA | Custom |

"Active developer" = distinct GitHub user whose machine synced at least one lane in the billing month.

### Explicit non-goals
- Not a coding agent. Not an AI code reviewer. Not a git replacement. Not a CI system.
- Lanekeeper never sends source code to its servers (see §30).

---

## 2. Principles (non-negotiable)

1. **Fail open.** If Lanekeeper crashes, times out, or the cloud is down, agents continue normally. A bug in
   Lanekeeper must never block someone's work. Every hook has a hard timeout and returns "no opinion" on error.
2. **Precision over recall.** A false alarm costs more than a missed clash (people uninstall noisy tools).
   High-severity warnings require high confidence. Everything is measured by the bench suite (§29).
3. **Fast.** Pre-edit hook check p95 < 100 ms end-to-end with the daemon warm.
4. **Code never leaves the machine/CI.** The cloud receives metadata only: paths, symbol names (or hashes),
   signatures' hashes, claims, clash records. Enforced by schema + tests.
5. **Deterministic core.** Clash detection is rule-based and reproducible. No LLM calls in the core path.
   (Optional LLM explanations may come later behind a flag; not in this plan.)
6. **Works offline and alone.** Everything local works with zero accounts.
7. **Agent-neutral.** First-class Claude Code; MCP + instruction files for every other agent.
8. **One engine everywhere.** The same rules package runs in the daemon, the GitHub Action and the cloud room.

---

## 3. System architecture

```
 Developer machine                                                Lanekeeper Cloud (Cloudflare)
┌─────────────────────────────────────────────────────────┐     ┌───────────────────────────────────┐
│  Claude Code ── hooks ─┐   Cursor/Codex ── MCP ─┐        │     │ Worker API (Hono)                 │
│                        ▼                        ▼        │     │  • auth, orgs, repos, billing     │
│                ┌──────────── lanekeeper daemon ───────┐  │ WS  │  • GitHub/Slack/Paddle webhooks   │
│                │ git layer · parser · change model    │◄─┼────►│ RepoRoom Durable Object (1/repo)  │
│                │ rules engine · claims · policies     │  │meta │  • live lanes, claims, clashes    │
│                │ SQLite state (in git common dir)     │  │only │  • same rules engine              │
│                └──────────────────────────────────────┘  │     │ D1 · Queues · R2 · KV             │
│                 ▲ unix socket / named pipe                │     │ Dashboard + Website (Pages)       │
│        lanekeeper CLI (status, claim, check, …)           │     └──────────────▲────────────────────┘
└─────────────────────────────────────────────────────────┘                    │ results (metadata)
                                                          ┌─────────────────────┴───────────────────┐
                                                          │ GitHub Action (customer CI)             │
                                                          │ in-memory merges · rules · combined     │
                                                          │ tests on risky pairs · merge plan       │
                                                          └─────────────────────────────────────────┘
```

**Runtime split**
- `@lanekeeper/rules` and `@lanekeeper/protocol` are **pure TypeScript** (no Node APIs) → run in Node, Bun,
  Cloudflare Workers.
- `@lanekeeper/analysis` (git + tree-sitter) runs in Node/Bun (daemon, CLI, Action).
- Cloud and self-hosted server share `@lanekeeper/room` (pure room logic) with two hosts:
  Cloudflare Durable Object, and Node (self-hosted).

---

## 4. Tech stack

| Concern | Choice | Notes |
|---|---|---|
| Language | TypeScript 5.x, `strict: true`, ESM only | |
| Monorepo | pnpm workspaces + Turborepo | |
| Runtime | Node ≥ 20 (npm users); Bun for compiled binaries | `bun build --compile` for single-file binaries |
| Build libs | tsup | |
| Tests | Vitest; `@cloudflare/vitest-pool-workers` for Worker/DO; Playwright for web | |
| Lint/format | Biome | one tool, fast |
| Validation | zod (all external inputs, protocol messages, config files) | |
| Parsing | `web-tree-sitter` (WASM) + grammar WASMs + tags queries | portable: no native builds |
| Local DB | SQLite via `better-sqlite3` (Node) / `bun:sqlite` (binary) behind a tiny adapter | WAL mode |
| IPC | Unix domain socket (macOS/Linux), named pipe (Windows); newline-delimited JSON-RPC 2.0 | |
| MCP | `@modelcontextprotocol/sdk`, stdio transport | |
| Action | JavaScript action (node20), bundled with `@vercel/ncc` or tsup into `dist/` | |
| Cloud | Cloudflare Workers + Hono, Durable Objects (SQLite storage, WebSocket Hibernation, alarms), D1 + Drizzle ORM, Queues, R2, KV | |
| Auth | GitHub OAuth via `arctic`; custom device flow; opaque API tokens (hashed) | |
| SSO | WorkOS (SAML/OIDC, SCIM) | v2 |
| Billing | Paddle (merchant of record) behind `BillingProvider` interface; Stripe adapter optional | verify India-seller support at signup |
| Dashboard | React 19 + Vite + TanStack Router + TanStack Query + Radix primitives + CSS variables from DESIGN.md | |
| Website/docs | Astro (static) + MDX content collections, custom layout (no stock theme), Cloudflare Pages | |
| Errors | Sentry (cloud + dashboard); local errors to `~/.lanekeeper/logs` | |
| Product analytics | PostHog — website & dashboard; CLI telemetry **opt-in only** | |
| Self-host | Node server + SQLite (default) in Docker; docker-compose | v2 |

**Before using any external API** (Claude Code hooks/plugins, MCP SDK, Cloudflare DO/D1/Queues, GitHub
Checks/App, Paddle, WorkOS, Slack), read its current official docs and record the exact version/contract in
`docs/decisions/` (one ADR per integration). APIs drift; do not code from memory.

Key docs:
- Claude Code hooks: https://docs.claude.com/en/docs/claude-code/hooks
- Claude Code plugins & marketplaces: https://docs.claude.com/en/docs/claude-code/plugins
- MCP: https://modelcontextprotocol.io
- Cloudflare Durable Objects: https://developers.cloudflare.com/durable-objects/
- Cloudflare D1: https://developers.cloudflare.com/d1/ · Queues: https://developers.cloudflare.com/queues/
- GitHub Checks API: https://docs.github.com/en/rest/checks · GitHub Apps: https://docs.github.com/en/apps
- `git merge-tree --write-tree` (git ≥ 2.38): https://git-scm.com/docs/git-merge-tree
- tree-sitter tags queries: https://tree-sitter.github.io/tree-sitter/4-code-navigation.html

---

## 5. Repository layout

```
lanekeeper/
├─ packages/
│  ├─ protocol/        # zod schemas + types shared by everything (pure TS)
│  ├─ rules/           # clash rules engine, merge planner, policy evaluator (pure TS)
│  ├─ analysis/        # git layer, tree-sitter parsing, symbol extraction, change model (Node)
│  ├─ store/           # SQLite schema, migrations, repository functions (Node/Bun)
│  ├─ daemon/          # long-running per-repo process: watcher, indexer, IPC server, sync client
│  ├─ cli/             # `lanekeeper` / `lk` binary
│  ├─ hooks/           # Claude Code hook entrypoints (thin; talk to daemon)
│  ├─ mcp/             # MCP server (stdio)
│  ├─ action/          # GitHub Action
│  ├─ room/            # pure RepoRoom logic (lanes, claims, leases, clash fan-out)
│  ├─ sdk/             # tiny client for the cloud API (used by CLI, Action, dashboard)
│  └─ ui/              # design tokens + shared React components (dashboard; tokens also used by website)
├─ apps/
│  ├─ cloud/           # Cloudflare Worker: Hono API, RepoRoom DO host, queues consumers
│  ├─ server/          # self-hosted Node host for the same API + room (v2)
│  ├─ dashboard/       # React app
│  └─ web/             # Astro marketing site + docs
├─ plugin/             # Claude Code plugin (plugin.json, hooks.json, .mcp.json, skills/)
├─ bench/              # clash scenario corpus + runner + accuracy report
├─ e2e/                # end-to-end tests (multi-worktree, hook payload replay, Action on fixture repos)
├─ docs/
│  ├─ decisions/       # ADRs
│  └─ plan/            # this plan, DESIGN.md
├─ .github/workflows/  # CI, release, bench
├─ CLAUDE.md
├─ PROGRESS.md         # running build log (milestone status, decisions, open issues)
└─ SETUP.md            # human-required steps (accounts, secrets) — generated during build
```

---

## 6. Core data model (`@lanekeeper/protocol`)

All types are zod schemas with inferred TS types. Names below are normative.

```ts
type RepoId = string;          // stable: sha256(normalized remote URL) or "local:<sha256(git common dir)>"
type LaneId = string;          // sha256(repoId + worktree path + branch) truncated to 16 hex
type SymbolId = string;        // `${lang}:${relPath}#${qualifiedName}` e.g. "ts:src/auth.ts#AuthService.login"

type AgentKind = "claude-code" | "cursor" | "codex" | "copilot" | "devin" | "human" | "other";

interface Lane {
  id: LaneId; repoId: RepoId;
  worktreePath: string;        // local only; never synced (synced form uses laneLabel)
  laneLabel: string;           // e.g. workspace dir name "moscow" or branch name
  branch: string | null; baseRef: string;   // e.g. "origin/main"
  baseCommit: string; headCommit: string | null;
  machineId: string; owner: { githubLogin?: string; name?: string };
  agents: AgentSession[];
  lastActivityAt: string;      // ISO
  status: "active" | "idle" | "stale" | "merged";
}

interface AgentSession {
  sessionId: string; kind: AgentKind; laneId: LaneId;
  startedAt: string; lastSeenAt: string;
  intent?: string;             // latest user-stated task summary (optional, from hook/MCP)
}

type SymbolKind = "function" | "method" | "class" | "interface" | "type" | "enum"
                | "variable" | "constant" | "module" | "route" | "migration" | "dependency" | "env";

interface SymbolDef {
  id: SymbolId; kind: SymbolKind; name: string; qualifiedName: string;
  file: string; range: { startLine: number; endLine: number };
  exported: boolean;
  signatureHash: string;       // hash of normalized signature (params, return type, generics)
  bodyHash: string;            // hash of normalized body (whitespace/comments stripped)
  signatureText?: string;      // local only (never synced in hashed mode)
}

type ChangeType = "added" | "removed" | "body_changed" | "signature_changed" | "renamed" | "moved";

interface SymbolChange {
  laneId: LaneId; symbolId: SymbolId; kind: SymbolKind; changeType: ChangeType;
  renamedTo?: SymbolId; exported: boolean;
  before?: Pick<SymbolDef, "signatureHash" | "bodyHash">;
  after?: Pick<SymbolDef, "signatureHash" | "bodyHash">;
}

interface ReferenceAdded {       // a reference that appears in the lane's changed code but not at base
  laneId: LaneId; fromSymbolId: SymbolId | null; file: string; line: number;
  targetName: string;             // identifier as written
  resolved?: SymbolId;            // if resolvable via imports/same file
  confidence: number;             // 0..1
}

interface LaneChangeSet {
  laneId: LaneId; baseCommit: string; computedAt: string;
  files: { path: string; status: "A" | "M" | "D" | "R"; oldPath?: string; hunks: Hunk[] }[];
  symbolChanges: SymbolChange[];
  referencesAdded: ReferenceAdded[];
  special: SpecialChange[];       // migrations, lockfiles, routes, env vars (see §10 R7–R9)
}

interface Claim {
  id: string; laneId: LaneId; sessionId?: string;
  target: { type: "symbol"; symbolId: SymbolId } | { type: "path"; glob: string };
  intent: string; mode: "soft" | "exclusive";
  createdAt: string; expiresAt: string;    // lease; renewed by activity/heartbeat
}

type Severity = "info" | "warn" | "high";

interface Clash {
  id: string;                    // deterministic hash of (rule, sorted lanes, symbols)
  rule: RuleId; severity: Severity; confidence: number;
  lanes: [LaneId, LaneId];
  symbols: SymbolId[]; files: string[];
  summary: string;               // one line, human + agent readable
  detail: string;                // what happened in each lane
  suggestion: string;            // concrete next action for the agent
  firstSeenAt: string; lastSeenAt: string;
  state: "open" | "acknowledged" | "resolved" | "suppressed";
}

interface MergePlan {
  order: LaneId[] | string[];    // lanes locally, PR numbers in CI
  edges: { before: string; after: string; reason: string; clashId?: string }[];
  cycles: string[][];            // must be resolved manually
  notes: string[];
}

type Decision = { kind: "allow" } | { kind: "warn"; clashes: Clash[] } | { kind: "deny"; clashes: Clash[]; reason: string };
```

---

## 7. Git layer (`@lanekeeper/analysis/git`)

Shell out to `git` (require ≥ 2.38; `lanekeeper doctor` checks). Never use libgit2.

Functions (all async, all with timeouts):
- `repoRoot(cwd)`, `gitCommonDir(cwd)` (`git rev-parse --git-common-dir` — shared by all worktrees).
- `listWorktrees()` → parse `git worktree list --porcelain` (path, HEAD, branch, bare/detached/locked/prunable).
- `defaultBase()` → `origin/HEAD` symbolic ref → fallback `origin/main` → `origin/master` → `main`. Overridable in config.
- `mergeBase(a, b)`.
- `changedFiles(worktree, base)` → **includes uncommitted and untracked changes** (agents rarely commit as they go):
  `git -C <wt> diff --name-status -M <mergeBase>` + `git -C <wt> ls-files --others --exclude-standard`.
- `fileAt(ref, path)` (`git show ref:path`) and working-tree read for current content.
- `hunks(worktree, base, path)` → `git diff -U0` parsed into `{oldStart, oldLines, newStart, newLines}`.
- `mergeTree(a, b)` → `git merge-tree --write-tree --name-only --messages <a> <b>`; returns `{clean, treeOid, conflictedPaths, messages}`.
  For uncommitted lanes, first snapshot the working tree into a temporary tree object
  (`git stash create` is NOT allowed — it touches the shared stash; instead use a temp index:
  `GIT_INDEX_FILE=<tmp> git add -A && git write-tree`, then `git commit-tree` to a dangling commit) — never
  modify the user's index, stash, or refs.
- All git calls: `-c core.quotepath=off`, `LC_ALL=C`, `GIT_OPTIONAL_LOCKS=0` (avoid lock contention with agents).

Tests: build fixture repos programmatically (`e2e/fixtures/make-repo.ts`) with multiple worktrees, renames,
untracked files, detached HEADs, submodules (ignored), and paths with spaces/unicode.

---

## 8. Parsing & symbol extraction (`@lanekeeper/analysis/parse`)

- Use `web-tree-sitter`; ship grammar `.wasm` files in the package; lazy-load per language.
- **Tier 1 (launch, high precision):** TypeScript, TSX, JavaScript, Python.
- **Tier 2 (best effort, tags-query based):** Go, Rust, Java, Kotlin, Swift, Ruby, C#, PHP.
  Tier 2 symbols only produce `warn` severity at most until they pass the bench thresholds.
- Per language provide:
  - `definitions.scm` (functions, methods, classes, interfaces, types, enums, exported consts) with qualified names
    (class/namespace nesting).
  - `references.scm` (call expressions, identifiers in type positions, JSX elements, decorators).
  - `imports.scm` (ES imports/requires, Python imports) → module resolution for reference resolving.
  - `signature(node)` normalizer: parameters (names, types, defaults, optional/rest), return type, generics,
    async/generator flags, visibility. Hash with sha256 → hex16.
  - `body(node)` normalizer: strip comments & whitespace → hash.
- **TS/JS module resolution:** relative imports → files (try `.ts .tsx .js .jsx .mjs .cjs /index.*`); respect
  `tsconfig.json` `paths`/`baseUrl` (read + cache); bare specifiers = external (ignored).
- **Python resolution:** relative + package-absolute imports within repo roots (detect `pyproject.toml` / `src/` layout).
- **Special extractors** (language-agnostic, file-pattern based):
  - Migrations: `**/migrations/**`, `**/migrate/**`, `prisma/migrations/**`, `alembic/versions/**`, `db/migrate/**`
    → symbol kind `migration` with sequence number/timestamp parsed from filename.
  - Dependency manifests: `package.json` (deps/devDeps), `pyproject.toml`, `requirements*.txt`, `go.mod`,
    `Cargo.toml` → symbol kind `dependency` (`dep:npm:react`).
  - Lockfiles: changes recorded as special, not parsed.
  - Env vars: `.env.example`, `process.env.X`, `os.environ["X"]` → kind `env`.
  - Routes (Tier 1 frameworks, best effort): Express/Hono/Fastify `app.get("/x")`, Next.js `app/**/route.ts`
    and `pages/api/**`, FastAPI/Flask decorators → kind `route` (`route:GET /users/:id`).
- **Incremental:** cache parse results by `(path, contentHash)` in SQLite; re-parse only changed content.
- **Limits:** skip files > 1 MB, generated/vendored dirs (`node_modules`, `dist`, `build`, `.next`, `vendor`,
  `__pycache__`, anything in `.gitignore`), and binary files.

---

## 9. Change model (`@lanekeeper/analysis/changes`)

For a lane: `computeChangeSet(lane): LaneChangeSet`
1. Files = `changedFiles(worktree, mergeBase(lane, base))`.
2. For each file: parse base version and current version → `SymbolDef[]` each.
3. Match symbols by `id`:
   - only in after → `added`; only in before → `removed`;
   - in both: signatureHash differs → `signature_changed` (takes precedence) else bodyHash differs → `body_changed`.
4. **Rename/move detection:** pair `removed` + `added` of the same kind where bodyHash equal (or normalized-body
   similarity ≥ 0.85 via token Jaccard) → `renamed` (same file) / `moved` (different file). Keep `renamedTo`.
5. **References added:** for each hunk's new lines, collect references (from `references.scm`) not present in the
   base version of the same enclosing symbol; resolve via imports; confidence:
   resolved via import/same-file = 0.95; unique name in repo symbol index = 0.8; ambiguous = 0.4.
6. Special changes (migrations, deps, env, routes, lockfiles).
7. Cache the change set keyed by `(laneId, baseCommit, worktree content fingerprint)`;
   fingerprint = hash of (`git diff` stat + mtimes of changed files) for speed.

**Pre-edit projection** (used by hooks): given a pending edit (file + old/new strings or full content), compute the
*prospective* change set for that file only, by applying the edit in memory. Must be < 50 ms for a 2,000-line file.

---

## 10. Clash rules engine (`@lanekeeper/rules`)

Pure function: `detectClashes(changeSets: LaneChangeSet[], claims: Claim[], config: RulesConfig): Clash[]`
evaluated pairwise over lanes sharing the same `repoId` and compatible base (same base branch).

| Rule | Trigger | Severity | Confidence | Suggestion (to agent) |
|---|---|---|---|---|
| **R1 SAME_SYMBOL** | both lanes `body_changed`/`signature_changed` the same symbol | warn (high if both `signature_changed`) | 0.9 | "Lane X is also changing `S`. Coordinate: keep your change minimal or wait for X." |
| **R2 SIGNATURE_BREAK** | lane A `signature_changed` S; lane B has `referencesAdded` resolving to S (or same name, conf ≥ 0.8) | high | min(0.95, ref.conf) | "S's signature is changing in lane A to …; update your call at file:line or coordinate." |
| **R3 REMOVED_DEPENDENCY** | A `removed`/`renamed` S; B references S | high | ref.conf | "S is removed/renamed to T in lane A. Use T or don't depend on S." |
| **R4 TEXT_OVERLAP** | overlapping hunks in same file (pre-check), confirmed by `mergeTree` when available | warn (high if merge-tree conflict) | 1.0 when confirmed | "You and lane A are editing the same lines in file." |
| **R5 CLAIM_CONFLICT** | edit touches symbol/path under another lane's active claim | warn (soft) / high (exclusive) | 1.0 | "Lane A claimed `auth/**` for: '<intent>'. Avoid or ask the user." |
| **R6 TYPE_SHAPE_CHANGE** | A changes interface/type/class fields (signature hash of type); B adds references to that type | warn | 0.8 | "Type T's shape is changing in lane A." |
| **R7 MIGRATION_COLLISION** | both lanes add migrations with same sequence number, or interleaving timestamps touching the same table name | high | 0.95 | "Both lanes add migration 0042. Renumber after lane A merges." |
| **R8 DEPENDENCY_DIVERGENCE** | both change the same dependency to different versions, or both modify a lockfile | warn | 0.9 | "Both lanes change `react` (18.3 vs 19.0)." |
| **R9 ROUTE_OR_ENV_COLLISION** | both add same route/method or same env var with different meaning | warn | 0.85 | "Both lanes add `GET /users/:id`." |
| **R10 COMBINED_FAILURE** | CI only: combined build/test fails while each alone passes | high | 1.0 | "PR #12 + PR #15 fail together: <first failing test>." |

**Scoring & decisions**
- Each clash: `severity`, `confidence`. Report threshold: confidence ≥ 0.6 (configurable).
- Hook decision (`decide(edit, clashes, mode)`):
  - `mode: "warn"` (default): never deny; surface clashes as context.
  - `mode: "block"`: deny only if `severity == high && confidence ≥ 0.9` and the clash is *introduced by this edit*
    (not pre-existing), else warn.
  - Policies (§23) can force deny/allow for paths.
- **Suppression:** `lanekeeper ack <clashId>` (acknowledged → stops repeating for that pair until either side changes
  the symbol again); `// lanekeeper-ignore R2` line comments; `.lanekeeper/config.yml` `ignore:` globs.
- **De-duplication:** same `Clash.id` across recomputations; update `lastSeenAt` only.

**Merge planner** (`planMerge(lanesOrPRs, clashes)`):
- Edge `A → B` (A first) when B depends on A's new/changed API (R2/R3/R6 where A changed S, B references new form),
  or when B's migration must be renumbered after A (R7: earlier-created first).
- For R1/R4 with no dependency: order by smaller change set first (less rebase pain), tie → older lane first.
- Topological sort (Kahn); report cycles with explanation.

**Quality bar:** every rule has unit tests (positive, negative, edge) and bench scenarios (§29).

---

## 11. Local store (`@lanekeeper/store`)

Location: `<git-common-dir>/lanekeeper/state.db` (shared by all worktrees of the repo; not tracked by git).
Global: `~/.lanekeeper/` (config, credentials via OS keychain where available — `keytar`-free approach:
macOS `security`, Linux libsecret via `secret-tool` if present, else file with 0600 perms), logs.

Pragmas: `journal_mode=WAL`, `busy_timeout=2000`, `synchronous=NORMAL`.

Tables (migrations versioned in code):
```sql
meta(key TEXT PRIMARY KEY, value TEXT);
lanes(id TEXT PRIMARY KEY, worktree_path TEXT, label TEXT, branch TEXT, base_ref TEXT, base_commit TEXT,
      head_commit TEXT, status TEXT, last_activity_at TEXT, machine_id TEXT);
sessions(id TEXT PRIMARY KEY, lane_id TEXT, kind TEXT, intent TEXT, started_at TEXT, last_seen_at TEXT);
parse_cache(path TEXT, content_hash TEXT, lang TEXT, symbols_json TEXT, refs_json TEXT, imports_json TEXT,
            PRIMARY KEY(path, content_hash));
change_sets(lane_id TEXT PRIMARY KEY, fingerprint TEXT, base_commit TEXT, json TEXT, computed_at TEXT);
claims(id TEXT PRIMARY KEY, lane_id TEXT, session_id TEXT, target_type TEXT, target TEXT, intent TEXT,
       mode TEXT, created_at TEXT, expires_at TEXT);
clashes(id TEXT PRIMARY KEY, rule TEXT, severity TEXT, confidence REAL, lane_a TEXT, lane_b TEXT,
        json TEXT, state TEXT, first_seen_at TEXT, last_seen_at TEXT);
events(seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, type TEXT, lane_id TEXT, session_id TEXT,
       json TEXT, prev_hash TEXT, hash TEXT);          -- audit chain (§24)
usage(session_id TEXT, model TEXT, input_tokens INT, output_tokens INT, cache_read INT, cache_write INT,
      cost_usd REAL, at TEXT);                         -- §25
sync_outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT, created_at TEXT);   -- §17
```

---

## 12. Daemon (`@lanekeeper/daemon`)

One daemon per repository (keyed by git common dir).
- **Start:** auto-started by any CLI/hook call if not running (`spawn` detached, write pidfile + socket in
  `<git-common-dir>/lanekeeper/`). Single-instance lock via pidfile + socket probe. Idle shutdown after 30 min
  with no activity (configurable).
- **IPC:** JSON-RPC 2.0 over unix socket / named pipe. Methods:
  `ping`, `status`, `checkEdit`, `recordEdit`, `sessionStart`, `sessionEnd`, `claim`, `release`, `listClaims`,
  `clashes`, `ack`, `mergePlan`, `reindex`, `syncStatus`, `usage`.
- **Watcher:** watch every worktree (chokidar / `fs.watch` recursive where supported), debounce 150 ms, ignore
  generated dirs; on change → mark lane dirty → recompute change set incrementally → rerun rules for pairs
  involving that lane → persist clashes → emit events → sync outbox.
- **Worktree discovery:** poll `git worktree list` every 5 s and on CLI calls (new Conductor workspaces appear
  automatically).
- **Budgets:** `checkEdit` p95 < 40 ms inside the daemon (hook process startup takes the rest of the 100 ms).
- **Robustness:** every handler wrapped; errors → log + "no opinion"; memory cap check; crash → next call restarts.
- **Logs:** `<git-common-dir>/lanekeeper/daemon.log` (rotating, 5 MB × 3).

---

## 13. CLI (`@lanekeeper/cli`) — binary `lanekeeper`, alias `lk`

All commands support `--json`; human output uses color only on TTY and respects `NO_COLOR`.

| Command | What it does |
|---|---|
| `lk init` | Detect repo; write `.lanekeeper/config.yml`; install Claude Code hooks (project `.claude/settings.json`, merged non-destructively) **or** suggest the plugin; add MCP config; add `AGENTS.md`/`CLAUDE.md` section; offer `.github/workflows/lanekeeper.yml`. Idempotent. `--yes` for non-interactive. |
| `lk status` | Table of lanes (label, branch, agents, last activity, changed symbols count) + open clashes grouped by severity + active claims. `--watch` live view (TUI-lite, redraw). |
| `lk check [path]` | Run analysis now; exit code 0 = no high clashes, 1 = high clashes, 2 = error. For scripts/pre-commit. |
| `lk claim <symbol\|glob> -m "<intent>" [--exclusive] [--ttl 30m]` | Create claim for current lane. |
| `lk release [claimId\|--all]` | Release claims. |
| `lk clashes [--all]` / `lk ack <id>` / `lk suppress <id>` | Inspect / acknowledge. |
| `lk plan` | Merge plan for local lanes (+ reasons). |
| `lk explain <clashId>` | Full detail of both sides, files, lines, suggestion. |
| `lk doctor` | Check git version, daemon health, hooks installed, MCP configured, permissions, sync. |
| `lk daemon start\|stop\|status\|logs` | Manage daemon. |
| `lk login` / `lk logout` / `lk whoami` | Cloud auth (device flow, §19). |
| `lk sync on\|off\|status` | Enable team sync for this repo. |
| `lk policy test [file]` | Evaluate policies against current changes (v2). |
| `lk usage [--by agent\|lane\|day]` | Agent cost report (v2). |
| `lk audit export --format jsonl\|csv` | Export audit events (v2). |
| `lk uninstall` | Remove hooks/config it added (exact inverse of init). |
| `lk telemetry on\|off` | Opt-in anonymous usage stats (default off). |

`.lanekeeper/config.yml` (validated by zod; JSON schema published for editor autocompletion):
```yaml
base: origin/main
mode: warn            # warn | block
languages: auto
ignore: ["**/*.generated.ts", "docs/**"]
rules:
  R1: { enabled: true }
  R8: { enabled: true, severity: warn }
claims: { defaultTtl: 30m }
ci:
  testCommand: "pnpm test"
  buildCommand: "pnpm build"
  maxPairs: 6
sync: { enabled: false, hashedSymbols: false }
```

---

## 14. Claude Code integration (`@lanekeeper/hooks` + `plugin/`)

**Verify the current hook contract in the docs before implementing** (input fields, output JSON, exit codes).
As of this plan's writing, hooks receive JSON on stdin with `session_id`, `transcript_path`, `cwd`,
`hook_event_name`, and for tool events `tool_name` + `tool_input`
(`Edit: {file_path, old_string, new_string, replace_all}`, `Write: {file_path, content}`, `MultiEdit: {file_path, edits[]}`).

| Event | Matcher | Lanekeeper behaviour |
|---|---|---|
| `SessionStart` | — | Register session + lane; return `additionalContext`: short brief of other lanes' active work, open clashes involving this lane, active claims, and the 3 rules agents should follow ("check before editing shared APIs; claim before large refactors; run `lk status` if unsure"). ≤ 1,500 chars. |
| `UserPromptSubmit` | — | Store a one-line intent (first 200 chars of prompt, local only; never synced unless user enables "share intents"). If new high clashes appeared since last turn, add them as `additionalContext`. |
| `PreToolUse` | `Edit\|Write\|MultiEdit` | Project the edit; `checkEdit`. `mode: block` + qualifying clash → **deny** with a precise reason & suggestion (Claude adapts). Otherwise produce **no decision** (never return "allow": that would skip the user's permission prompt). |
| `PostToolUse` | `Edit\|Write\|MultiEdit` | `recordEdit`; if the edit introduced new clashes (warn mode), feed them back to Claude via the documented post-tool feedback mechanism (`additionalContext` / reason) so the agent can self-correct immediately. |
| `Stop` / `SessionEnd` | — | Mark session idle; auto-release soft claims older than TTL; parse transcript usage for cost (§25). |

Hook process design:
- Hooks run the compiled `lanekeeper` binary (`lanekeeper hook <event>`), which reads stdin, calls the daemon over
  IPC with a **hard 250 ms timeout**, writes the JSON response, exits 0. Any error/timeout → exit 0 with no output
  (fail open).
- Message style for agents: first line = the problem, then lane label, symbol, file:line, then one concrete
  instruction. No emojis, no markdown tables.

**Claude Code plugin** (`plugin/`): `.claude-plugin/plugin.json`, `hooks/hooks.json` (the table above),
`.mcp.json` (Lanekeeper MCP server), and a skill `skills/lanekeeper/SKILL.md` that teaches Claude when to claim,
how to read clash messages, and how to use `lk plan`. Add `.claude-plugin/marketplace.json` at repo root so users
can install with `/plugin marketplace add <org>/lanekeeper` → `/plugin install lanekeeper@lanekeeper`.
Verify the plugin manifest format against current docs.

---

## 15. MCP server & other agents (`@lanekeeper/mcp`)

Stdio server (`lanekeeper mcp`). Tools (zod-validated input, concise text + structured output):

| Tool | Input | Output |
|---|---|---|
| `lanekeeper_status` | — | lanes, agents, open clashes for current lane, claims |
| `lanekeeper_check_change` | `file`, optional `symbol`, optional `newContent` | decision + clashes |
| `lanekeeper_claim` | `target` (symbol or glob), `intent`, `exclusive?`, `ttlMinutes?` | claim |
| `lanekeeper_release` | `claimId?` | ok |
| `lanekeeper_clashes` | `severity?` | clashes with suggestions |
| `lanekeeper_merge_plan` | — | merge plan |

Resources: `lanekeeper://status` (same as status tool) for clients that read resources.

**Instruction files** written by `lk init` (only sections between markers
`<!-- lanekeeper:start -->` … `<!-- lanekeeper:end -->`, so re-runs are idempotent):
- `AGENTS.md` (Codex, many agents), `CLAUDE.md` (if no plugin), `.cursor/rules/lanekeeper.mdc` (Cursor),
  `.github/copilot-instructions.md` (Copilot). Content: call `lanekeeper_check_change` before editing exported
  APIs; claim before refactors; respect clash messages.
- If Cursor/Codex expose edit hooks in their current versions, add adapters (`lanekeeper hook --agent cursor …`);
  research during M7 and record an ADR. If not available, MCP + instructions is the supported path.

---

## 16. GitHub Action (`@lanekeeper/action`)

`uses: UpwanSingh/lanekeeper-action@v1` (ADR 0022: only namespaces the owner controls) — runs in the customer's CI; code never leaves it.

**Inputs:** `token` (default `${{ github.token }}`), `mode` (`comment` | `check` | `both`, default both),
`test-command`, `build-command`, `max-pairs` (default 6), `fail-on` (`high` | `warn` | `never`, default `high`),
`cloud-token` (optional, team mode: post metadata to dashboard), `config` path.

**Triggers (documented workflow):** `pull_request` (opened, synchronize, reopened, ready_for_review) and
`push` to base branch (re-evaluate open PRs, comment only when the status changes). Concurrency group per PR.

**Algorithm:**
1. List open PRs targeting the same base (GitHub API, paginate, skip drafts unless configured, cap 50 most recent).
2. `git fetch` their heads (`refs/pull/N/head`) shallowly enough for merge-base (`--depth` auto-deepen).
3. Compute `LaneChangeSet` for this PR and each other PR (cache by head SHA in `actions/cache`).
4. Run rules pairwise (this PR × others). Also run `mergeTree(this, other)` for pairs with file overlap.
5. **Risky pairs** = any high clash or file/symbol overlap, sorted by severity; take top `max-pairs`.
   For each: create combined tree (`merge-tree` result → temp worktree via `git worktree add --detach` on a
   commit made with `commit-tree`), run `build-command` + `test-command` with timeout; if combined fails, run the
   same on this PR alone (cached if available) → R10 only if it fails *only* in combination.
6. Merge plan over all open PRs involved.
7. **Report:**
   - Check run "Lanekeeper" with annotations at clash lines (Checks API; fall back to job summary if permissions missing).
   - One sticky PR comment (find by hidden marker `<!-- lanekeeper:report -->`, edit in place): verdict line
     (✅ safe to merge / ⚠️ coordinate / ❌ breaks with #N), table of clashes, merge order, how to fix.
   - Job summary (`$GITHUB_STEP_SUMMARY`).
8. Exit code by `fail-on`.

Permissions documented: `contents: read`, `pull-requests: write`, `checks: write`.
E2E test: a fixture GitHub-like flow using a local bare repo + `act`-free harness that calls the action's main
with mocked GitHub API (msw/nock). Plus one real dogfood workflow on the Lanekeeper repo itself.

---

## 17. Sync protocol (`@lanekeeper/protocol/sync`)

Team mode only. WebSocket from daemon → cloud `wss://api.<domain>/v1/repos/:repoId/room` with API token.

**Client → server messages**
- `hello { protocolVersion, machineId, clientVersion, lanes: LaneSummary[] }`
- `lane_update { lane: LaneSummary, changeSet: SyncedChangeSet }` (debounced ≤ 1/s per lane)
- `claim_create`, `claim_release`, `claim_renew`
- `clash_ack { clashId }`
- `session_event { laneId, sessionId, kind, type: "start"|"end"|"active", intent? }`
- `usage_report { sessionId, model, tokens…, costUsd }` (v2)
- `audit_batch { events[] }` (v2)
- `ping`

**Server → client**
- `welcome { roomVersion, serverTime, policies }`
- `room_state { lanes, claims, clashes }` (on connect) then `delta {…}` (incremental)
- `claim_result { ok, claim?, conflict? }` (exclusive claims are arbitrated by the room — single writer)
- `policy_update`, `error { code, message }`, `pong`

**SyncedChangeSet** = `LaneChangeSet` minus code: paths, symbolIds, kinds, change types, hashes, reference
target symbolIds + file + line. **No** source text, no signature text, no hunks' content.
`hashedSymbols: true` → symbolIds and paths are HMAC-SHA256 with an org secret held only by clients
(dashboard shows hashes unless the viewer's browser has the org key — enterprise feature).

Versioning: `protocolVersion` integer; server supports N and N-1. Offline: outbox in SQLite, replay on reconnect,
idempotent by message id.

---

## 18. Cloud (`apps/cloud`, Cloudflare)

**Workers (Hono)** routes under `https://api.<domain>/v1`:
```
GET  /health
POST /auth/device/start            POST /auth/device/poll           GET /auth/github/callback
GET  /me                           POST /tokens  DELETE /tokens/:id
GET  /orgs  POST /orgs             GET /orgs/:org  PATCH /orgs/:org
GET  /orgs/:org/members            POST /orgs/:org/invites          DELETE /orgs/:org/members/:id
GET  /orgs/:org/repos              POST /orgs/:org/repos (link)     GET /repos/:repoId
GET  /repos/:repoId/room  (WebSocket upgrade → RepoRoom DO)
GET  /repos/:repoId/clashes?state=&since=      GET /repos/:repoId/history
POST /repos/:repoId/ci-report      (from Action, cloud-token)
GET/PUT /orgs/:org/policies        GET /orgs/:org/audit?cursor=     GET /orgs/:org/audit/export
GET  /orgs/:org/usage?groupBy=     POST /orgs/:org/slack/install    GET /slack/oauth/callback
POST /webhooks/github  POST /webhooks/paddle  POST /webhooks/workos
GET  /orgs/:org/billing            POST /orgs/:org/billing/portal
```
All inputs zod-validated; consistent error shape `{ error: { code, message } }`; rate limiting per token
(Workers rate limiting binding or DO-based counter).

**RepoRoom Durable Object** (one per repoId; host for `@lanekeeper/room`):
- WebSocket Hibernation API (accept, tag sockets by machine/user), SQLite-backed storage for lanes, claims,
  clashes, recent events.
- On `lane_update`: store, run `@lanekeeper/rules` across all lanes in the room (cross-machine), diff clashes,
  broadcast `delta`, enqueue notifications (Slack) for new high clashes.
- Claims arbitration: exclusive claims are granted first-come; conflicts returned to requester.
- Leases: `storage.setAlarm` to expire claims and mark lanes stale (no update in 15 min → idle, 24 h → stale).
- Persist summaries to D1 (history, usage, audit) in batches.

**D1 schema** (Drizzle; migrations via `wrangler d1 migrations`):
```
users(id, github_id UNIQUE, login, name, email, avatar_url, created_at)
orgs(id, slug UNIQUE, name, plan, paddle_customer_id, created_at, hashed_mode BOOL, org_key_fingerprint)
memberships(org_id, user_id, role: owner|admin|member, created_at)
invites(id, org_id, email|github_login, role, token_hash, expires_at)
repos(id, org_id, repo_id_hash UNIQUE, display_name, github_repo_full_name, created_at)
api_tokens(id, user_id, org_id NULL, name, token_hash, scopes, last_used_at, created_at, revoked_at)
device_codes(device_code_hash, user_code, user_id NULL, status, expires_at)
sessions(id, user_id, created_at, expires_at)                       -- web sessions
clash_history(id, repo_id, rule, severity, lanes_json, symbols_json, opened_at, resolved_at, state)
ci_reports(id, repo_id, pr_number, head_sha, verdict, json, created_at)
active_devs(org_id, month, user_id, PRIMARY KEY(org_id, month, user_id))   -- billing seats
subscriptions(org_id, provider, provider_sub_id, status, plan, seats, current_period_end)
slack_installs(org_id, team_id, channel_id, bot_token_enc, settings_json)
policies(org_id, version, yaml, updated_by, updated_at)
usage_daily(org_id, repo_id, day, agent_kind, model, input_tokens, output_tokens, cost_usd)
audit_index(org_id, seq, at, type, actor, r2_object_key)            -- full events in R2 (JSONL, daily)
sso_connections(org_id, workos_org_id, domain, enforced BOOL)
```
Secrets encrypted at rest with a Worker secret (AES-GCM via WebCrypto).

**Queues:** `github-events`, `notifications` (Slack), `billing-events`, `audit-archive`. Consumers are idempotent
(dedupe by delivery id).

**Environments:** `dev` (wrangler dev / Miniflare, local D1), `staging`, `production` — separate wrangler envs,
separate D1 DBs and secrets. Cloudflare plan: Free for development; **Workers Paid** for production
(verify current limits for DOs, D1, Queues at setup time).

---

## 19. Auth

- **Web:** GitHub OAuth (arctic). Session cookie: `__Host-lk_session`, HttpOnly, Secure, SameSite=Lax, 30-day
  rolling. CSRF: double-submit token for mutating requests from the dashboard.
- **CLI:** device flow modeled on RFC 8628: `POST /auth/device/start` → `{device_code, user_code, verification_uri}`;
  user opens `https://app.<domain>/device`, signs in, confirms code; CLI polls `/auth/device/poll` (interval 5 s,
  expiry 10 min) → receives API token. Token stored in OS keychain (fallback 0600 file).
- **API tokens:** `lk_live_<32 bytes base62>`; store SHA-256 only; scopes: `sync`, `ci`, `read`, `admin`.
  Action uses an org-scoped `ci` token stored as a repo secret.
- **Authorization:** role checks per route (owner/admin/member); repo access derived from org membership.
- **SSO (v2):** WorkOS; when enforced for an org, GitHub login alone is insufficient for that org's resources.

---

## 20. Dashboard (`apps/dashboard`, `app.<domain>`)

Must follow `DESIGN.md`. Real-time via the RepoRoom WebSocket (read-only role) + REST for history.

Pages:
1. **Sign in** (GitHub) · **Device confirm** (`/device`).
2. **Org overview:** repos with live counts (active lanes, agents, open high clashes), trend sparkline (7 days).
3. **Repo live view** (the hero screen): lanes drawn as horizontal tracks (one per lane) with agent badges;
   claims shown as reserved segments; clashes as connectors between tracks (color by severity). Side panel:
   clash detail with both sides, files/lines, suggestion, ack. Updates live.
4. **Merge plan:** ordered list + dependency graph (simple DAG layout, no heavy graph lib unless needed).
5. **PR checks:** CI reports per PR, verdicts, combined-test results.
6. **History:** clashes over time, mean time to resolve, top clashing areas (files/symbols).
7. **Policies (v2):** YAML editor with validation + "test against current state" + version history.
8. **Audit log (v2):** filterable table, export, chain-verification badge.
9. **Usage & cost (v2):** by agent kind, model, repo, developer, day; budget alerts.
10. **Settings:** members & invites, API tokens, Slack, billing (Paddle portal), SSO (v2), hashed mode key setup.

States for every view: loading (skeletons that match layout), empty (explain + the exact command to run),
error (what failed + retry), offline/reconnecting banner. Keyboard: `g o` overview, `g r` repos, `/` search,
`?` shortcuts. Accessibility: WCAG 2.2 AA (axe in CI).

---

## 21. Slack integration

Slack app (OAuth v2, scopes: `chat:write`, `channels:read`). Per org: channel + notification settings.
Notifications (via `notifications` queue, rate-limited, grouped):
- New **high** clash (lanes, symbol, suggestion, link to dashboard).
- CI verdict changed to ❌ on a PR.
- Daily digest (optional): lanes, clashes opened/resolved, top areas, cost (v2).
Block Kit messages; no code content; links only.

---

## 22. Billing

`BillingProvider` interface: `createCheckout(org, plan)`, `portalUrl(org)`, `handleWebhook(req)`,
`reportSeats(org, count)`. Default implementation: **Paddle** (merchant of record handles global tax);
optional Stripe adapter behind the same interface.
- Seat counting: `active_devs` per month; report at period end (or use quantity updates).
- Plan gating middleware: team features (sync, dashboard history > 7 days, private-repo CI reporting, Slack)
  require `team`; enterprise features require `enterprise`. Free trial: 14 days of Team on org creation.
- Webhooks verified by signature; idempotent; subscription state machine (trialing → active → past_due → canceled).
- Grace: if payment fails, keep working 7 days, then degrade to Free (never break local tooling).

---

## 23. Policies (v2) — `@lanekeeper/rules/policy`

`.lanekeeper/policy.yml` in repo (+ org-level policies from cloud that take precedence):
```yaml
version: 1
rules:
  - id: protect-migrations
    match: { paths: ["db/migrations/**"] }
    agents: { kinds: ["*"] }
    require: { claim: exclusive }          # must hold an exclusive claim to edit
  - id: no-agent-secrets
    match: { paths: ["**/.env*", "infra/secrets/**"] }
    agents: { kinds: ["claude-code", "cursor", "codex", "other"] }
    effect: deny
    message: "Agents may not edit secrets. Ask a human."
  - id: one-agent-on-auth
    match: { paths: ["src/auth/**"] }
    limit: { concurrentLanes: 1 }
  - id: combined-tests-before-merge
    ci: { requireCombinedCheck: true }
owners: { from: CODEOWNERS }               # clash suggestions mention owners
```
Evaluated in: hooks (deny/warn), MCP check, CI (fail check), cloud (org policies pushed to clients via
`policy_update`). `lk policy test` + dashboard "test" use the same evaluator. Policy decisions are audited.

---

## 24. Audit log (v2)

Events: session start/end, edit checked (decision + clashes, no content), claim create/release/conflict,
clash open/ack/resolve, policy decision, CI verdict, settings changes, member changes, token create/revoke.
- **Tamper evidence:** each event `hash = sha256(prev_hash + canonical_json(event))`; local chain per repo,
  cloud chain per org; `lk audit verify` and dashboard badge verify chains.
- Storage: local SQLite; cloud: D1 index + R2 JSONL daily objects; retention configurable (default 1 year
  enterprise, 90 days team).
- Export: JSONL/CSV; SIEM-friendly field names.

---

## 25. Agent cost tracking (v2)

- **Claude Code:** on `Stop`/`SessionEnd`, read the session transcript (`transcript_path` JSONL) incrementally
  (remember byte offset), sum `usage` fields per model (input, output, cache read, cache creation).
  Verify the transcript format at build time; treat it as unstable → defensive parsing, never crash.
- **Optional:** local OTLP/HTTP receiver in the daemon for agents that export OpenTelemetry metrics
  (e.g. Claude Code telemetry). Document setup env vars after verifying them.
- **Others:** MCP `lanekeeper_report_usage` tool (opt-in) and manual import.
- **Pricing table:** `packages/rules/pricing.json` (model → $/MTok for input/output/cache), versioned,
  user-overridable in config. Show "estimated" everywhere.
- Rollups: per session → lane → developer → repo → org; budgets + alerts (Slack) per org/repo/month.

---

## 26. SSO (v2)

WorkOS AuthKit/SSO: SAML + OIDC, domain verification, enforced SSO per org, SCIM directory sync for
members/roles (optional). Admin settings page to connect. Tests with WorkOS test mode + mocks.

---

## 27. Self-hosted server (v2) — `apps/server`

Same API routes and room logic, Node host:
- Hono on Node (`@hono/node-server`), `ws` for WebSockets, `@lanekeeper/room` in-process (one room object per
  repo, single node), SQLite (better-sqlite3) for D1-equivalent tables (shared Drizzle schema with a SQLite
  driver), local filesystem instead of R2, in-process queue instead of Queues.
- `docker run -p 8080:8080 -v lanekeeper:/data ghcr.io/<org>/lanekeeper-server` + `docker-compose.yml`.
- Auth: GitHub (incl. GitHub Enterprise Server base URL), OIDC; license key check (offline-verifiable signed
  license, Ed25519).
- Clients point to it with `lk login --server https://lanekeeper.internal`.
- Storage adapters behind interfaces so the Cloudflare and Node hosts share all business logic.

---

## 28. Website & docs (`apps/web`)

Must follow `DESIGN.md` and use the **frontend-design** skill. Astro, static, deployed to Cloudflare Pages.

Pages:
1. **Home** — hero with the live "lanes" animation (see DESIGN.md), one-line value prop, install command with
   copy button, 30-second demo video slot, the problem explained with the `login()` example, how it works
   (4 steps), what it catches (rules as plain language), privacy statement ("your code never leaves your
   machine"), works with (Claude Code, Cursor, Codex, GitHub), pricing teaser, FAQ, footer.
2. **Pricing** — three plans from config, FAQ on seats/active developers.
3. **Docs** — Quick start (2 minutes), Concepts (lanes, clashes, claims, merge plan), Rules reference (R1–R10 with
   examples), CLI reference (generated from the CLI's command definitions), Config reference (generated from the zod
   schema → JSON schema), Claude Code plugin, MCP, GitHub Action, Team sync, Policies, Audit, Cost, SSO, Self-host,
   Privacy & data, Troubleshooting (`lk doctor` outputs), Changelog (from changesets).
4. **Changelog**, **Privacy policy**, **Terms**, **Security** (disclosure email), **Blog** (index + first post:
   "Your agents are breaking each other's code").
SEO: titles/descriptions, OG images generated at build (satori), sitemap, robots, canonical URLs.
Performance: Lighthouse ≥ 95 all categories; no client JS except the hero animation island, copy buttons,
theme toggle.

---

## 29. Quality: testing, bench suite, performance budgets

**Unit tests** — every package; rules at 100% branch coverage; parsers per language with fixtures.

**Bench suite (`bench/`)** — the accuracy contract.
- Scenario format: `bench/scenarios/<id>/scenario.yml`:
  ```yaml
  id: ts-signature-break-001
  lang: ts
  base: { files: { "src/auth.ts": "...", "src/app.ts": "..." } }
  lanes:
    a: { edits: [ { file: src/auth.ts, replace: { from: "...", to: "..." } } ] }
    b: { edits: [ { file: src/app.ts, append: "..." } ] }
  expect:
    clashes: [ { rule: R2, severity: high, symbols: ["ts:src/auth.ts#login"] } ]
    noOtherHigh: true
  ```
- Runner materializes a git repo with worktrees per lane, runs the real daemon pipeline, compares.
- Corpus at launch: **≥ 150 scenarios**: each rule × positive/negative/edge, per Tier-1 language; plus
  **≥ 30 "realistic" scenarios** derived from real open-source repos (small upstream snapshots, MIT/Apache only,
  attribution in `bench/NOTICE`) — refactors, renames, migrations, monorepo packages.
- Metrics per rule & severity: precision, recall. **Gates:** high severity precision ≥ 0.95 and recall ≥ 0.85;
  warn precision ≥ 0.85. CI fails if a gate regresses. Report published to `bench/REPORT.md`.

**E2E**
- Multi-worktree session simulation: replay recorded Claude Code hook payloads (fixtures) against the real binary;
  assert decisions, timing, fail-open on daemon kill.
- MCP: spawn server, call tools via SDK client.
- Action: run against fixture repos with mocked GitHub API; snapshot the PR comment markdown.
- Cloud: `vitest-pool-workers` for routes + RepoRoom (two simulated machines see each other's clashes; claim
  arbitration; lease expiry with alarms); webhook signature verification tests.
- Dashboard & website: Playwright (Chromium + WebKit), axe accessibility, visual snapshots of key screens.

**Performance budgets (CI-enforced with a synthetic 10k-file repo fixture)**
| Metric | Budget |
|---|---|
| Hook end-to-end (`lanekeeper hook pre-tool-use`) p95, warm daemon | < 100 ms |
| Daemon `checkEdit` p95 | < 40 ms |
| Initial index, 10k files (Tier 1) | < 15 s, then incremental |
| Lane recompute after single-file change | < 300 ms |
| Daemon RSS steady state | < 250 MB |
| Website JS shipped (home) | < 60 KB gz |

**Cross-platform CI matrix:** macOS (arm64), Ubuntu (x64), Windows (x64) for CLI/daemon/hooks.

---

## 30. Security & privacy

- **Data boundary:** the sync schema (`SyncedChangeSet`) has no fields that can carry code. A test asserts that
  serializing a change set from a fixture with secret-looking strings never contains those strings. The cloud
  rejects unknown fields (zod `.strict()`).
- Hashed mode (enterprise): symbol names/paths HMAC'd client-side.
- Tokens hashed; secrets encrypted at rest; webhook signatures verified (GitHub `X-Hub-Signature-256`, Paddle,
  WorkOS, Slack signing secret); timing-safe comparisons.
- Headers: CSP (no inline scripts except hashed), HSTS, X-Content-Type-Options, frame-ancestors none.
- Least-privilege GitHub permissions; Action never needs write to contents.
- Local: socket/pipe permissions user-only; state dir 0700; no network calls unless sync/telemetry enabled.
- Supply chain: lockfile, `pnpm audit` in CI, npm provenance, signed release binaries (sigstore/cosign),
  SBOM (CycloneDX) per release, Dependabot/Renovate.
- Threat model document `docs/security/threat-model.md` (STRIDE over: local daemon IPC, hooks, sync, cloud API,
  Action, dashboard). Run the `security-review` skill before M10 and M13 complete.
- `SECURITY.md` with disclosure process.

---

## 31. Observability & telemetry

- Cloud: structured JSON logs (request id, org, route, latency), Workers analytics, Sentry for exceptions,
  health endpoint, uptime check.
- Dashboard: Sentry + PostHog (respect DNT; cookie banner only if required by chosen config).
- CLI telemetry: **off by default**, `lk telemetry on` → anonymous events (command name, duration, version, OS,
  rule counts — never paths/symbols/code). Documented exactly in docs/privacy.

---

## 32. Release & distribution

- Changesets for versioning + changelog; semver; all `@lanekeeper/*` packages versioned together.
- npm: `lanekeeper` (CLI, depends on optional platform binaries packages `@lanekeeper/cli-darwin-arm64`, …
  pattern like esbuild) with provenance.
- Binaries: `bun build --compile` for darwin-arm64, darwin-x64, linux-x64, linux-arm64, windows-x64; attached to
  GitHub Releases with checksums + cosign signatures.
- Homebrew tap `upwansingh/tap` (repository `UpwanSingh/homebrew-tap`); install script `curl -fsSL https://<domain>/install | sh` (verifies checksum).
- GitHub Action: `UpwanSingh/lanekeeper-action` repo (or subdir published via release workflow) with `v1` moving tag;
  list on GitHub Marketplace.
- Claude Code plugin marketplace in the main repo.
- Cloud deploy: GitHub Actions → `wrangler deploy --env staging` on main, manual promote to production;
  D1 migrations run before deploy; rollback = previous Worker version.
- Docker image for self-host on GHCR, multi-arch.

---

## 33. Milestones (build order with acceptance gates)

Work strictly in order. After each milestone: all tests green, bench gates green (from M5 on), update
`PROGRESS.md`, run `/code-review` (or `ce-code-review`) on the milestone diff, fix findings, commit with a
clear message. Do not start the next milestone with a red build.

| # | Milestone | Deliverables | Acceptance gate |
|---|---|---|---|
| **M0** | Foundation | Monorepo, TS strict, Biome, Vitest, Turbo, CI (lint/test/typecheck on 3 OSes), CLAUDE.md, PROGRESS.md, ADR template, `protocol` package skeleton | `pnpm i && pnpm check` passes on CI matrix |
| **M1** | Git layer | §7 complete with fixture repo builder | Tests cover worktrees, uncommitted/untracked, renames, merge-tree clean/conflict, temp-index snapshot leaves user state untouched (asserted) |
| **M2** | Parsing | §8 Tier 1 + special extractors + Tier 2 tags-based | Per-language fixture tests; parse 10k-file synthetic repo within budget |
| **M3** | Change model + rules | §9, §10 incl. merge planner | 100% branch coverage on rules; golden tests for each rule |
| **M4** | Store + daemon + CLI (**v0.1**) | §11–13 (minus cloud/v2 commands, stubbed with clear "coming in team plan" messages) | `lk status` on a 3-worktree fixture shows correct clashes; daemon auto-start/stop; fail-open verified by killing daemon |
| **M5** | Bench suite | §29 bench runner + ≥ 150 scenarios + ≥ 30 realistic | Gates met; `bench/REPORT.md` generated in CI |
| **M6** | Claude Code hooks + plugin | §14 | Hook replay E2E green; p95 < 100 ms; plugin installs from local marketplace in a real Claude Code session (manual check documented in PROGRESS.md) |
| **M7** | MCP + other agents (**v0.2**) | §15, `lk init`/`lk uninstall` idempotent, instruction files | MCP SDK client E2E; init→uninstall leaves repo byte-identical |
| **M8** | GitHub Action (**v0.3**) | §16 | Fixture E2E incl. combined-failure detection (R10) and sticky comment snapshot; dogfood workflow on this repo |
| **M9** | Website + docs | §28 + DESIGN.md | Lighthouse ≥ 95; axe clean; docs generated from CLI/config schemas; design review checklist in DESIGN.md passed |
| **M10** | Cloud core (**v1** part 1) | §17–19: protocol, room, Worker API, D1, device flow, tokens, sync client in daemon | Two simulated machines see each other's lanes/clashes in < 2 s; claim arbitration; offline outbox replay; security-review run |
| **M11** | Dashboard, Slack, billing (**v1**) | §20–22 | Playwright flows: sign in → create org → link repo → live view updates from simulated daemon; Slack message rendered (mock); Paddle webhook state machine tests |
| **M12** | Policies, audit, cost (**v2** part 1) | §23–25 | Policy evaluator tests incl. deny in hook; audit chain verify; usage parsed from transcript fixtures |
| **M13** | SSO, self-host, hardening (**v2**) | §26–27, §30 checklist, threat model | Self-host docker-compose E2E (daemon syncs to it); SSO flow with mocks; security-review run and findings fixed |
| **M14** | Release & launch readiness | §31–32, SETUP.md complete, launch checklist | Dry-run release produces signed binaries, npm packages (dry-run), Action bundle, Docker image; `SETUP.md` lists every human step |
| **M15** | Blast radius & PR triage (**v3**) | PLAN-V3.md F1, ADR 0031 | Triage tiers on golden + bench scenarios; "contained" precision ≥ 99%; Action comment + dashboard render; p95 < 50 ms |
| **M16** | Clash-aware landing queue (**v3**) | PLAN-V3.md F2 | Fixture E2E: 6 PRs land in planner order with main green after each; culprit-only removal; policy wait; restart-safe |
| **M17** | Repair loop (**v3**) | PLAN-V3.md F3 | R2/R3/R6 golden scenarios repaired via a scripted fake agent; wrong fix rejected; timeout fails open |
| **M18** | Lane planner (**v3**) | PLAN-V3.md F4 | Predicted overlaps ≥ 80% precision on recorded task lists; claims written; no model call without the flag |
| **M19** | Paid polish (**v3**) | PLAN-V3.md F5 | Landing view, actionable Slack, weekly report, cost budgets that act; driven by trial feedback |

---

## 34. Human-required setup (the agent must not block on these)

Build everything with environment variables, local emulators (wrangler dev/Miniflare, local D1), and mocks.
Record each item in `SETUP.md` with exact steps; the human completes them before production deploy:

1. Domain (e.g. `lanekeeper.dev`) → Cloudflare DNS.
2. Cloudflare account, Workers Paid plan, API token; create D1 DBs, R2 bucket, Queues, KV namespaces per env.
3. GitHub org `lanekeeper` (or chosen); OAuth App (web login); GitHub App (optional checks identity); repo secrets.
4. npm org `@lanekeeper` + automation token; GHCR access.
5. Paddle account (verify seller eligibility), products/prices for Team; webhook secret.
6. WorkOS account (v2), Slack app (client id/secret, signing secret).
7. Sentry + PostHog projects.
8. Apple/Windows code-signing certificates (optional; cosign signatures are the baseline).

---

## 35. Definition of done (whole product)

- A new user runs `npx lanekeeper init` in a repo with 3 worktrees and 2 Claude Code sessions, makes the
  `login()` signature-break scenario happen, and Claude is warned **before** the broken call is written.
- The GitHub Action on two conflicting PRs posts ❌ with the right merge order, and ✅ after one is rebased.
- Two machines in team mode see each other's lanes and clashes live in the dashboard.
- Policies deny agent edits to protected paths; the audit log verifies; cost report shows per-agent spend.
- Self-hosted server works with docker-compose.
- Bench gates green; performance budgets green; Lighthouse ≥ 95; axe clean; security review findings resolved.
- Docs cover every command, config key, rule, and integration. `SETUP.md` is complete.
