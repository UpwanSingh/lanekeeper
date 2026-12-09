---
"lanekeeper": minor
---

`lk init --ci` in a repository linked to a team writes a workflow that signs in to it with GitHub's own token (`id-token: write`, `cloud-api-url`, `cloud-org`), so pull-request checks reach the dashboard with no secret to paste. `lk init --team` upgrades the workflow init just wrote; one you've changed is left alone, and it prints the three lines to add.
