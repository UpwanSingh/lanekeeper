# Lanekeeper — build log

Read this first every session. Source of truth: `docs/plan/PLAN.md`. UI rules: `docs/plan/DESIGN.md`.

## Milestones (PLAN.md §33)

| #   | Milestone                         | Status      | Evidence |
| --- | --------------------------------- | ----------- | -------- |
| M0  | Foundation                        | done        | `pnpm check` green locally: Biome clean, tsc clean, 23 protocol tests pass. CI matrix workflow written (3 OSes); macOS/Windows legs unverified until CI runs. |
| M1  | Git layer                         | todo        |          |
| M2  | Parsing                           | todo        |          |
| M3  | Change model + rules              | todo        |          |
| M4  | Store + daemon + CLI (v0.1)       | todo        |          |
| M5  | Bench suite                       | todo        |          |
| M6  | Claude Code hooks + plugin        | todo        |          |
| M7  | MCP + other agents (v0.2)         | todo        |          |
| M8  | GitHub Action (v0.3)              | todo        |          |
| M9  | Website + docs                    | todo        |          |
| M10 | Cloud core (v1 part 1)            | todo        |          |
| M11 | Dashboard, Slack, billing (v1)    | todo        |          |
| M12 | Policies, audit, cost (v2 part 1) | todo        |          |
| M13 | SSO, self-host, hardening (v2)    | todo        |          |
| M14 | Release & launch readiness        | todo        |          |

## Environment notes (this build run)

- Build runs in a Linux cloud container (Node 22, pnpm 10, Bun 1.4, git 2.43, 4 CPUs, 15 GB RAM).
- The `compound-engineering` skills named in KICKOFF_PROMPT.md (`ce-work`, `ce-code-review`, `ce-simplify-code`,
  `ce-debug`, `ce-test-browser`) are not installed in this session. Equivalents used: PLAN.md itself as the work
  plan, `/code-review`, `/simplify`, structured debugging, and Playwright run directly. Recorded here so the
  substitution is explicit.
- The CI matrix (macOS/Windows) cannot be executed from this container; only the Ubuntu leg runs locally.
  Workflow files are written and validated for syntax; cross-OS results are **unverified** until CI runs.

## Open questions

- None blocking. Human-only setup items go to `SETUP.md` as they arise (PLAN.md §34).

## Decisions

- ADRs live in `docs/decisions/NNNN-<topic>.md` (template: `0000-template.md`).
- Zod 4 is used for all schemas (`zod` ≥ 4). Protocol package has zero runtime deps except zod.
- TypeScript pinned to 5.x (`typescript@^5`); the 7.x line (native port) is not adopted for this build.

## Follow-ups

- Config: when a user supplies `rules:` partially, unlisted rules are `undefined` in the parsed object; the rules engine must treat a missing entry as `{ enabled: true }` (do this in M3, with a test).
