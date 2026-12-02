# Codex Collab for Antigravity

**English** | [简体中文](./README.zh-CN.md)

A zero-dependency local **MCP (Model Context Protocol) Server** and full **Antigravity Plugin** (with always-on workflow rules + two dedicated Skills) that connects your locally installed **OpenAI Codex CLI** to **Antigravity (Gemini)** for structured cross-model engineering collaboration and multi-perspective brainstorming.

> Repository: [freedomxlp/codex-collab-for-Antigravity](https://github.com/freedomxlp/codex-collab-for-Antigravity)

---

## Key Features

- **Clear Division of Labor**: Antigravity owns **product requirements, API/data contract specs, and frontend architecture/UI**; Codex owns **backend implementation and independent read-only code review**.
- **Strict Per-Project Context Isolation**: All session slots (`<project_root>::<slot>`), handoff states, and workspace sandboxes are scoped by absolute project directory—multiple projects never cross-contaminate.
- **Dynamic Activity-Heartbeat Background Jobs (Zero Wall-Clock Cutoff)**: Each MCP call waits safely up to `wait_seconds` (default `120`s, max `150`s) and automatically promotes long runs to background jobs. Active Codex tasks are never killed by a fixed total timeout—protection is governed by a dynamic idle watchdog (`idle_timeout_seconds`, default `300`s).
- **Lossless Mid-Task Checkpoints & Dual-Path Quota Failover**:
  - Continuously captures `edited_files`, `commands_run`, `interim_messages`, and an isolated `workspace_delta` (excluding pre-existing dirty files in your repo).
  - On `quota_exhausted`, pauses cleanly (`owner: "paused_awaiting_user"`), parses any reset window from the error message, and lets you choose between **Option A (Wait & Auto-Probe Resume on the original `session_id`)** and **Option B (Antigravity Takeover from checkpoint, with automatic takeover summary + `git diff` sync when Codex recovers)**.
- **Multi-Model Blind Brainstorming (`codex-brainstorm`)**: Strictly `read-only` on an isolated `brainstorm-<topic>` slot—runs blind parallel independent proposals, anti-sycophancy cross-critique debate, and synthesizes a consensus/divergence decision matrix.
- **Zero External Dependencies**: Pure Node.js standard library (`npm install` not required). Directly invokes your local official `codex exec` binary—no reverse proxy, no credential extraction.

---

## Prerequisites

1. **Antigravity** (Desktop App or CLI)
2. **Node.js ≥ 18**
3. **OpenAI Codex CLI** (either option works):
   - Standalone `codex` CLI authenticated via `codex login` (or `CODEX_API_KEY`);
   - macOS `ChatGPT.app` / `Codex.app` bundled `codex` CLI (auto-detected automatically).

---

## Quick Start

### Option 1: One-Line Installer Script (Recommended — auto-detects `node` & `codex` paths)

```bash
git clone https://github.com/freedomxlp/codex-collab-for-Antigravity.git
cd codex-collab-for-Antigravity
./install.sh
```

Optionally pin a default model and reasoning effort solely for the Antigravity MCP (without changing your Codex desktop/CLI config):

```bash
./install.sh --model gpt-6.2-sol --effort high
```

### Option 2: Clone Directly into Antigravity Plugins Directory

If `node` and `codex` are already available in your GUI `PATH`, you can clone directly:

```bash
git clone https://github.com/freedomxlp/codex-collab-for-Antigravity.git \
  ~/.gemini/config/plugins/codex-collab
```

After installation, **restart Antigravity** (or reload **Codex Collab** in Plugins Manager) to activate all 8 MCP tools, always-on rules, and skills.

---

## Directory Structure

```text
codex-collab-for-Antigravity/
├── plugin.json                        # Antigravity plugin manifest (v1.4.0)
├── mcp_config.json                    # Portable MCP stdio server config template
├── install.sh                         # Cross-environment install/upgrade script (preserves .state/)
├── README.md                          # English documentation
├── README.zh-CN.md                    # Simplified Chinese documentation
├── rules/
│   └── AGENTS.md                      # Always-on collaboration & quota-failover rules
├── skills/
│   ├── codex-collab/SKILL.md          # Division of labor, async jobs & failover SOP
│   └── codex-brainstorm/SKILL.md      # Blind multi-model brainstorming & debate SOP
└── server/
    ├── codex-mcp-server.mjs           # Zero-dependency Node.js MCP Server
    └── codex-mcp-server.test.mjs      # 11-case end-to-end integration test suite
```

---

## MCP Tools (8 Total)

| Tool | Purpose | Key Behavior |
| :--- | :--- | :--- |
| `codex_run` | Dispatch structured tasks (`goal`, `constraints`, `context_files`, `sandbox`, `worktree`, `wait_seconds`) | Auto-backgrounds after 120s; dynamic heartbeat with no fixed total cutoff; captures `partial_work` on interruption |
| `codex_job` | Manage background jobs (`wait` / `status` / `list` / `cancel`) | Bounded long-poll (≤150s), live telemetry (`process_alive`, `current_activity`), graceful cancellation |
| `codex_review` | Independent read-only code review (`uncommitted` / `base` / `commit` + custom `focus`) | Fresh isolated read-only thread every time to avoid confirmation bias |
| `codex_resume` | Follow up in an existing `session_id` or project-scoped `session_name` | Preserves sub-task memory; supports background promotion |
| `codex_fork` | Fork an existing session into a new thread to explore alternatives | Explores parallel approaches without mutating the primary thread |
| `codex_handoff` | Inspect/decide/record ownership state (`get` / `choose_wait` / `confirm_takeover` / `record_takeover` / `complete_return`) | Zero Codex token cost on `get`; persists checkpoints and takeover logs |
| `codex_health` | Lightweight `--ephemeral` read-only probe for quota recovery & live `git diff` | Supports recovery from both `paused_awaiting_user` and `antigravity_takeover` |
| `codex_sessions` | List or reset project-scoped named session slots | Preserves interrupted `session_id` for seamless resumption |

---

## Optional Environment Variables

Configure under `env` in `~/.gemini/config/plugins/codex-collab/mcp_config.json`:

| Variable | Description |
| :--- | :--- |
| `CODEX_BIN` | Explicit absolute path to the `codex` binary (auto-detected if omitted) |
| `CODEX_DEFAULT_MODEL` | Override default Codex model for MCP calls only (inherits `~/.codex/config.toml` if omitted) |
| `CODEX_DEFAULT_REASONING_EFFORT` | Override default reasoning effort (`low` / `medium` / `high` / `xhigh` / `max` / `ultra`) |
| `CODEX_API_KEY` | Optional OpenAI API key for pay-as-you-go usage (recommended for high-frequency automation/team workflows) |

---

## Local Tests

```bash
node server/codex-mcp-server.test.mjs
```

All 11 integration tests run against an isolated mock Codex CLI and temporary directory—**zero real Codex quota consumed** and zero impact on your `.state/` data.

---

## Privacy & Usage Notice

- Runtime session mappings, handoff checkpoints, and background job logs are stored strictly locally under `.state/`, which is excluded by `.gitignore`. Never commit `.state/` to a public repository.
- This plugin directly spawns your local official `codex` CLI binary without proxying, scraping, or extracting credentials. When using a personal subscription, adhere to OpenAI's Terms of Use and normal personal development cadence (configure `CODEX_API_KEY` for heavy automated pipelines).

---

## License

[MIT](./LICENSE)
