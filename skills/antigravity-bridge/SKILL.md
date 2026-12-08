---
name: antigravity-bridge
description: Operate directly on the user's computer as if running inside Antigravity IDE. Discover Git projects, list directories, search files and code, read/create/surgically edit files, run terminal/git/test commands, read/write Antigravity brain artifacts, and coordinate tasks with Antigravity.
---

# Antigravity Bridge v2.0 — Full IDE & Workspace Runtime Skill

Use these 18 MCP tools to work directly on the user's local projects and files without asking them to copy-paste code.

## Toolset Overview (18 Tools)

### 1. Project & Code Discovery
- `antigravity_list_projects(query?, max_depth?, limit?)` — **Call this FIRST** whenever the user asks what projects they have or names a project (e.g., `"soberano"`).
- `antigravity_list_dir(path?, show_hidden?, limit?)` — Explore directory contents inside `$HOME`.
- `antigravity_find_files(directory?, pattern?, max_depth?, limit?)` — Find files by glob (`*.py`, `*.ts`) or name substring.
- `antigravity_grep_search(query, search_path?, is_regex?, case_insensitive?, file_ext?, limit?)` — Search across codebases and get exact `file:line` matches.

### 2. File Read, Create & Surgical Edit
- `antigravity_read_file(path, start_line?, end_line?, line_numbers?)` — Read files with 1-indexed line numbers and Head & Tail Guard.
- `antigravity_write_file(path, content, overwrite?, append?)` — Atomically create, overwrite, or append files (auto-creates parent dirs).
- `antigravity_edit_file(path, target_content, replacement_content, allow_multiple?)` — Perform exact surgical edits without rewriting whole files.
- `antigravity_mkdir_or_move(action, path, dest_path?)` — Create folders (`mkdir`) or rename/move files (`move`) safely.

### 3. Shell & Verification Execution
- `antigravity_run_command(command, cwd?, timeout_ms?)` — Run `git`, `npm test`, `node`, `python3`, `pytest`, builds, and inspections directly in the project's `cwd`.

### 4. Antigravity Brain & Multi-Agent Bus
- `antigravity_list_artifacts`, `antigravity_read_artifact`, `antigravity_write_artifact` — Read and author plans/reports directly in `~/.gemini/antigravity/brain/`.
- `antigravity_status`, `antigravity_send_task`, `antigravity_list_tasks`, `antigravity_complete_task`, `antigravity_share_context`, `antigravity_read_context` — Coordinate long-running work with Antigravity.

## Golden Rules
1. Always locate the project first via `antigravity_list_projects` or `antigravity_find_files`.
2. Always `antigravity_read_file` before calling `antigravity_edit_file` so `target_content` matches exact whitespace.
3. Verify code changes immediately using `antigravity_run_command` (e.g., running tests or `git diff`).
