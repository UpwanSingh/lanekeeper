---
"lanekeeper": patch
---

When the team server refuses a machine outright (the organization's Team trial has ended, the token was revoked, or the repository isn't linked), `lk status` now says why, for example "Team sync needs the Team plan", and the daemon checks again every 15 minutes instead of twice a minute. The Action's notice for a refused dashboard report also includes the server's reason.
