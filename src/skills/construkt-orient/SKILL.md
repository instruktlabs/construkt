---
name: construkt-orient
description: Use construkt for machine load, available disks and peers, local time, and long-running work.
---

Call `orient` before compute-heavy or time-sensitive work. Choose the sections you need.
Clock repeatable work with the same task name and state `start`, then `done`. Use `kind: "milestone"` for one-off work.
Use `walltime` for earlier runs.
