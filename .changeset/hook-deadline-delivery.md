---
"lanekeeper": patch
---

A clash warning is no longer lost when the daemon answers a hook too late: on a slow machine (a first index after a restart, a busy Windows runner) the hook gives up after its deadline and shows the agent nothing, but the daemon used to count the clash as told anyway, so the session never heard about it. Hooks now send their deadline, and a clash counts as told only when the answer comes in time; otherwise the next hook call delivers it.
