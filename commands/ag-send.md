---
description: Delegate a structured task from Claude to Antigravity via the Antigravity Bridge MCP server.
argument-hint: <task title and instructions>
---

Send a new task to Antigravity using the `antigravity_send_task` MCP tool:

1. Parse the user's request (`$ARGUMENTS`) into a concise `title` and a detailed, actionable `prompt` with explicit acceptance criteria.
2. Set `sender: "claude"` and `recipient: "antigravity"`.
3. Include `workspace` and `files` if known from the current conversation.
4. Call `antigravity_send_task` and return the created `task_id` plus a short command the user (or Antigravity) can run to pick it up (`node scripts/antigravity-cli.mjs inbox`).
