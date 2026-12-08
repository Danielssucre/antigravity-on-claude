---
name: antigravity-bridge
description: Operate directly on the user's computer as if running inside Antigravity IDE. Discover Git projects, list directories, search files and code, read/create/surgically edit files, run terminal/git/test commands, read/write Antigravity brain artifacts, and coordinate tasks with Antigravity.
---

# Antigravity Bridge v2.0 — Full IDE & Workspace Runtime Skill

Use these 20 MCP tools to work directly on the user's local projects and files without asking them to copy-paste code.

## Toolset Overview (20 Tools)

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

### 5. Symbiosis: quota-aware delegation (2 tools)
- `antigravity_quota()` — Real Antigravity quota (weekly + 5-hour, Gemini and Claude/GPT pools) and a preview of what would be delegated per complexity. **Call before delegating.**
- `antigravity_dispatch(title, prompt, complexity?, cwd?, mode?, model?, force?, wait?, timeout_s?, max_digest_chars?, add_dirs?, allow_commands?, worker?, sensitivity?, escalate?, hermes_model?, hermes_toolsets?)` — Run an Antigravity agent (`agy -p`) with model routing by quota. Returns a short digest; the full output is stored on disk (`output_path`). May answer `keep_local` or `defer` instead of spending scarce tokens.
- Delegate volume/low-judgment work (`bulk`/`standard`); keep decisions, ambiguity, security and final review in Claude. Never spend a model on what a command can do. Each agent call has ~25K tokens of fixed overhead: batch small tasks. Full protocol: `/ag-simbiosis`.

## Decision policy: the user asks, Claude decides

The user states WHAT they want; Claude chooses WHO does the work. Do not ask the user which model or worker to use. For each request (or sub-task):

1. **Can a command do it?** (search, list, count, run tests, git) -> `antigravity_run_command` / `antigravity_grep_search` / `antigravity_find_files`. No model, zero tokens.
2. **Is it a decision, an ambiguity, security-sensitive, or the final review?** -> Claude does it. Never delegate.
3. **Otherwise classify two things:**
   - `sensitivity`: `private` (default) unless the material is clearly non-sensitive (public repo code, public documentation). Personal, medical, financial, credentials, client or proprietary material is ALWAYS `private`. If unsure -> `private`.
   - `complexity`: `bulk` (volume, low judgment) / `standard` / `hard` (high stakes, where an error is expensive).
4. **Call `antigravity_dispatch` with those two fields and leave `worker: "auto"`:**
   - Antigravity is the default worker (quota-aware). `private` goes to Antigravity ONLY.
   - `public` + `bulk`/`standard`: a free Hermes model is a BACKUP, tried only if Antigravity cannot take the task (quota) or fails. `hard` has no free backup.
   - Choose `worker: "hermes"` explicitly (data must be `public`) only when a different harness/model is likely to help, e.g. a second opinion on public material. The same model can behave differently depending on the harness; use that deliberately, not by default.
5. **Quota:** when several delegations are planned, call `antigravity_quota` first. With Gemini weekly quota low (< 15%), prefer Hermes (only if `public`) or do it locally instead of spending it.
6. **Review:** read the digest, not the full output (`output_path`) unless needed; verify with a cheap local check (`git diff`, tests).

Known limits: Hermes one-shot (`hermes -z`) auto-approves every action, so it never sees `private` data and, in `plan` mode, any file change it makes is detected through `git status` and reported as a failure. Hermes free models are slow (a two-file reasoning task took ~60 s) and their availability changes (`qwen4-max:free` already ended its free period).

## Golden Rules
1. Always locate the project first via `antigravity_list_projects` or `antigravity_find_files`.
2. Always `antigravity_read_file` before calling `antigravity_edit_file` so `target_content` matches exact whitespace.
3. Verify code changes immediately using `antigravity_run_command` (e.g., running tests or `git diff`).
