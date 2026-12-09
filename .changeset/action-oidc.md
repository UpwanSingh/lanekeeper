---
"lanekeeper": minor
---

The GitHub Action can sign in to your team server with the run's GitHub OIDC token instead of a stored `cloud-token`: set `cloud-org` (your organization's short name) next to `cloud-api-url`, give the job `permissions: id-token: write`, and approve the repository once in the dashboard under Settings, GitHub Actions. No secret to create, paste or rotate; `cloud-token` keeps working and wins when both are set.
