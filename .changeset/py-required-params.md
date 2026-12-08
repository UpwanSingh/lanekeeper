---
"lanekeeper": patch
---

Python calls are checked against which parameters are required, not only how many arguments they pass: a call such as `login("sam", remember=True)` to a `login` that gained a required `code` parameter is now reported as breaking (R2, and R11 across repositories), even though two arguments fit its two-to-three count. Naming the new parameter, or passing it by position, still fits.
