---
name: codex-collab
description: Collaborate with local OpenAI Codex (via the codex-collab MCP server) with clear role division (Antigravity owns requirements and frontend; Codex owns backend development and code review), dynamic activity-heartbeat background jobs, lossless mid-task checkpoints on quota exhaustion, and user-chosen wait-and-auto-resume vs Antigravity takeover. Use when delegating backend tasks, running second-opinion code reviews, checking Codex quota health, or managing pause/takeover/handback state.
---

# Collaborating with Local Codex (`codex-collab` v1.4.0)

You have access to the `codex-collab` MCP server, which invokes the user's local Codex CLI (reusing their local Codex subscription) in clean, isolated sessions with persistent breakpoint, failover, and recovery tracking.

## Role Division
- **Antigravity**: Requirements breakdown, API/schema contracts, frontend design & implementation, and user-approved backend takeover when Codex quota is exhausted.
- **Codex**: Backend implementation (`codex_run` with `sandbox: "workspace-write"`, `session_name: "backend"`) and independent code review (`codex_review`).

## Available MCP Tools

- **`codex_handoff`**: Manage ownership & breakpoints:
  - `action: "get"` (zero cost): inspect `owner` (`"codex"` | `"paused_awaiting_user"` | `"antigravity_takeover"`), frozen `interrupted_partial_work`, `interrupted_session_id`, and `quota_reset_hint`.
  - `action: "choose_wait"`: record user chose Option A (wait & auto-resume when Codex quota recovers).
  - `action: "confirm_takeover"`: transition `paused_awaiting_user` -> `antigravity_takeover` when user chooses Option B.
  - `action: "record_takeover"`: log Antigravity takeover milestones (`summary`, `modified_files`, `remaining_tasks`).
  - `action: "complete_return"`: clear pause/takeover state and return `owner: "codex"`.
- **`codex_health`**: Lightweight ephemeral probe (`probe: true`) to check whether Codex quota has recovered, refresh `quota_reset_hint`, and return live git delta.
- **`codex_run`**: Delegate a structured task (`working_directory`, `goal`, `constraints`, `context_files`, `sandbox`, `worktree`, `session_name`, `wait_seconds`, `idle_timeout_seconds`, `max_timeout_seconds`). Waits up to `wait_seconds` (default `120`s, max `150`s) and automatically promotes longer runs to background jobs governed by a dynamic activity heartbeat (`idle_timeout_seconds` default `300`s; `max_timeout_seconds` default `0` = no wall-clock cutoff while active). On interruption, automatically returns `partial_work` (`edited_files`, `commands_run`, `interim_messages`, and `workspace_delta` isolated from pre-existing dirty files) + `quota_reset_hint`. When returning from `paused_awaiting_user`, automatically resumes `interrupted_session_id` with a paused-checkpoint sync block.
- **`codex_job`**: Manage background Codex jobs (`action: "wait" | "status" | "list" | "cancel"`).
- **`codex_review`**: Dedicated read-only code review (`uncommitted`, `base`, or `commit`) with optional custom `focus` and automatic background promotion (`wait_seconds`).
- **`codex_resume`**: Follow up inside an existing Codex session (`session_id` or `session_name`) with automatic background promotion (`wait_seconds`).
- **`codex_fork`**: Fork an existing Codex session into a new branch to test an alternative approach.
- **`codex_sessions`**: List or reset saved named sessions per project.

## End-to-End Failover, Pause & Auto-Resume Playbook

### Phase A: Normal Collaboration (Codex Available)
1. **Bootstrap `<workspace>/AGENTS.md` on new projects** so both Antigravity and Codex share boundaries, API contracts, and verification commands.
2. **Sync contracts in files first** before delegating backend work.
3. **Send structured briefs** (`goal`, `constraints`, `context_files`) and use `wait_seconds: 0` when building frontend in parallel on non-overlapping directories.
4. **Review after milestones** via `codex_review` (read-only).

### Phase B: Mid-Task Quota Exhaustion -> Pause & Ask User (Zero Lost Progress)
When any `codex_*` tool returns `error_type: "quota_exhausted"` with `handoff_action: "AWAIT_USER_DECISION"`:
1. **Stop and freeze**: Do NOT retry Codex in the same turn and do NOT touch backend files yet.
2. **Show the checkpoint clearly**: Summarize `partial_work` (`workspace_delta.changed_files`, `commands_run`, `interim_messages`) and `quota_reset_hint` (`estimated_reset_at` or fallback 15-minute poll).
3. **Let the user choose**:
   - **Option A — Wait for Codex recovery & auto-resume**:
     1. Call `codex_handoff(action: "choose_wait", working_directory, scheduled_probe_at)`.
     2. Use Antigravity's `schedule` tool:
        - If `quota_reset_hint.parsed === true`: set a one-shot timer (`DurationSeconds: quota_reset_hint.recommended_probe_after_seconds`) to wake up ~30s after estimated reset.
        - If `quota_reset_hint.parsed === false`: set a bounded recurring cron (`CronExpression: "*/15 * * * *"`, `MaxIterations: 8`) to probe every 15 minutes.
     3. When woken by `schedule`: call `codex_health(working_directory, probe: true)`.
        - If `codex_available: true`: cancel any remaining schedule via `manage_task(kill)` and call `codex_run` (`sandbox: "workspace-write"`, `session_name: "backend"`) — it automatically resumes the exact `interrupted_session_id` from the saved breakpoint!
        - If still `quota_exhausted`: reschedule once if a new `estimated_reset_at` was returned, or ask the user whether to extend waiting or switch to Option B.
   - **Option B — Antigravity takes over from Codex's breakpoint**:
     1. Call `codex_handoff(action: "confirm_takeover", working_directory)`.
     2. Read the files in `partial_work.workspace_delta.changed_files` and check `commands_run` so you **continue directly from where Codex stopped without redoing completed edits or re-running passing work**.
     3. Finish and verify the remaining backend work, then call `codex_handoff(action: "record_takeover", ...)`.

### Phase C: Next Conversation -> Probe & Resume / Hand Back
At the start of backend work in a new conversation:
1. Call `codex_handoff(action: "get", working_directory)` (free, local read).
2. If `owner === "paused_awaiting_user"` or `owner === "antigravity_takeover"`:
   - Call `codex_health(working_directory, probe: true)`.
   - If `codex_available: true`: resume the paused session (`paused_awaiting_user` -> `codex_run` resumes `interrupted_session_id`) or hand back takeover context (`antigravity_takeover` -> `codex_run` starts a synced fresh thread).
   - If still `quota_exhausted`: report the frozen checkpoint / takeover state and follow the user's preference.
