# lanekeeper

## 0.5.0

### Minor Changes

- 1d9a1dc: The GitHub Action can sign in to your team server with the run's GitHub OIDC token instead of a stored `cloud-token`: set `cloud-org` (your organization's short name) next to `cloud-api-url`, give the job `permissions: id-token: write`, and approve the repository once in the dashboard under Settings, GitHub Actions. No secret to create, paste or rotate; `cloud-token` keeps working and wins when both are set.
- 1f0164c: Clashes across repositories (R11, Team): with team sync, Lanekeeper warns when a change to a package your repository builds would break code in another repository of your organization that imports it, before the edit is written, in the room and dashboard, and on the pull request (with `cloud-token`, or GitHub's own sign-in through `cloud-org`). Repositories share only the names of the packages they build and import, use counts and up to three example paths (hashed in hashed mode).
- da8c2b4: `lk init --ci` in a repository linked to a team writes a workflow that signs in to it with GitHub's own token (`id-token: write`, `cloud-api-url`, `cloud-org`), so pull-request checks reach the dashboard with no secret to paste. `lk init --team` upgrades the workflow init just wrote; one you've changed is left alone, and it prints the three lines to add.
- b66cb5f: The Action's `mode: land` runs a clash-aware landing queue: label a pull request `lanekeeper:land` and it lands in the merge planner's order. Before it merges, it is built and tested on the base branch as it is now. If that fails, only that pull request is taken out, with a comment saying why. Pull requests that need a human wait for an approving review from someone with write access. The queue's state lives on your Lanekeeper team server.
- df7dc2d: Policies can require a person: a rule with `ci: { requireApproval: true }` (optionally matched on paths or symbols) marks every pull request it matches as needing a human, in the Action's triage and in the landing queue, which then waits for an approving review. The landing queue also picks up after a cancelled run without losing or double-merging a pull request.
- beb30e5: The Action's `mode: repair` fixes a pull request that uses an API another open pull request breaks. It runs your own agent headless (`repair-command`, with only the variables `repair-env` names) on Lanekeeper's repair brief, in a throwaway clone. It pushes the fix to the pull request's branch only when Lanekeeper confirms it: the clashes no longer break a use, nothing new clashes, and the build and tests pass with the changes it adapts to. A wrong fix, a timeout or an agent error pushes nothing and leaves a comment for a person. Pull requests from forks are never repaired.
- 11ab532: `lk repair` hands the agent of the lane that has to adapt the exact facts of a clash it can fix: the changed function or type, its new signature, and each of its own uses to update. `lk repair <clashId> --check` then confirms the fix: the clash no longer breaks a use and nothing new clashes (add `--build` to run the project's build and tests too). Nothing is called fixed on a guess.
- 4fc4de9: `lk plan tasks.md` plans a list of tasks before agents start: what each task will change (from the functions, files, routes, environment variables and dependencies it names), which tasks can run in parallel and which must wait, and what each lane should claim. `lk plan tasks.md --claim <taskId>`, run in a task's worktree, writes that task's claims for the lane. Without a file, `lk plan` still shows the merge order of the current lanes. An orchestrating agent gets the same plan from the MCP tool `lanekeeper_plan`, which takes the task list as markdown.
- 5f3f3ec: Budgets that act: a policy rule with `budget: { session, laneDay, agentDay }` (USD) warns an agent through its hook once its session, its lane today or its agent kind today has spent more than the cap, or blocks its edits with `effect: deny`. `agents.kinds` scopes a budget to some agents, and organization policies can set budgets for every machine.
- 74b1e40: `lk init --team` joins your team in one step after the local setup: it signs you in if needed, picks your team (or creates one named after the repository's owner, which starts the Team trial), links the repository, and shows the trial and the dashboard link (opened in the browser when run in a terminal). With more than one team, choose with `--org`.
- 09cd31d: Lanes are now also compared with teammates' recently pushed branches: the remote-tracking branches your own `git fetch` already brought in (the 10 most recent from the last 14 days; nothing is fetched or sent). A clash with one names the branch and who pushed it, and `lk status` lists the branches it compared. Turn it off with `pushedBranches: false`.

### Patch Changes

- a237b42: A clash warning is no longer lost when the daemon answers a hook too late: on a slow machine (a first index after a restart, a busy Windows runner) the hook gives up after its deadline and shows the agent nothing, but the daemon used to count the clash as told anyway, so the session never heard about it. Hooks now send their deadline, and a clash counts as told only when the answer comes in time; otherwise the next hook call delivers it.
- 5929a8d: Python calls are checked against which parameters are required, not only how many arguments they pass: a call such as `login("sam", remember=True)` to a `login` that gained a required `code` parameter is now reported as breaking (R2, and R11 across repositories), even though two arguments fit its two-to-three count. Naming the new parameter, or passing it by position, still fits.
- 1c32ef7: When the team server refuses a machine outright (the organization's Team trial has ended, the token was revoked, or the repository isn't linked), `lk status` now says why, for example "Team sync needs the Team plan", and the daemon checks again every 15 minutes instead of twice a minute. The Action's notice for a refused dashboard report also includes the server's reason.
- 9a8549b: The npm package, the GitHub Action bundle and the release's binaries now carry THIRD-PARTY-NOTICES.md: every open-source package they bundle (and the tree-sitter grammars), with its license text.

## 0.4.0

### Minor Changes

- cc7db5e: Blast-radius triage (M15): every lane and pull request gets a tier, contained, coordinated or needs a human, from what it changes that other code can feel: exported APIs with their uses on main and in other lanes, migrations, dependencies and clashes. `lk triage` and the MCP tool `lanekeeper_triage` show it; the GitHub Action adds it to its comment, sends it to the team dashboard, sets the `triage-tier` output and can fail the job with the new `fail-on-triage` input (off by default). R4 no longer reports two lanes that end with the same file, and two commands starting the daemon at once no longer fail on Windows.

## 0.3.0

### Minor Changes

- e8d1946: Codex hooks: `lk init` writes `.codex/hooks.json`, and each `apply_patch` edit is checked before Codex writes it (every file in the patch), with session briefs and post-edit clash reports. R6 no longer warns when a type or class only gains optional members. The self-hosted server verifies an offline Ed25519 license and enforces its seats.

## 0.2.2

### Patch Changes

- fca6b93: The npm package names its MCP Registry entry (`mcpName: io.github.UpwanSingh/lanekeeper`), so `lanekeeper mcp` can be listed in the official MCP Registry, and the Claude Code plugin carries the release's version and an icon.

## 0.2.1

### Patch Changes

- e34eb2a: The npm package now includes the README, the Apache-2.0 LICENSE and the NOTICE (0.2.0 on npm was published without them), and is the first version published by the release workflow with npm provenance.

## 0.2.0

### Minor Changes

- First public release. Versions 0.1.0 to 0.1.9 on npm belonged to an earlier, removed package of the same name, and npm never reuses a version, so Lanekeeper's first release is 0.2.0.
