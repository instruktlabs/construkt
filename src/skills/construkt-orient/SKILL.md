---
name: construkt-orient
description: Use construkt for machine load, available disks and peers, local time, and long-running work.
---

Call `orient` before compute-heavy or time-sensitive work. Choose the sections you need.
Clock each development task (a feature, fix, refactor, investigation or review) from when you
pick it up to when it is finished and verified: `task` with state `start`, then `done`. Name the
task, not a command, and do not clock individual test, build or lint runs unless the user asks.
Reuse a short name for a recurring kind of task (`kind: "work"`, e.g. `"bug fix"`); use
`kind: "milestone"` for a one-off task. Use `walltime` for earlier runs.
