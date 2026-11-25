# Lanekeeper — rules for coding agents working in this repo

Lanekeeper keeps every AI coding agent in its lane: it detects when parallel agents' changes collide, warns
them before they write breaking code, checks their work together in CI, and syncs lanes across a team.

- Full plan: `docs/plan/PLAN.md` (source of truth). UI rules: `docs/plan/DESIGN.md` (mandatory for UI work).
- Build log: `PROGRESS.md` — read it first every session; update it at the end of every milestone.

## Commands
- Install: `pnpm i` · All checks: `pnpm check` (biome + typecheck + tests) · Tests: `pnpm test`
- Bench: `pnpm bench` (accuracy gates) · Perf: `pnpm perf`
- Cloud local: `pnpm --filter @lanekeeper/cloud dev` (wrangler dev)
- Web: `pnpm --filter web dev` · Dashboard: `pnpm --filter dashboard dev`

## Working rules
1. Follow the milestone order in PLAN.md §33. Never start a milestone with a red build.
2. Read current official docs before touching any external API (Claude Code hooks/plugins, MCP, Cloudflare,
   GitHub, Paddle, WorkOS, Slack). Record the contract in `docs/decisions/NNNN-<topic>.md`.
3. Tests first for `rules`, `analysis`, `protocol`, `room`. Never weaken, skip, or delete a test to make it pass.
   Never fake results. If something cannot be verified, say so in PROGRESS.md.
4. Principles from PLAN.md §2 are non-negotiable: fail open, precision over recall, < 100 ms hooks,
   code never leaves the machine, deterministic core, offline-first, agent-neutral, one engine everywhere.
5. `rules`, `protocol`, `room` must stay pure TypeScript (no Node/Bun/Workers APIs).
6. Validate every external input with zod. No `any`. No silent catches — log and fail open.
7. Never modify the user's git index, stash, refs, or config. Use temp index files and dangling commits.
8. UI work: use the frontend-design skill + DESIGN.md. No purple, neon, gradients, glassmorphism,
   generic card grids, or default fonts. Run the DESIGN.md §11 checklist.
9. Don't block on human-only setup (accounts, domains, secrets). Use env vars, emulators, and mocks;
   document the step in `SETUP.md`.
10. Keep code consistent with what's around it: naming, comment density, file structure.

## Git
- Small, focused commits with clear messages; one milestone may contain several commits.
- Commit author is the repo owner only. **Never add `Co-Authored-By: Claude`, "Generated with Claude Code",
  or any AI attribution** to commits, PRs, or code comments.
- Don't push or open PRs unless asked.
- Any branch you create uses the `UpwanSingh/` prefix (e.g. `UpwanSingh/m4-daemon`). Never use
  `upwan-tectonic/` — that is a different GitHub account. Commit and push as GitHub user `UpwanSingh` only.
