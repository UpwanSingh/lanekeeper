---
"lanekeeper": minor
---

The Action's `mode: land` runs a clash-aware landing queue: label a pull request `lanekeeper:land` and it lands in the merge planner's order. Before it merges, it is built and tested on the base branch as it is now. If that fails, only that pull request is taken out, with a comment saying why. Pull requests that need a human wait for an approving review from someone with write access. The queue's state lives on your Lanekeeper team server.
