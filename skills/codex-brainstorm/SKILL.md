---
name: codex-brainstorm
description: Run a structured, read-only multi-model brainstorming and debate session between Antigravity (Gemini) and local OpenAI Codex on a real project codebase. Use when the user asks to brainstorm, debate, get different model perspectives, red-team/blue-team an architecture, or generate prioritized optimization recommendations collaboratively with Codex.
---

# Multi-Model Brainstorming & Debate (`Antigravity × Codex`)

Run a disciplined, anti-sycophancy brainstorming workflow where **Antigravity** and **Codex** independently analyze the same codebase from complementary perspectives, challenge each other's assumptions, and converge into a concrete optimization decision matrix.

## Guardrails (Always Enforce)
1. **Strictly Read-Only**: Always pass `sandbox: "read-only"` on every `codex_run`, `codex_resume`, and `codex_fork` call. Never edit project code during brainstorming.
2. **Isolate From Development Sessions**: Use a dedicated session slot named `brainstorm-<short-topic>` (e.g. `brainstorm-quotes-perf`). **Never** reuse `backend`, and always pass `include_takeover_context: false` so brainstorming does not interfere with any active backend takeover/pause state.
3. **Prevent Anchoring (Blind Round 1)**: Never include Antigravity's opinions, hypotheses, or conclusions in Round 1's prompt to Codex. Both models must inspect the repository independently first.
4. **Anti-Sycophancy in Debate**: Explicitly instruct Codex in Round 2 not to agree politely—require evidence-backed rebuttals, hidden-cost critiques, and explicit concessions only when codebase facts warrant them.
5. **Bounded Rounds (Quota-Friendly)**: Default to **2 rounds** (Round 1 Blind Proposals + Round 2 Cross-Critique). Run a 3rd round only if a major technical disagreement remains unresolved or the user explicitly requests deeper debate.

---

## Step-by-Step Procedure

### Step 1: Frame Topic & Complementary Perspectives
Identify from the user's request (or propose concise defaults if unspecified):
- **Target Project**: `working_directory` (absolute path) and focus scope (specific module/page/flow or whole repo).
- **Two Complementary Lenses** (default when user does not specify):
  - **Antigravity Lens**: Product value, user workflows/UX friction, frontend architecture, observability, and maintainability.
  - **Codex Lens**: Backend architecture, data integrity, concurrency/performance bottlenecks, security/edge cases, and engineering skepticism (challenge over-engineering & hidden migration costs).
  - *(Adapt lenses freely if the user asks for other roles, e.g., Growth vs Reliability, or Conservative Incremental vs Bold Redesign.)*

### Step 2: Round 1 — Blind Parallel Independent Proposals
1. **Launch Codex asynchronously first** via `codex_run`:
   - `working_directory`: `<project root>`
   - `sandbox`: `"read-only"`
   - `session_name`: `"brainstorm-<slug>"`
   - `reset_session`: `true`
   - `include_takeover_context`: `false`
   - `wait_seconds`: `0` (so Antigravity can research in parallel!)
   - `context_files`: key entry docs/files (e.g. `AGENTS.md`, relevant API contracts, target files)
   - `goal`: State **only** the neutral problem statement, Codex's assigned perspective, and required output format:
     - Top 4–6 concrete optimization proposals grounded in **real file paths and symbols** from the repository
     - For each proposal: problem evidence, concrete change idea, expected impact, implementation effort (S/M/L), and key risks/trade-offs
     - Explicit "Do NOT Do / Anti-Patterns to Avoid" list
   - `constraints`: `"Read-only analysis only. Do not modify files. Avoid generic textbook advice—every point must cite actual code or architecture in this repository."`
2. **In parallel**, Antigravity independently reads the relevant code/docs and writes down its own 4–6 concrete proposals from Antigravity's assigned lens (with real file paths, impact, effort, and risks).
3. **Collect Codex's Round 1 proposals** via `codex_job(action: "wait", job_id: "<id>", wait_seconds: 120)` (repeat wait while `process_alive: true` and active).
   - If Codex hits `error_type: "quota_exhausted"`, stop calling Codex, report that Codex quota is currently exhausted, and offer to proceed with Antigravity's own multi-perspective analysis or pause per the user's preference.

### Step 3: Round 2 — Cross-Critique & Red-Team Debate
Compare both independent Round 1 outputs:
- Extract **Independent Convergences** (problems both models flagged independently without seeing each other's work -> highest confidence).
- Extract **Divergences & Trade-offs** where the two models disagree or spotted different risks.
- Formulate pointed, evidence-based critiques of Codex's proposals (e.g., UX friction, product priority mismatch, premature complexity, or missing frontend impact).

Then call `codex_resume` (`working_directory`, `session_name: "brainstorm-<slug>"`, `sandbox: "read-only"`):
- Share Antigravity's Round 1 proposals concisely and Antigravity's specific critiques of Codex's proposals.
- Include this explicit **Debate Directive**:
  > *"Do NOT be polite or sycophantic. Respond item by item: (1) Defend your Round 1 proposals where codebase evidence supports you; (2) Challenge weak assumptions, hidden backend/data/migration costs, or edge cases in Antigravity's proposals; (3) Concede only if concrete code evidence disproves your point; (4) Propose concrete hybrid options where a real trade-off exists."*

*(Optional Fork Mode)*: If the user wants to stress-test two mutually exclusive strategic directions (e.g., "minimal patch" vs "architectural redesign"), call `codex_fork` from `brainstorm-<slug>` (`sandbox: "read-only"`, `new_session_name: "brainstorm-<slug>-alt"`) so the alternate path is argued cleanly without mutating the primary debate thread.

### Step 4: Synthesize Into an Actionable Decision Report
Present a structured synthesis (inline if concise, or as an artifact / `docs/` markdown report if comprehensive):

1. **High-Confidence Consensus (Both Models Independently Agreed)**
   - List items spotted by both Antigravity and Codex, with exact files and why both converged.
2. **Key Debates & Divergence Table**
   | Topic | Antigravity View | Codex View | Core Trade-off (Impact / Cost / Risk) | Recommended Call |
   | :--- | :--- | :--- | :--- | :--- |
3. **Prioritized Optimization Roadmap**
   - **P0 (High ROI / Low-Medium Effort — Do First)**
   - **P1 (High Impact / Deeper Investment — Next Milestone)**
   - **P2 / Deferred (Nice-to-Have or Rejected After Debate — and Why)**
4. **Decisions Needed From the User**
   - Highlight the 1–3 genuine product or architectural trade-offs that require the user's call (use `ask_question` when discrete choices are clear).
   - Once the user picks items to execute, transition smoothly into the normal `codex-collab` implementation workflow (Antigravity updates contracts & frontend; Codex implements backend & reviews).

### Step 5: Session Cleanup (Optional)
- After the brainstorm concludes (or when switching to a new topic), offer or run `codex_sessions(action: "reset", working_directory, session_name: "brainstorm-<slug>")` to keep tracked session slots tidy.
