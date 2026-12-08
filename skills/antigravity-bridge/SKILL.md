---
name: antigravity-bridge
description: Collaborate bidirectionally with Antigravity via the local/HTTP MCP bridge. Use when delegating implementation or verification tasks to Antigravity, sharing architectural context/specs between Claude and Antigravity, checking pending cross-agent tasks, or reading Antigravity's generated artifacts (plans, walkthroughs, reports).
---

# Antigravity Bridge Skill

Use this skill whenever the user wants Claude and Antigravity to work together on the same codebase, share decisions, or hand off tasks without manual copy-pasting.

## Available MCP Tools

1. `antigravity_status` — Verify bridge health, pending queue counts, and Antigravity brain directory availability.
2. `antigravity_send_task` — Dispatch a concrete task from `claude` to `antigravity` (include `title`, `prompt`, `workspace`, `files`, and `priority`).
3. `antigravity_list_tasks` — Inspect pending, in-progress, completed, or failed tasks for either agent.
4. `antigravity_complete_task` — Mark a task assigned to `claude` as `in_progress`, `completed`, or `failed` with `summary`, `modified_files`, and `verification`.
5. `antigravity_share_context` — Save an architectural spec, review verdict, or API contract under a stable key (e.g., `arch-decision-01`) so Antigravity can read it directly.
6. `antigravity_read_context` — Read shared context keys published by Antigravity (omit `key` to list all available keys).
7. `antigravity_list_artifacts` — List recent Markdown/JSON/YAML artifacts produced by Antigravity in `~/.gemini/antigravity/brain/`.
8. `antigravity_read_artifact` — Read an Antigravity artifact safely (path-traversal protected, Head & Tail Guard capped).

## Standard Collaboration Workflow

1. **Check State First**: Call `antigravity_status` and `antigravity_list_tasks(status="pending")` before starting a cross-agent handoff.
2. **Pull Context Before Advising**: Use `antigravity_read_context` or `antigravity_list_artifacts` + `antigravity_read_artifact` to inspect Antigravity's latest implementation plans or walkthroughs.
3. **Delegate with Precision**: When calling `antigravity_send_task`, always provide:
   - Exact `workspace` path and target `files`
   - Clear acceptance criteria and verification command(s)
   - `sender: "claude"`, `recipient: "antigravity"`
4. **Close the Loop**: When completing a task sent by Antigravity (`recipient: "claude"`), call `antigravity_complete_task` with `completed_by: "claude"` and concrete evidence.
