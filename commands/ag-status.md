---
description: Check health, queue counts, and connectivity of the Antigravity <-> Claude bridge.
---

Call `antigravity_status` and `antigravity_list_tasks(limit=10)` and report:
- Bridge directory and whether Antigravity's local brain directory was detected
- Task counts (`pending`, `in_progress`, `completed`, `failed`)
- Number of shared context keys and recent artifacts
