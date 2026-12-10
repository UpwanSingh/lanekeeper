---
"lanekeeper": minor
---

Clashes across repositories (R11, Team): with team sync, Lanekeeper warns when a change to a package your repository builds would break code in another repository of your organization that imports it, before the edit is written, in the room and dashboard, and on the pull request (with `cloud-token`, or GitHub's own sign-in through `cloud-org`). Repositories share only the names of the packages they build and import, use counts and up to three example paths (hashed in hashed mode).
