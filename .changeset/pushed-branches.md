---
"lanekeeper": minor
---

Lanes are now also compared with teammates' recently pushed branches: the remote-tracking branches your own `git fetch` already brought in (the 10 most recent from the last 14 days; nothing is fetched or sent). A clash with one names the branch and who pushed it, and `lk status` lists the branches it compared. Turn it off with `pushedBranches: false`.
