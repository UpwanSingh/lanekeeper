---
"lanekeeper": minor
---

`lk plan tasks.md` plans a list of tasks before agents start: what each task will change (from the functions, files, routes, environment variables and dependencies it names), which tasks can run in parallel and which must wait, and what each lane should claim. `lk plan tasks.md --claim <taskId>`, run in a task's worktree, writes that task's claims for the lane. Without a file, `lk plan` still shows the merge order of the current lanes. An orchestrating agent gets the same plan from the MCP tool `lanekeeper_plan`, which takes the task list as markdown.
