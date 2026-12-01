---
"lanekeeper": minor
---

The Action's `mode: repair` fixes a pull request that uses an API another open pull request breaks. It runs your own agent headless (`repair-command`, with only the variables `repair-env` names) on Lanekeeper's repair brief, in a throwaway clone. It pushes the fix to the pull request's branch only when Lanekeeper confirms it: the clashes no longer break a use, nothing new clashes, and the build and tests pass with the changes it adapts to. A wrong fix, a timeout or an agent error pushes nothing and leaves a comment for a person. Pull requests from forks are never repaired.
