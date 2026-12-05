---
name: construkt-orient
description: Use construkt for machine load, available disks and peers, local time, and long-running work.
---

Call `orient` before compute-heavy or time-sensitive work. Choose the sections you need.
Clock each development task (a feature, fix, refactor, investigation or review) from when you
pick it up to when it is finished and verified: `task` with state `start`, then `done`. Name the
task for what is being built or fixed (`"fix history upgrade dropping timings"`), not a command,
and do not clock individual test, build or lint runs unless the user asks. Use `kind: "milestone"`
for such a task; reuse one name with the default `kind: "work"` only for a workflow you really
repeat. Use `walltime` for earlier runs.
