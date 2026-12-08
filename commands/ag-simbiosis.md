---
description: Run the Claude + Antigravity symbiosis protocol - Claude plans and reviews, Antigravity agents do the volume work, quota-aware, to save tokens on both sides.
argument-hint: <objective to accomplish>
---

Apply the **simbiosis** protocol to the objective in `$ARGUMENTS`. Claude is the brain (plan, decisions, review); Antigravity agents are the hands (volume, mechanical work). Goal: best quality with balanced token use on BOTH plans.

## Routing: Claude decides, never ask the user which worker to use
For every task classify `sensitivity` (`private` by default; `public` ONLY for clearly non-sensitive material such as public repo code; personal, medical, financial, credentials, client or proprietary material is always `private`; if unsure, `private`) and `complexity` (bulk / standard / hard). Then call `antigravity_dispatch` with `worker: "auto"`: Antigravity is the default worker and `private` goes to Antigravity only; for `public` bulk/standard a free Hermes model is only a backup when Antigravity cannot take the task (quota) or fails; `hard` has no free backup. Use `worker: "hermes"` explicitly only when a different harness/model is likely to help. Full policy: the "Decision policy" section of the antigravity-bridge skill.

## 0. Check quota first
Call `antigravity_quota`. Read `decision_preview` and the weekly percentages. If a pool is tight or critical, delegate less and say so.

## 1. Split the objective into tasks and classify each one
- **Mechanical / deterministic** (search, list, run tests, git, lint): use `antigravity_run_command`, `antigravity_grep_search`, `antigravity_find_files`. **No model, zero tokens.**
- **bulk** (high volume, low judgment: explore a repo, boilerplate, first drafts, summaries): `antigravity_dispatch` with `complexity: "bulk"`.
- **standard**: normal tasks, `complexity: "standard"`.
- **hard** (architecture, subtle bugs, anything where an error is expensive): `complexity: "hard"`, or do it yourself in Claude.
- **Decisions, ambiguity, security, final review**: always Claude, never delegated.

## 2. Write each brief
Pass file **paths**, not file contents. Include explicit acceptance criteria. Batch small tasks into one dispatch: every agent call carries ~25K tokens of fixed overhead, so many tiny calls waste quota.

## 3. Dispatch
Call `antigravity_dispatch` (default `mode: "plan"` = read-only; use `"accept-edits"` only when the task must change files). Independent tasks: use `wait: false` and poll `antigravity_list_tasks`.
- `action: keep_local` -> do it locally or in Claude. Do not retry with `force` unless the user insists.
- `status: EMPTY_RESPONSE` -> the headless agent hit a permission wall (it cannot ask). Read `denied_commands` and `suggested_allow`; retry ONCE with `allow_commands` only if those commands are safe for the task. Do not retry blindly: each failed call still burns quota.
- `action: defer` -> report when the window resets (`resets_at`) and continue with other work.

## 4. Review (never skip)
Read only the **digest**. Verify against the acceptance criteria with a cheap local check (`git diff`, tests via `antigravity_run_command`). Open the full output (`output_path`) only if the digest is insufficient. If it fails, send back concrete corrections in a new dispatch.

## 5. Integrate
Accept, then store durable decisions once with `antigravity_share_context` so later tasks do not need them re-explained. Finish with a short report: what was delegated, to which model, tokens used (`usage` in the result), and what remains.

Quality beats savings when they conflict, but never spend a model on what a command can do.
