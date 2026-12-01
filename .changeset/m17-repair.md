---
"lanekeeper": minor
---

`lk repair` hands the agent of the lane that has to adapt the exact facts of a clash it can fix: the changed function or type, its new signature, and each of its own uses to update. `lk repair <clashId> --check` then confirms the fix: the clash no longer breaks a use and nothing new clashes (add `--build` to run the project's build and tests too). Nothing is called fixed on a guess.
