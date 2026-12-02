# Antigravity + Codex Collaborative Development Rule

When working in a software project workspace while the `codex-collab` plugin is enabled, follow this division of responsibilities and quota-failover workflow:

## 1. Default Division of Labor
- **Antigravity (You):** Product requirements analysis, API/data contract specs (kept in workspace files such as `docs/` or shared types/schemas), frontend architecture, UI/UX design, frontend implementation, and integration.
- **Codex (`codex-collab` MCP):** Backend development (services, APIs, database/models, backend tests) via `codex_run` (`sandbox: "workspace-write"`, `session_name: "backend"`), and independent code review via `codex_review`.
- Keep contracts grounded in repository files so both agents share a single source of truth without context drift.
- **Project-Level Alignment (`AGENTS.md`):** Because both Antigravity and Codex natively read `<workspace>/AGENTS.md`, when starting Codex collaboration on a project that lacks an `AGENTS.md` (or lacks frontend/backend ownership, API contract paths, and verification commands), proactively offer to create or update `<workspace>/AGENTS.md` based on the project's actual structure so Codex stays aligned even after session resets or quota-takeover recovery.

## 2. Automatic Recovery & Breakpoint Check on New Conversations
- When starting or resuming work in a project workspace (before doing backend work or delegating to Codex), call `codex_handoff` with `action: "get"` and `working_directory` (zero Codex token cost).
- **If `handoff.owner` is `"paused_awaiting_user"`:**
  1. Call `codex_health` with `working_directory` and `probe: true` to test whether Codex quota has recovered.
  2. **If `codex_available: true`:** Inform the user that Codex quota has recovered and resume directly from the frozen breakpoint via `codex_run` (`sandbox: "workspace-write"`, `session_name: "backend"`, `include_takeover_context: true`, which automatically resumes `handoff.interrupted_session_id` with the paused checkpoint context and restores `owner` to `"codex"`).
  3. **If still `error_type: "quota_exhausted"`:** Present the frozen `interrupted_partial_work` and updated `quota_reset_hint`, and ask the user whether to keep waiting (Option A) or let Antigravity take over now (Option B).
- **If `handoff.owner` is `"antigravity_takeover"`:**
  1. Call `codex_health` with `working_directory` and `probe: true` to test whether Codex quota has recovered.
  2. **If `codex_available: true`:** Inform the user that Codex quota has recovered, and return backend ownership to Codex by calling `codex_run` (`sandbox: "workspace-write"`, `session_name: "backend"`, `include_takeover_context: true`, which automatically injects Antigravity's takeover summary and git diff into a fresh Codex thread and restores `owner` to `"codex"`).
  3. **If `error_type: "quota_exhausted"`:** Inform the user that Codex quota is still unavailable and continue handling backend tasks in Antigravity.

## 3. Quota Exhaustion: Lossless Pause & User Choice (Option A vs Option B)
- Whenever any `codex_*` MCP tool fails with `error_type: "quota_exhausted"` and `handoff_action: "AWAIT_USER_DECISION"`:
  1. **Do NOT retry Codex** in the same turn and **do NOT modify backend files yet**.
  2. Summarize what Codex already completed from `partial_work` (`workspace_delta.changed_files`, `edited_files`, `commands_run`, `interim_messages`) and report the parsed `quota_reset_hint` (`estimated_reset_at` or fallback poll interval).
  3. Ask the user to choose via `ask_question` (or clear choice):
     - **Option A — Pause & Auto-Resume When Quota Recovers:** Call `codex_handoff(action: "choose_wait")`, keep Codex's backend checkpoint untouched, and use Antigravity's `schedule` tool to wake up automatically at `quota_reset_hint.recommended_probe_after_seconds` (if `parsed: true`, one-shot timer) or periodic bounded cron (every 15 min, `MaxIterations: 8`, if no reset time was reported). Upon wake-up, run `codex_health(probe: true)`: if recovered, cancel any remaining schedule and automatically resume the paused task via `codex_run`; if still exhausted, re-schedule using any refreshed `quota_reset_hint` or notify the user.
     - **Option B — Antigravity Takes Over From Checkpoint:** Call `codex_handoff(action: "confirm_takeover")`, carefully inspect `partial_work` & `workspace_delta` so you **build directly on top of Codex's completed edits and passing tests (never redo completed work)**, finish the remaining backend work, and record completion via `codex_handoff(action: "record_takeover")`.
     - **Option C — Keep Backend Paused, Continue Frontend/Docs Only:** Leave `owner: "paused_awaiting_user"` untouched and continue non-overlapping `frontend/` or `docs/` work.
- If the user already confirmed takeover (`handoff_action: "ANTIGRAVITY_TAKEOVER"` or `owner: "antigravity_takeover"`), continue directly from `partial_work` and log milestones via `codex_handoff(action: "record_takeover")`.

## 4. Long-Running Async Job Handling (Dynamic Activity Heartbeat, Zero Cutoff)
- `codex_run`, `codex_resume`, `codex_fork`, and `codex_review` wait up to `wait_seconds` (default `120`s, max `150`s — safely below the 180s MCP ceiling) and automatically promote longer Codex runs to background jobs governed by a **dynamic activity heartbeat** (`idle_timeout_seconds`, default `300`s, no fixed total wall-clock cutoff while Codex keeps emitting events/output).
- When a call returns `status: "running"`: check `process_alive`, `last_activity_ago_ms`, and `current_activity`. As long as `process_alive` is true and Codex is actively progressing, **do NOT abandon Codex** — either do independent frontend/spec work in parallel or call `codex_job(action: "wait", job_id: "...", wait_seconds: 120)` until `completed` or `failed`.
- For large cross-stack features with non-overlapping directories (`backend/` vs `frontend/`), pass `wait_seconds: 0` to `codex_run` to launch Codex asynchronously, build the frontend in parallel, and then collect Codex's backend result with `codex_job(action: "wait", job_id: "...")`.
