---
description: Synchronize shared context and recent Antigravity artifacts into the current Claude session.
argument-hint: [optional context key or conversation_id]
---

Synchronize state from Antigravity:

1. Call `antigravity_read_context` (with `$ARGUMENTS` if a specific key was given, or without arguments to list all keys).
2. Call `antigravity_list_artifacts` (limit 10) to discover the latest Antigravity plans and walkthroughs.
3. Call `antigravity_list_tasks(recipient="claude", status="pending")` to check if Antigravity left any pending tasks for Claude.
4. Present a concise, high-signal summary of pending tasks, shared context keys, and latest artifacts.
