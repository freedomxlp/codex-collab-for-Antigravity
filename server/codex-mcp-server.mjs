#!/usr/bin/env node
/**
 * Zero-dependency MCP (Model Context Protocol) stdio server bridging Antigravity
 * to the local OpenAI Codex CLI (reusing local subscription authentication).
 *
 * v1.2.0 Features:
 * - Bounded-wait + automatic background job promotion (`wait_seconds`, default 120s, max 150s)
 *   so long Codex runs (up to 30 min) NEVER hit the 180s MCP tool-call timeout wall.
 * - Instant fire-and-forget dispatch (`wait_seconds: 0`) for true parallel frontend/backend work.
 * - Dedicated `codex_job` tool (`wait` / `status` / `list` / `cancel`) with live JSONL progress
 *   tracking and disk-persisted results in `.state/jobs/`.
 * - Role-based workflow support: Antigravity (requirements/frontend) + Codex (backend/review).
 * - Isolated per-task Codex threads by default, plus resumable named sessions (`session_name`).
 * - Automatic quota exhaustion detection (`error_type: "quota_exhausted"`) and persistent
 *   project handoff state (`antigravity_takeover` <-> `codex`) even for backgrounded jobs.
 */

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SERVER_INFO = {
  name: "codex-collab",
  version: "1.4.0",
};

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

const DEFAULT_IDLE_TIMEOUT_SECONDS = 300;
const MAX_IDLE_TIMEOUT_SECONDS = 1800;
const MIN_IDLE_TIMEOUT_SECONDS = Math.max(
  1,
  Number(process.env.CODEX_MCP_MIN_IDLE_SECONDS || 10)
);
const DEFAULT_MAX_TIMEOUT_SECONDS = 0; // 0 = no wall-clock cutoff while Codex stays active
const HARD_MAX_TIMEOUT_SECONDS = 7200;
const DEFAULT_WAIT_SECONDS = 120;
const MAX_WAIT_SECONDS = 150; // Safely below Antigravity's 180s MCP tool-call ceiling
const MAX_PERSISTED_JOBS = 50;
const MAX_RECENT_EVENTS = 20;
const MAX_EDITED_FILES = 60;
const MAX_COMMANDS_RUN = 30;
const MAX_INTERIM_MESSAGES = 12;
const DEFAULT_POLL_INTERVAL_SECONDS = 900; // 15 min fallback poll when error gives no reset time
const DEFAULT_MAX_AUTO_PROBES = 8;

const DEFAULT_MODEL = (process.env.CODEX_DEFAULT_MODEL || "").trim();
const DEFAULT_REASONING_EFFORT = (
  process.env.CODEX_DEFAULT_REASONING_EFFORT || ""
).trim();

function appendModelArgs(cliArgs, { model, reasoningEffort } = {}) {
  const effectiveModel = (model && String(model).trim()) || DEFAULT_MODEL;
  const effectiveEffort =
    (reasoningEffort && String(reasoningEffort).trim()) ||
    DEFAULT_REASONING_EFFORT;
  if (effectiveModel) {
    cliArgs.push("-m", effectiveModel);
  }
  if (effectiveEffort) {
    cliArgs.push("-c", `model_reasoning_effort="${effectiveEffort}"`);
  }
  return {
    model: effectiveModel || null,
    reasoning_effort: effectiveEffort || null,
  };
}

const STATE_DIR = process.env.CODEX_MCP_STATE_DIR
  ? path.resolve(process.env.CODEX_MCP_STATE_DIR)
  : path.resolve(__dirname, "..", ".state");
const STATE_FILE =
  process.env.CODEX_MCP_STATE_FILE || path.join(STATE_DIR, "sessions.json");
const HANDOFF_FILE =
  process.env.CODEX_MCP_HANDOFF_FILE || path.join(STATE_DIR, "handoffs.json");
const JOBS_DIR =
  process.env.CODEX_MCP_JOBS_DIR || path.join(STATE_DIR, "jobs");

const CANDIDATE_CODEX_BINS = [
  process.env.CODEX_BIN,
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "/Applications/Codex.app/Contents/Resources/codex",
  "/opt/homebrew/bin/codex",
  "/usr/local/bin/codex",
].filter(Boolean);

function resolveCodexBin() {
  for (const candidate of CANDIDATE_CODEX_BINS) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return "codex";
}

function logErr(...args) {
  console.error("[codex-collab]", ...args);
}

function writeJsonRpc(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  writeJsonRpc({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  writeJsonRpc({ jsonrpc: "2.0", id, error: err });
}

// ---------------------------------------------------------------------------
// Generic JSON State Persistence Helpers
// ---------------------------------------------------------------------------

function normalizeDir(dirPath) {
  if (!dirPath || typeof dirPath !== "string") return "";
  const expanded = dirPath.startsWith("~/")
    ? path.join(os.homedir(), dirPath.slice(2))
    : dirPath;
  try {
    return fs.realpathSync(expanded);
  } catch {
    return path.resolve(expanded);
  }
}

function assertValidDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== "string") {
    throw new Error("working_directory is required and must be an absolute path.");
  }
  const resolved = normalizeDir(dirPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(
      `working_directory does not exist or is not a directory: ${resolved}`
    );
  }
  return resolved;
}

function loadJsonStore(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (err) {
    logErr(`Failed to load store (${filePath}):`, err.message);
    return {};
  }
}

function saveJsonStore(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch (err) {
    logErr(`Failed to save store (${filePath}):`, err.message);
  }
}

// ---------------------------------------------------------------------------
// Session State Store (per project working_directory + session_name)
// ---------------------------------------------------------------------------

function makeSlotKey(workingDir, sessionName) {
  return `${workingDir}::${sessionName}`;
}

function loadSessions() {
  return loadJsonStore(STATE_FILE);
}

function saveSessions(sessions) {
  saveJsonStore(STATE_FILE, sessions);
}

function getNamedSession(workingDir, sessionName) {
  if (!sessionName) return null;
  const sessions = loadSessions();
  return sessions[makeSlotKey(workingDir, sessionName)] || null;
}

function upsertNamedSession({
  workingDir,
  sessionName,
  sessionId,
  goal,
  sandbox,
}) {
  if (!sessionName || !sessionId) return;
  const sessions = loadSessions();
  const key = makeSlotKey(workingDir, sessionName);
  const now = new Date().toISOString();
  const prev = sessions[key];
  sessions[key] = {
    session_id: sessionId,
    working_directory: workingDir,
    session_name: sessionName,
    created_at: prev?.created_at || now,
    updated_at: now,
    last_sandbox: sandbox || prev?.last_sandbox || "read-only",
    last_goal: goal ? String(goal).slice(0, 240) : prev?.last_goal || "",
  };
  saveSessions(sessions);
}

// ---------------------------------------------------------------------------
// Git Snapshot & Diff Helpers (for accurate Antigravity <-> Codex Handoff)
// ---------------------------------------------------------------------------

function runGitSafe(workingDir, gitArgs, { trimLeading = true } = {}) {
  try {
    const out = execFileSync("git", gitArgs, {
      cwd: workingDir,
      encoding: "utf8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return trimLeading ? out.trim() : out.trimEnd();
  } catch {
    return null;
  }
}

function captureGitSnapshot(workingDir) {
  const isInside = runGitSafe(workingDir, ["rev-parse", "--is-inside-work-tree"]);
  if (isInside !== "true") {
    return { is_git_repo: false, head: null, branch: null, dirty_files: [] };
  }
  const head = runGitSafe(workingDir, ["rev-parse", "--short", "HEAD"]);
  const branch = runGitSafe(workingDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const porcelain = runGitSafe(workingDir, ["status", "--porcelain"], {
    trimLeading: false,
  });
  const dirtyFiles = porcelain
    ? porcelain
        .split("\n")
        .map((l) => l.trimEnd())
        .filter(Boolean)
        .slice(0, 80)
    : [];
  return {
    is_git_repo: true,
    head,
    branch,
    dirty_files: dirtyFiles,
  };
}

function computeGitDeltaSinceTakeover(workingDir, sinceHead) {
  const snap = captureGitSnapshot(workingDir);
  if (!snap.is_git_repo) {
    return { is_git_repo: false, diff_stat: "", dirty_files: [] };
  }
  let diffStat = "";
  if (sinceHead) {
    const stat = runGitSafe(workingDir, ["diff", "--stat", sinceHead]);
    if (stat) diffStat = stat;
  } else {
    const stat = runGitSafe(workingDir, ["diff", "--stat"]);
    if (stat) diffStat = stat;
  }
  return {
    is_git_repo: true,
    current_head: snap.head,
    current_branch: snap.branch,
    diff_stat: diffStat,
    dirty_files: snap.dirty_files,
  };
}

function parsePorcelainLine(line) {
  if (!line || line.length < 4) return null;
  const status = line.slice(0, 2);
  let rawPath = line.slice(3).trim();
  if (rawPath.includes(" -> ")) {
    rawPath = rawPath.split(" -> ").pop().trim();
  }
  if (rawPath.startsWith('"') && rawPath.endsWith('"')) {
    rawPath = rawPath.slice(1, -1);
  }
  return rawPath ? { status, relPath: rawPath } : null;
}

function statFileFingerprint(workingDir, relPath) {
  try {
    const st = fs.statSync(path.join(workingDir, relPath));
    return { exists: true, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
  } catch {
    return { exists: false, size: 0, mtimeMs: 0 };
  }
}

function normalizeRelativePath(workingDir, filePath) {
  if (!filePath || typeof filePath !== "string") return "";
  const trimmed = filePath.trim();
  if (!trimmed) return "";
  if (path.isAbsolute(trimmed)) {
    const rel = path.relative(workingDir, trimmed);
    return rel && !rel.startsWith("..") ? rel : trimmed;
  }
  return trimmed.replace(/^\.\//, "");
}

function captureWorkspaceBaseline(workingDir) {
  const isInside = runGitSafe(workingDir, ["rev-parse", "--is-inside-work-tree"]);
  if (isInside !== "true") {
    return { is_git_repo: false, head: null, files: {} };
  }
  const head = runGitSafe(workingDir, ["rev-parse", "--short", "HEAD"]);
  const porcelain =
    runGitSafe(workingDir, ["status", "--porcelain", "-uall"], {
      trimLeading: false,
    }) ??
    runGitSafe(workingDir, ["status", "--porcelain"], {
      trimLeading: false,
    }) ??
    "";
  const files = {};
  const lines = porcelain ? porcelain.split("\n").filter(Boolean).slice(0, 500) : [];
  for (const line of lines) {
    const parsed = parsePorcelainLine(line);
    if (!parsed) continue;
    files[parsed.relPath] = {
      status: parsed.status,
      ...statFileFingerprint(workingDir, parsed.relPath),
    };
  }
  return { is_git_repo: true, head, files };
}

function computeWorkspaceDelta(workingDir, baseline, observedEditedFiles = []) {
  const changedSet = new Set();
  const untrackedSet = new Set();
  const observedList = Array.isArray(observedEditedFiles) ? observedEditedFiles : [];

  for (const entry of observedList) {
    const rel = normalizeRelativePath(
      workingDir,
      typeof entry === "string" ? entry : entry?.path
    );
    if (rel) changedSet.add(rel);
  }

  const isGitRepo = Boolean(baseline?.is_git_repo);
  if (!isGitRepo) {
    return {
      is_git_repo: false,
      changed_files: Array.from(changedSet).slice(0, MAX_EDITED_FILES),
      new_untracked_files: [],
      diff_stat: "",
    };
  }

  const after = captureWorkspaceBaseline(workingDir);
  const beforeFiles = baseline.files || {};
  const afterFiles = after.files || {};

  for (const [relPath, info] of Object.entries(afterFiles)) {
    const prev = beforeFiles[relPath];
    const isNew = !prev;
    const isChanged =
      !prev ||
      prev.status !== info.status ||
      prev.exists !== info.exists ||
      prev.size !== info.size ||
      prev.mtimeMs !== info.mtimeMs;
    if (isChanged) {
      changedSet.add(relPath);
      if (isNew && info.status === "??") {
        untrackedSet.add(relPath);
      }
    }
  }

  const changedFiles = Array.from(changedSet).slice(0, MAX_EDITED_FILES);
  const newUntracked = Array.from(untrackedSet).slice(0, MAX_EDITED_FILES);
  const trackedForDiff = changedFiles
    .filter((f) => !untrackedSet.has(f) && !path.isAbsolute(f))
    .slice(0, 30);

  let diffStat = "";
  if (trackedForDiff.length > 0) {
    diffStat =
      runGitSafe(workingDir, ["diff", "--stat", "--", ...trackedForDiff]) || "";
  }

  return {
    is_git_repo: true,
    head_before: baseline.head || null,
    head_after: after.head || null,
    changed_files: changedFiles,
    new_untracked_files: newUntracked,
    diff_stat: diffStat.slice(0, 2000),
  };
}

function parseQuotaResetHint(errorMsg, stderr, nowMs = Date.now()) {
  const combined = `${errorMsg || ""}\n${stderr || ""}`.trim();
  const baseFallback = {
    parsed: false,
    source: "fallback_poll",
    estimated_reset_at: null,
    wait_seconds: null,
    recommended_probe_after_seconds: DEFAULT_POLL_INTERVAL_SECONDS,
    recommended_poll_interval_seconds: DEFAULT_POLL_INTERVAL_SECONDS,
    max_auto_probes: DEFAULT_MAX_AUTO_PROBES,
    raw_match: null,
  };
  if (!combined) return baseFallback;

  const clampProbeWait = (sec) => Math.min(Math.max(Math.ceil(sec) + 30, 60), 86400);

  // 1. ISO-8601 timestamp (e.g. "resets at 2026-11-26T11:30:00Z" or "+08:00")
  const isoMatch = combined.match(
    /(?:resets?|try again|available|until)\s*(?:at\s*)?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/i
  );
  if (isoMatch) {
    const parsedTs = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsedTs) && parsedTs > nowMs) {
      const waitSeconds = Math.max(1, Math.round((parsedTs - nowMs) / 1000));
      return {
        parsed: true,
        source: "iso_timestamp",
        estimated_reset_at: new Date(parsedTs).toISOString(),
        wait_seconds: waitSeconds,
        recommended_probe_after_seconds: clampProbeWait(waitSeconds),
        recommended_poll_interval_seconds: DEFAULT_POLL_INTERVAL_SECONDS,
        max_auto_probes: DEFAULT_MAX_AUTO_PROBES,
        raw_match: isoMatch[0],
      };
    }
  }

  // 2. Relative duration (e.g. "resets in 2 hours 15 minutes", "try again in 45m", "retry after 90s")
  const relClause = combined.match(
    /(?:resets?\s+in|try again\s+in|retry\s+(?:after|in)|available\s+in|wait\s+for|in)\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?:\s*(?:,|and)?\s*)?){1,3})/i
  );
  if (relClause) {
    const unitsRe = /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi;
    let totalSec = 0;
    let m;
    while ((m = unitsRe.exec(relClause[1])) !== null) {
      const val = Number(m[1]);
      const unit = m[2].toLowerCase();
      if (!Number.isFinite(val)) continue;
      if (unit.startsWith("d")) totalSec += val * 86400;
      else if (unit.startsWith("h")) totalSec += val * 3600;
      else if (unit.startsWith("m")) totalSec += val * 60;
      else if (unit.startsWith("s")) totalSec += val;
    }
    if (totalSec > 0) {
      const resetMs = nowMs + totalSec * 1000;
      return {
        parsed: true,
        source: "relative_duration",
        estimated_reset_at: new Date(resetMs).toISOString(),
        wait_seconds: totalSec,
        recommended_probe_after_seconds: clampProbeWait(totalSec),
        recommended_poll_interval_seconds: DEFAULT_POLL_INTERVAL_SECONDS,
        max_auto_probes: DEFAULT_MAX_AUTO_PROBES,
        raw_match: relClause[0].trim(),
      };
    }
  }

  // 3. Wall-clock time-of-day (e.g. "resets at 19:30", "try again at 6:15 PM")
  const clockMatch = combined.match(
    /(?:resets?|try again|available)\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i
  );
  if (clockMatch) {
    let hours = Number(clockMatch[1]);
    const minutes = clockMatch[2] ? Number(clockMatch[2]) : 0;
    const ampm = (clockMatch[3] || "").toLowerCase();
    if (ampm === "pm" && hours < 12) hours += 12;
    if (ampm === "am" && hours === 12) hours = 0;
    if (hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59) {
      const candidate = new Date(nowMs);
      candidate.setSeconds(0, 0);
      candidate.setHours(hours, minutes, 0, 0);
      if (candidate.getTime() <= nowMs) {
        candidate.setDate(candidate.getDate() + 1);
      }
      const waitSeconds = Math.max(
        1,
        Math.round((candidate.getTime() - nowMs) / 1000)
      );
      return {
        parsed: true,
        source: "wall_clock",
        estimated_reset_at: candidate.toISOString(),
        wait_seconds: waitSeconds,
        recommended_probe_after_seconds: clampProbeWait(waitSeconds),
        recommended_poll_interval_seconds: DEFAULT_POLL_INTERVAL_SECONDS,
        max_auto_probes: DEFAULT_MAX_AUTO_PROBES,
        raw_match: clockMatch[0].trim(),
      };
    }
  }

  return baseFallback;
}

// ---------------------------------------------------------------------------
// Handoff State Store (per project working_directory)
// ---------------------------------------------------------------------------

function loadHandoffs() {
  return loadJsonStore(HANDOFF_FILE);
}

function saveHandoffs(handoffs) {
  saveJsonStore(HANDOFF_FILE, handoffs);
}

function getProjectHandoff(workingDir) {
  const handoffs = loadHandoffs();
  return (
    handoffs[workingDir] || {
      working_directory: workingDir,
      owner: "codex",
      codex_status: "available",
      backend_session_name: "backend",
      interrupted_job_id: null,
      interrupted_session_id: null,
      interrupted_sandbox: null,
      interrupted_goal: null,
      interrupted_partial_work: null,
      quota_error_message: null,
      quota_reset_hint: null,
      wait_preference: null,
      scheduled_probe_at: null,
      interrupted_at: null,
      git_head_at_takeover: null,
      git_status_at_takeover: [],
      takeover_notes: [],
      last_probe_at: null,
      last_recovered_at: null,
    }
  );
}

function updateProjectHandoff(workingDir, updater) {
  const handoffs = loadHandoffs();
  const current = getProjectHandoff(workingDir);
  const next = updater(current);
  handoffs[workingDir] = next;
  saveHandoffs(handoffs);
  return next;
}

function markQuotaExhaustedHandoff({
  workingDir,
  jobId,
  sessionId,
  sessionName,
  sandbox,
  goal,
  errorMessage,
  stderr,
  partialWork,
}) {
  const gitSnap = captureGitSnapshot(workingDir);
  const now = new Date().toISOString();
  const quotaResetHint = parseQuotaResetHint(errorMessage, stderr);

  // Preserve interrupted named session so Codex can resume the exact thread if user chooses Option A
  if (sessionName && sessionId) {
    upsertNamedSession({
      workingDir,
      sessionName,
      sessionId,
      goal,
      sandbox: sandbox || undefined,
    });
  }

  const updated = updateProjectHandoff(workingDir, (prev) => {
    const alreadyInTakeover = prev.owner === "antigravity_takeover";
    const nextOwner = alreadyInTakeover
      ? "antigravity_takeover"
      : "paused_awaiting_user";
    return {
      ...prev,
      working_directory: workingDir,
      owner: nextOwner,
      codex_status: "quota_exhausted",
      backend_session_name: sessionName || prev.backend_session_name || "backend",
      interrupted_job_id: jobId || prev.interrupted_job_id || null,
      interrupted_session_id: sessionId || prev.interrupted_session_id || null,
      interrupted_sandbox: sandbox || prev.interrupted_sandbox || null,
      interrupted_goal: goal
        ? String(goal).slice(0, 600)
        : prev.interrupted_goal || null,
      interrupted_partial_work:
        partialWork || prev.interrupted_partial_work || null,
      quota_error_message: String(errorMessage || "").slice(0, 600),
      quota_reset_hint: quotaResetHint,
      wait_preference: alreadyInTakeover ? "antigravity_takeover" : null,
      scheduled_probe_at: alreadyInTakeover ? null : prev.scheduled_probe_at || null,
      interrupted_at: alreadyInTakeover ? prev.interrupted_at || now : now,
      git_head_at_takeover: alreadyInTakeover
        ? prev.git_head_at_takeover || gitSnap.head
        : gitSnap.head,
      git_status_at_takeover: alreadyInTakeover
        ? prev.git_status_at_takeover
        : gitSnap.dirty_files,
      takeover_notes: Array.isArray(prev.takeover_notes)
        ? prev.takeover_notes
        : [],
    };
  });

  const handoffAction =
    updated.owner === "paused_awaiting_user"
      ? "AWAIT_USER_DECISION"
      : "ANTIGRAVITY_TAKEOVER";

  return { handoff: updated, handoffAction, quotaResetHint };
}

function confirmAntigravityTakeover(
  workingDir,
  { note, backendSessionName } = {}
) {
  const gitSnap = captureGitSnapshot(workingDir);
  const now = new Date().toISOString();
  return updateProjectHandoff(workingDir, (prev) => {
    const notes = Array.isArray(prev.takeover_notes)
      ? [...prev.takeover_notes]
      : [];
    if (note && String(note).trim()) {
      notes.push({
        recorded_at: now,
        summary: String(note).trim(),
        modified_files: [],
        remaining_tasks: [],
      });
    }
    return {
      ...prev,
      working_directory: workingDir,
      owner: "antigravity_takeover",
      wait_preference: "antigravity_takeover",
      scheduled_probe_at: null,
      backend_session_name:
        backendSessionName || prev.backend_session_name || "backend",
      interrupted_at: prev.interrupted_at || now,
      git_head_at_takeover: prev.git_head_at_takeover || gitSnap.head,
      git_status_at_takeover:
        prev.git_status_at_takeover && prev.git_status_at_takeover.length > 0
          ? prev.git_status_at_takeover
          : gitSnap.dirty_files,
      takeover_notes: notes.slice(-20),
    };
  });
}

function recordWaitForCodexPreference(
  workingDir,
  { scheduledProbeAt, note } = {}
) {
  const now = new Date().toISOString();
  return updateProjectHandoff(workingDir, (prev) => ({
    ...prev,
    working_directory: workingDir,
    owner: "paused_awaiting_user",
    codex_status: prev.codex_status || "quota_exhausted",
    wait_preference: "wait_for_codex_recovery",
    scheduled_probe_at:
      scheduledProbeAt ||
      prev.quota_reset_hint?.estimated_reset_at ||
      prev.scheduled_probe_at ||
      null,
    wait_note: note ? String(note).trim().slice(0, 400) : prev.wait_note || null,
    wait_chosen_at: now,
  }));
}

function markCodexOwnershipRestored(workingDir, { sessionId, sessionName } = {}) {
  const now = new Date().toISOString();
  return updateProjectHandoff(workingDir, (prev) => ({
    ...prev,
    working_directory: workingDir,
    owner: "codex",
    codex_status: "available",
    backend_session_name: sessionName || prev.backend_session_name || "backend",
    interrupted_job_id: null,
    interrupted_session_id: null,
    interrupted_sandbox: null,
    interrupted_goal: null,
    interrupted_partial_work: null,
    quota_error_message: null,
    quota_reset_hint: null,
    wait_preference: null,
    scheduled_probe_at: null,
    wait_note: null,
    wait_chosen_at: null,
    interrupted_at: null,
    git_head_at_takeover: null,
    git_status_at_takeover: [],
    takeover_notes: [],
    last_recovered_at: now,
    last_active_session_id: sessionId || prev.last_active_session_id || null,
  }));
}

function buildPausedResumeSyncBlock(workingDir, handoff) {
  if (!handoff || handoff.owner !== "paused_awaiting_user") return "";
  const lines = [
    "## Resuming From Paused Quota Checkpoint",
    "Your previous run paused mid-task due to quota exhaustion. The user waited for quota recovery without Antigravity touching your backend work.",
    "**IMPORTANT:** Verify the current files on disk before continuing, reuse all work you already completed below, and finish the remaining steps without redoing completed edits.",
  ];
  if (handoff.interrupted_goal) {
    lines.push("", `**Original Interrupted Goal:** ${handoff.interrupted_goal}`);
  }
  const pw = handoff.interrupted_partial_work;
  if (pw) {
    const deltaFiles = pw.workspace_delta?.changed_files || [];
    if (deltaFiles.length > 0) {
      lines.push(
        "",
        "### Files Already Modified/Created Before Pause",
        ...deltaFiles.slice(0, 30).map((f) => `- \`${f}\``)
      );
    }
    if (Array.isArray(pw.commands_run) && pw.commands_run.length > 0) {
      lines.push(
        "",
        "### Commands Already Run Before Pause",
        ...pw.commands_run
          .slice(-8)
          .map((c) => `- \`${c.command}\` (exit ${c.exit_code ?? "?"})`)
      );
    }
  }
  return lines.join("\n");
}

function buildTakeoverSyncBlock(workingDir, handoff) {
  if (!handoff || handoff.owner !== "antigravity_takeover") return "";
  const lines = [
    "## Takeover Sync (Changes Made by Antigravity While Your Quota Was Exhausted)",
    "Your previous Codex quota was exhausted, so Antigravity temporarily took over backend development. Your quota has now recovered and ownership is returning to you.",
    "**IMPORTANT:** Re-read any modified files from disk before making further edits so your context matches the latest code.",
  ];

  if (handoff.interrupted_goal) {
    lines.push("", `**Original Interrupted Goal:** ${handoff.interrupted_goal}`);
  }

  if (Array.isArray(handoff.takeover_notes) && handoff.takeover_notes.length > 0) {
    lines.push("", "### Work Recorded by Antigravity During Takeover");
    handoff.takeover_notes.forEach((note, idx) => {
      lines.push(`${idx + 1}. [${note.recorded_at}] ${note.summary}`);
      if (Array.isArray(note.modified_files) && note.modified_files.length > 0) {
        lines.push(
          `   - Modified files: ${note.modified_files.map((f) => `\`${f}\``).join(", ")}`
        );
      }
      if (Array.isArray(note.remaining_tasks) && note.remaining_tasks.length > 0) {
        lines.push(`   - Remaining tasks: ${note.remaining_tasks.join("; ")}`);
      }
    });
  }

  const delta = computeGitDeltaSinceTakeover(
    workingDir,
    handoff.git_head_at_takeover
  );
  if (delta.is_git_repo) {
    if (delta.diff_stat) {
      lines.push(
        "",
        `### Git Diff Summary (since ${handoff.git_head_at_takeover || "takeover"})`,
        "```text",
        delta.diff_stat.slice(0, 2000),
        "```"
      );
    }
    if (delta.dirty_files.length > 0) {
      lines.push(
        "",
        "### Current Uncommitted Files",
        ...delta.dirty_files.slice(0, 40).map((f) => `- \`${f}\``)
      );
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Error Classification (detects Codex quota / rate-limit exhaustion)
// ---------------------------------------------------------------------------

const QUOTA_PATTERNS = [
  /usage[_\s-]*limit/i,
  /rate[_\s-]*limit/i,
  /insufficient[_\s-]*quota/i,
  /\bquota\b.*(exceed|exhaust|reach|limit|depleted)/i,
  /(exceed|exhaust|reach|hit).*(limit|quota)/i,
  /\b429\b/,
  /too many requests/i,
  /weekly limit/i,
  /5[- ]?hour limit/i,
  /out of credits/i,
  /credit balance/i,
  /usage cap/i,
  /limit reached/i,
  /resets (at|in) /i,
];

const AUTH_PATTERNS = [
  /\b401\b/,
  /unauthorized/i,
  /invalid[_\s-]*api[_\s-]*key/i,
  /not logged in/i,
  /authentication failed/i,
  /token expired/i,
  /please run.*codex login/i,
];

function classifyCodexError(
  errorMsg,
  stderr,
  timedOut,
  cancelled = false,
  idleTimedOut = false
) {
  if (cancelled) return "cancelled";
  if (idleTimedOut) return "idle_timeout";
  if (timedOut) return "timeout";
  const combined = `${errorMsg || ""}\n${stderr || ""}`;
  if (QUOTA_PATTERNS.some((re) => re.test(combined))) {
    return "quota_exhausted";
  }
  if (AUTH_PATTERNS.some((re) => re.test(combined))) {
    return "auth_error";
  }
  return "cli_error";
}

// ---------------------------------------------------------------------------
// Prompt Assembly (prevents context drift across Antigravity <-> Codex)
// ---------------------------------------------------------------------------

function buildStructuredPrompt({
  goal,
  constraints,
  context_files,
  takeover_sync_block,
}) {
  const sections = [];

  if (takeover_sync_block) {
    sections.push(takeover_sync_block);
  }

  sections.push(`## Goal\n${goal.trim()}`);

  if (Array.isArray(context_files) && context_files.length > 0) {
    const fileLines = context_files
      .map((f) => String(f).trim())
      .filter(Boolean)
      .map((f) => `- \`${f}\``);
    if (fileLines.length > 0) {
      sections.push(
        `## Context Files (Read First)\nBefore acting, read these files to align with project conventions, API contracts, and current design:\n${fileLines.join("\n")}`
      );
    }
  }

  if (constraints && String(constraints).trim()) {
    sections.push(
      `## Constraints, Boundaries & Rejected Approaches\n${String(constraints).trim()}`
    );
  }

  sections.push(
    [
      "## Output Format",
      "You are collaborating with Antigravity (which owns product requirements and frontend design, while you own backend development and code review). Keep your final response concise and actionable:",
      "1. Summary of findings or changes made",
      "2. Files inspected or modified (with paths)",
      "3. Verification run (tests/checks) and results, if applicable",
      "4. Remaining tasks, risks, or API contract updates Antigravity needs to know",
    ].join("\n")
  );

  return sections.join("\n\n");
}

// ---------------------------------------------------------------------------
// Timeout & Wait Helpers
// ---------------------------------------------------------------------------

function clampIdleTimeoutSeconds(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_IDLE_TIMEOUT_SECONDS;
  return Math.min(
    Math.max(Math.floor(num), MIN_IDLE_TIMEOUT_SECONDS),
    MAX_IDLE_TIMEOUT_SECONDS
  );
}

function clampMaxTimeoutSeconds(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_TIMEOUT_SECONDS;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(Math.max(Math.floor(num), 10), HARD_MAX_TIMEOUT_SECONDS);
}

function resolveMaxTimeoutArg(args) {
  if (args.max_timeout_seconds !== undefined && args.max_timeout_seconds !== null) {
    return clampMaxTimeoutSeconds(args.max_timeout_seconds);
  }
  if (args.timeout_seconds !== undefined && args.timeout_seconds !== null) {
    return clampMaxTimeoutSeconds(args.timeout_seconds);
  }
  return DEFAULT_MAX_TIMEOUT_SECONDS;
}

function clampWaitSeconds(value, defaultVal = DEFAULT_WAIT_SECONDS) {
  if (value === undefined || value === null) return defaultVal;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return defaultVal;
  return Math.min(Math.floor(num), MAX_WAIT_SECONDS);
}

function extractCurrentActivity(evt) {
  if (!evt || typeof evt !== "object") return null;
  if (evt.type === "thread.started") return "session started";
  if (evt.type === "turn.started") return "reasoning / planning";
  if (evt.type === "turn.completed") return "finalizing turn";
  if ((evt.type === "item.started" || evt.type === "item.completed") && evt.item) {
    const item = evt.item;
    const isStart = evt.type === "item.started";
    if (item.type === "command_execution") {
      const cmd = String(item.command || "").replace(/\s+/g, " ").trim().slice(0, 100);
      return isStart ? `running cmd: ${cmd}` : `finished cmd: ${cmd}`;
    }
    if (item.type === "file_change") {
      const paths = Array.isArray(item.changes)
        ? item.changes.map((c) => c.path || c.kind).filter(Boolean).slice(0, 3).join(", ")
        : item.path || "";
      return isStart ? `editing: ${paths}` : `edited: ${paths}`;
    }
    if (item.type === "agent_message") {
      return isStart ? "writing response" : "posted status message";
    }
    if (item.type === "reasoning") {
      return "reasoning";
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Live JSONL Event Summarizer (for real-time job progress visibility)
// ---------------------------------------------------------------------------

function summarizeCodexEvent(evt) {
  if (!evt || typeof evt !== "object") return null;
  const ts = new Date().toISOString().slice(11, 19);
  if (evt.type === "thread.started" && evt.thread_id) {
    return `[${ts}] thread.started (${evt.thread_id})`;
  }
  if (evt.type === "turn.started") {
    return `[${ts}] turn.started`;
  }
  if (evt.type === "turn.completed") {
    return `[${ts}] turn.completed`;
  }
  if (evt.type === "error" || evt.type === "turn.failed") {
    const msg = evt.message || evt.error?.message || "unknown error";
    return `[${ts}] error: ${String(msg).slice(0, 160)}`;
  }
  if ((evt.type === "item.started" || evt.type === "item.completed") && evt.item) {
    const item = evt.item;
    const phase = evt.type === "item.started" ? "start" : "done";
    if (item.type === "command_execution") {
      const cmd = String(item.command || "").replace(/\s+/g, " ").trim().slice(0, 140);
      const exitPart =
        phase === "done" && item.exit_code !== undefined
          ? ` (exit ${item.exit_code})`
          : "";
      return `[${ts}] cmd(${phase}): ${cmd}${exitPart}`;
    }
    if (item.type === "file_change") {
      const changes = Array.isArray(item.changes)
        ? item.changes.map((c) => c.path || c.kind).filter(Boolean).slice(0, 4).join(", ")
        : item.path || "";
      return `[${ts}] file_change(${phase}): ${String(changes).slice(0, 140)}`;
    }
    if (item.type === "agent_message" && phase === "done" && typeof item.text === "string") {
      return `[${ts}] message: ${item.text.replace(/\s+/g, " ").trim().slice(0, 140)}`;
    }
    if (item.type === "reasoning" && phase === "done" && typeof item.text === "string") {
      return `[${ts}] reasoning: ${item.text.replace(/\s+/g, " ").trim().slice(0, 120)}`;
    }
    if (item.type === "mcp_tool_call") {
      return `[${ts}] tool(${phase}): ${item.tool || item.name || "mcp"}`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Background Job Store & Lifecycle Manager (eliminates 3-minute MCP timeout)
// ---------------------------------------------------------------------------

/** @type {Map<string, any>} */
const activeJobs = new Map();

function jobFilePath(jobId) {
  const safeId = String(jobId).replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) throw new Error("Invalid job_id.");
  return path.join(JOBS_DIR, `${safeId}.json`);
}

function pruneOldJobFiles() {
  try {
    if (!fs.existsSync(JOBS_DIR)) return;
    const entries = fs
      .readdirSync(JOBS_DIR)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const full = path.join(JOBS_DIR, name);
        try {
          return { full, mtime: fs.statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);

    for (const stale of entries.slice(MAX_PERSISTED_JOBS)) {
      try {
        fs.unlinkSync(stale.full);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function serializeJobSnapshot(job) {
  const now = Date.now();
  const processAlive = Boolean(
    job.status === "running" &&
      job.child &&
      job.child.exitCode === null &&
      !job.child.killed
  );
  return {
    job_id: job.jobId,
    status: job.status,
    process_alive: processAlive,
    action: job.action,
    working_directory: job.workingDir,
    sandbox: job.sandbox || null,
    session_name: job.sessionName || null,
    session_id: job.sessionId || null,
    worktree: Boolean(job.worktree),
    goal_preview: job.goalPreview || "",
    started_at: new Date(job.startTime).toISOString(),
    finished_at: job.finishedAt ? new Date(job.finishedAt).toISOString() : null,
    elapsed_ms: (job.finishedAt || now) - job.startTime,
    last_activity_at: new Date(job.lastActivityAt).toISOString(),
    last_activity_ago_ms: Math.max(0, (job.finishedAt || now) - job.lastActivityAt),
    event_count: job.eventCount,
    current_activity: job.currentActivity || null,
    idle_timeout_seconds: job.idleTimeoutSeconds,
    max_timeout_seconds: job.maxTimeoutSeconds,
    recent_events: [...job.recentEvents],
    extra_meta: job.extraMeta || {},
    final_tool_response: job.finalToolResponse || null,
  };
}

function persistJob(job) {
  try {
    fs.mkdirSync(JOBS_DIR, { recursive: true });
    saveJsonStore(jobFilePath(job.jobId), serializeJobSnapshot(job));
    pruneOldJobFiles();
  } catch (err) {
    logErr(`Failed to persist job ${job.jobId}:`, err.message);
  }
}

function loadPersistedJob(jobId) {
  const file = jobFilePath(jobId);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function listAllJobs(filterDir = "") {
  const byId = new Map();

  try {
    if (fs.existsSync(JOBS_DIR)) {
      for (const name of fs.readdirSync(JOBS_DIR)) {
        if (!name.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(
            fs.readFileSync(path.join(JOBS_DIR, name), "utf8")
          );
          if (parsed?.job_id) byId.set(parsed.job_id, parsed);
        } catch {
          // ignore corrupted entry
        }
      }
    }
  } catch {
    // ignore
  }

  for (const job of activeJobs.values()) {
    byId.set(job.jobId, serializeJobSnapshot(job));
  }

  return Array.from(byId.values())
    .filter((item) => !filterDir || item.working_directory === filterDir)
    .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))
    .slice(0, 30)
    .map((item) => ({
      job_id: item.job_id,
      status: item.status,
      process_alive: Boolean(item.process_alive && item.status === "running"),
      action: item.action,
      working_directory: item.working_directory,
      session_name: item.session_name,
      session_id: item.session_id,
      goal_preview: item.goal_preview,
      started_at: item.started_at,
      finished_at: item.finished_at,
      elapsed_ms: item.elapsed_ms,
      last_activity_ago_ms: item.last_activity_ago_ms ?? null,
      event_count: item.event_count ?? 0,
      current_activity: item.current_activity || null,
      last_event:
        Array.isArray(item.recent_events) && item.recent_events.length > 0
          ? item.recent_events[item.recent_events.length - 1]
          : null,
    }));
}

function formatRunningJobResponse(job, waitedSeconds) {
  const snap = serializeJobSnapshot(job);
  const meta = {
    status: "running",
    process_alive: snap.process_alive,
    job_id: snap.job_id,
    action: snap.action,
    session_id: snap.session_id,
    session_name: snap.session_name,
    working_directory: snap.working_directory,
    sandbox: snap.sandbox,
    worktree: snap.worktree,
    elapsed_ms: snap.elapsed_ms,
    last_activity_at: snap.last_activity_at,
    last_activity_ago_ms: snap.last_activity_ago_ms,
    event_count: snap.event_count,
    current_activity: snap.current_activity,
    idle_timeout_seconds: snap.idle_timeout_seconds,
    max_timeout_seconds: snap.max_timeout_seconds,
    waited_seconds: waitedSeconds,
    ...(snap.extra_meta || {}),
    recommended_next_step: `Codex is actively running in the background (last activity ${Math.round(snap.last_activity_ago_ms / 1000)}s ago; idle watchdog ${snap.idle_timeout_seconds}s). Call codex_job(action='wait', job_id='${snap.job_id}', wait_seconds=${DEFAULT_WAIT_SECONDS}) to wait for completion, or do independent frontend work first and poll later.`,
  };

  const parts = ["```json", JSON.stringify(meta, null, 2), "```"];
  if (snap.recent_events.length > 0) {
    parts.push(
      "",
      "### Live Codex Progress (Recent Events)",
      "```text",
      snap.recent_events.join("\n"),
      "```"
    );
  } else {
    parts.push(
      "",
      "Codex process started and is currently reasoning/reading files."
    );
  }

  return {
    content: [{ type: "text", text: parts.join("\n") }],
    isError: false,
  };
}

function formatPartialWorkMarkdown(partialWork) {
  if (!partialWork || typeof partialWork !== "object") return "";
  const lines = [];
  const delta = partialWork.workspace_delta;
  if (delta && Array.isArray(delta.changed_files) && delta.changed_files.length > 0) {
    lines.push(
      "**Files Modified/Created by This Job (Isolated From Pre-Existing Dirty Files):**",
      ...delta.changed_files.map((f) => `- \`${f}\``)
    );
  } else if (
    Array.isArray(partialWork.edited_files) &&
    partialWork.edited_files.length > 0
  ) {
    lines.push(
      "**Files Edited by Codex (`file_change` events):**",
      ...partialWork.edited_files.map(
        (e) => `- \`${e.path}\`${e.kind ? ` (${e.kind})` : ""}`
      )
    );
  }

  if (delta?.diff_stat) {
    lines.push("", "**Scoped Diff Stat (This Job Only):**", "```text", delta.diff_stat, "```");
  }

  if (Array.isArray(partialWork.commands_run) && partialWork.commands_run.length > 0) {
    lines.push(
      "",
      "**Commands / Checks Executed Before Interruption:**",
      ...partialWork.commands_run.slice(-12).map((c) => {
        const exitTag =
          c.exit_code !== undefined && c.exit_code !== null
            ? `exit ${c.exit_code}`
            : "in-progress";
        const preview = c.output_preview ? ` — ${c.output_preview}` : "";
        return `- \`${c.command}\` (${exitTag})${preview}`;
      })
    );
  }

  if (
    Array.isArray(partialWork.interim_messages) &&
    partialWork.interim_messages.length > 0
  ) {
    lines.push(
      "",
      "**Codex Interim Progress Notes:**",
      ...partialWork.interim_messages.map((m, i) => `${i + 1}. ${m}`)
    );
  }

  if (
    Array.isArray(partialWork.active_worktrees) &&
    partialWork.active_worktrees.length > 0
  ) {
    lines.push(
      "",
      "**Active Git Worktrees (Check Isolated Worktree for Unmerged Edits):**",
      ...partialWork.active_worktrees.map((w) => `- \`${w}\``)
    );
  }

  if (lines.length === 0) return "";
  return ["### Partial Work Completed Before Interruption", ...lines].join("\n");
}

function formatToolResponse({
  action,
  workingDir,
  sandbox,
  sessionName,
  worktree,
  result,
  extraMeta,
  jobId,
  handoffAction,
  quotaResetHint,
}) {
  const effectiveHandoffAction =
    handoffAction !== undefined
      ? handoffAction
      : !result.ok && result.errorType === "quota_exhausted"
        ? "AWAIT_USER_DECISION"
        : null;
  const effectiveResetHint =
    quotaResetHint || (!result.ok ? result.quotaResetHint || null : null);

  const meta = {
    status: result.ok ? "ok" : "error",
    completion_reason:
      result.completionReason ||
      (result.ok ? "completed" : result.errorType || "cli_error"),
    error_type: result.ok ? null : result.errorType || "cli_error",
    handoff_action: effectiveHandoffAction,
    job_id: jobId || null,
    action,
    session_id: result.sessionId || null,
    session_name: sessionName || null,
    working_directory: workingDir,
    sandbox: sandbox || null,
    worktree: Boolean(worktree),
    duration_ms: result.durationMs,
    usage: result.usage || null,
    ...(!result.ok && effectiveResetHint
      ? { quota_reset_hint: effectiveResetHint }
      : {}),
    ...(!result.ok && result.partialWork
      ? { partial_work: result.partialWork }
      : {}),
    ...(extraMeta || {}),
  };

  const parts = ["```json", JSON.stringify(meta, null, 2), "```"];

  if (result.response) {
    parts.push("", result.response);
  }
  if (!result.ok) {
    parts.push("", `**Error (${meta.error_type}):** ${result.error}`);

    const partialMd = formatPartialWorkMarkdown(result.partialWork);
    if (partialMd) {
      parts.push("", partialMd);
    }

    if (meta.handoff_action === "AWAIT_USER_DECISION") {
      const resetNote = effectiveResetHint?.parsed
        ? `Estimated quota reset: \`${effectiveResetHint.estimated_reset_at}\` (~${Math.round(effectiveResetHint.wait_seconds / 60)} min; recommended auto-probe after ${effectiveResetHint.recommended_probe_after_seconds}s).`
        : `No exact reset timestamp reported by Codex (recommended periodic auto-probe every ${Math.round((effectiveResetHint?.recommended_poll_interval_seconds || DEFAULT_POLL_INTERVAL_SECONDS) / 60)} min, up to ${effectiveResetHint?.max_auto_probes || DEFAULT_MAX_AUTO_PROBES} probes).`;
      parts.push(
        "",
        `**Handoff Notice (PAUSED — AWAIT USER DECISION):** Codex quota is exhausted. Project handoff state is now \`paused_awaiting_user\` and all partial work above is frozen on disk (including \`session_id\`).`,
        resetNote,
        "**Action for Antigravity:** Do NOT modify backend files yet. Summarize what Codex already completed above and ask the user to choose:",
        "- **Option A (Wait & Auto-Resume):** Call `codex_handoff(action='choose_wait')` and schedule an automatic recovery probe (`codex_health(probe=true)`). Once recovered, call `codex_run` to automatically resume this exact paused Codex session without losing progress.",
        "- **Option B (Antigravity Takeover):** Call `codex_handoff(action='confirm_takeover')`, inspect the `partial_work` / `workspace_delta` above, continue directly from Codex's breakpoint without redoing completed edits, and log completion via `codex_handoff(action='record_takeover')`."
      );
    } else if (meta.handoff_action === "ANTIGRAVITY_TAKEOVER") {
      parts.push(
        "",
        "**Handoff Notice:** Codex quota is exhausted and project remains in `antigravity_takeover`. Continue directly from the `partial_work` checkpoint above and record progress via `codex_handoff(action='record_takeover')`."
      );
    }
    if (result.stderr && !result.error.includes(result.stderr)) {
      parts.push(
        "",
        `**Stderr:**\n\`\`\`\n${result.stderr.slice(0, 2000)}\n\`\`\``
      );
    }
  }

  return {
    content: [{ type: "text", text: parts.join("\n") }],
    isError: !result.ok,
  };
}

function startCodexJob({
  action,
  args,
  cwd,
  prompt,
  idleTimeoutSeconds,
  maxTimeoutSeconds,
  sandbox,
  sessionName,
  worktree,
  goalPreview,
  extraMeta,
  skipWorkspaceBaseline = false,
  onComplete,
}) {
  const codexBin = resolveCodexBin();
  const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  const outFile = path.join(
    os.tmpdir(),
    `codex-mcp-last-${process.pid}-${jobId}.txt`
  );
  const fullArgs = [...args, "-o", outFile];
  if (prompt !== null && prompt !== undefined) {
    fullArgs.push("-");
  }

  const workspaceBaseline = skipWorkspaceBaseline
    ? null
    : captureWorkspaceBaseline(cwd);
  const effectiveIdleSeconds = clampIdleTimeoutSeconds(idleTimeoutSeconds);
  const effectiveMaxSeconds = clampMaxTimeoutSeconds(maxTimeoutSeconds);
  const startTime = Date.now();
  const child = spawn(codexBin, fullArgs, {
    cwd,
    env: {
      ...process.env,
      NO_COLOR: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const job = {
    jobId,
    action,
    workingDir: cwd,
    sandbox: sandbox || null,
    sessionName: sessionName || null,
    sessionId: null,
    worktree: Boolean(worktree),
    goalPreview: String(goalPreview || "").slice(0, 240),
    extraMeta: extraMeta || {},
    status: "running",
    startTime,
    finishedAt: null,
    lastActivityAt: startTime,
    eventCount: 0,
    currentActivity: "starting Codex process",
    idleTimeoutSeconds: effectiveIdleSeconds,
    maxTimeoutSeconds: effectiveMaxSeconds,
    recentEvents: [],
    child,
    cancelled: false,
    finalToolResponse: null,
    donePromise: null,
    cancel: null,
  };

  let stdoutBuf = "";
  let stderrBuf = "";
  let lastAgentMessage = "";
  let usage = null;
  const errors = [];
  const editedFilesMap = new Map();
  const commandsRun = [];
  const interimMessages = [];
  let turnCompleted = false;
  let turnFailed = false;
  let timedOut = false;
  let idleTimedOut = false;
  let idleTimer = null;
  let hardTimer = null;
  let killTimer = null;
  let settled = false;

  const recordEditedFile = (rawPath, kind = "edit") => {
    const rel = normalizeRelativePath(cwd, rawPath);
    if (!rel) return;
    if (!editedFilesMap.has(rel) && editedFilesMap.size >= MAX_EDITED_FILES) {
      return;
    }
    editedFilesMap.set(rel, { path: rel, kind: kind || "edit" });
  };

  const recordCommandCompleted = (item) => {
    const cmd = String(item.command || "").replace(/\s+/g, " ").trim().slice(0, 180);
    if (!cmd) return;
    const rawOut =
      typeof item.aggregated_output === "string"
        ? item.aggregated_output
        : typeof item.output === "string"
          ? item.output
          : "";
    const trimmedOut = rawOut.replace(/\s+/g, " ").trim();
    const preview =
      trimmedOut.length > 200 ? `...${trimmedOut.slice(-200)}` : trimmedOut;
    commandsRun.push({
      command: cmd,
      exit_code: item.exit_code ?? null,
      ...(preview ? { output_preview: preview } : {}),
    });
    if (commandsRun.length > MAX_COMMANDS_RUN) {
      commandsRun.shift();
    }
  };

  const recordInterimMessage = (text) => {
    const clean = String(text || "").trim();
    if (!clean) return;
    const clipped =
      clean.length > 800 ? `${clean.slice(0, 800)}...` : clean;
    interimMessages.push(clipped);
    if (interimMessages.length > MAX_INTERIM_MESSAGES) {
      interimMessages.shift();
    }
  };

  const buildPartialWork = () => {
    const editedFiles = Array.from(editedFilesMap.values());
    const workspaceDelta = workspaceBaseline
      ? computeWorkspaceDelta(cwd, workspaceBaseline, editedFiles)
      : {
          is_git_repo: false,
          changed_files: editedFiles.map((e) => e.path),
          new_untracked_files: [],
          diff_stat: "",
        };
    let activeWorktrees = [];
    if (worktree) {
      const wtOut = runGitSafe(cwd, ["worktree", "list", "--porcelain"]);
      if (wtOut) {
        activeWorktrees = wtOut
          .split("\n")
          .filter((l) => l.startsWith("worktree "))
          .map((l) => l.slice("worktree ".length).trim())
          .filter(Boolean)
          .slice(0, 10);
      }
    }
    return {
      edited_files: editedFiles,
      commands_run: [...commandsRun],
      interim_messages: [...interimMessages],
      recent_events: [...job.recentEvents],
      workspace_delta: workspaceDelta,
      ...(activeWorktrees.length > 0 ? { active_worktrees: activeWorktrees } : {}),
    };
  };

  const pushEvent = (line) => {
    if (!line) return;
    job.recentEvents.push(line);
    if (job.recentEvents.length > MAX_RECENT_EVENTS) {
      job.recentEvents.shift();
    }
  };

  const terminateChild = () => {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    if (!killTimer) {
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 3000);
    }
  };

  const resetIdleWatchdog = () => {
    if (settled) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (settled) return;
      idleTimedOut = true;
      job.currentActivity = `idle timeout (${effectiveIdleSeconds}s with no activity)`;
      pushEvent(
        `[${new Date().toISOString().slice(11, 19)}] idle timeout: no activity for ${effectiveIdleSeconds}s`
      );
      terminateChild();
    }, effectiveIdleSeconds * 1000);
  };

  const touchActivity = (activityLabel = null) => {
    job.lastActivityAt = Date.now();
    job.eventCount += 1;
    if (activityLabel) {
      job.currentActivity = activityLabel;
    }
    resetIdleWatchdog();
  };

  job.cancel = () => {
    if (job.status !== "running") return false;
    job.cancelled = true;
    job.currentActivity = "cancelled by caller";
    pushEvent(`[${new Date().toISOString().slice(11, 19)}] cancelled by caller`);
    terminateChild();
    return true;
  };

  // Start dynamic idle watchdog (resets on every stdout/stderr/JSONL pulse)
  resetIdleWatchdog();

  // Optional hard wall-clock ceiling (only active if caller explicitly sets > 0)
  if (effectiveMaxSeconds > 0) {
    hardTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      job.currentActivity = `hard timeout (${effectiveMaxSeconds}s)`;
      pushEvent(
        `[${new Date().toISOString().slice(11, 19)}] reached max_timeout_seconds (${effectiveMaxSeconds}s)`
      );
      terminateChild();
    }, effectiveMaxSeconds * 1000);
  }

  const rlOut = readline.createInterface({ input: child.stdout });
  rlOut.on("line", (line) => {
    stdoutBuf += `${line}\n`;
    const trimmed = line.trim();
    if (!trimmed) return;
    if (!trimmed.startsWith("{")) {
      touchActivity();
      return;
    }
    try {
      const evt = JSON.parse(trimmed);
      if (evt.type === "thread.started" && evt.thread_id) {
        job.sessionId = evt.thread_id;
      } else if (evt.type === "item.completed" && evt.item) {
        if (
          evt.item.type === "agent_message" &&
          typeof evt.item.text === "string"
        ) {
          lastAgentMessage = evt.item.text;
          recordInterimMessage(evt.item.text);
        } else if (evt.item.type === "command_execution") {
          recordCommandCompleted(evt.item);
        } else if (evt.item.type === "file_change") {
          if (Array.isArray(evt.item.changes)) {
            for (const change of evt.item.changes) {
              if (change?.path) recordEditedFile(change.path, change.kind || "edit");
            }
          } else if (evt.item.path) {
            recordEditedFile(evt.item.path, evt.item.kind || "edit");
          }
        }
      } else if (evt.type === "item.started" && evt.item?.type === "file_change") {
        if (Array.isArray(evt.item.changes)) {
          for (const change of evt.item.changes) {
            if (change?.path) recordEditedFile(change.path, change.kind || "edit");
          }
        } else if (evt.item.path) {
          recordEditedFile(evt.item.path, evt.item.kind || "edit");
        }
      } else if (evt.type === "turn.completed") {
        turnCompleted = true;
        if (evt.usage) usage = evt.usage;
      } else if (evt.type === "error" || evt.type === "turn.failed") {
        if (evt.type === "turn.failed") turnFailed = true;
        const msg = evt.message || evt.error?.message || JSON.stringify(evt);
        errors.push(msg);
      }
      touchActivity(extractCurrentActivity(evt));
      const summary = summarizeCodexEvent(evt);
      if (summary) pushEvent(summary);
    } catch {
      touchActivity();
    }
  });

  child.stderr.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8");
    touchActivity();
  });

  job.donePromise = new Promise((resolve) => {
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (killTimer) clearTimeout(killTimer);
      rlOut.close();

      job.finishedAt = Date.now();
      job.sessionId = result.sessionId || job.sessionId;
      job.status = job.cancelled
        ? "cancelled"
        : result.ok
          ? "completed"
          : "failed";
      job.currentActivity = job.status;

      let formatted;
      try {
        formatted = onComplete
          ? onComplete(result, job)
          : formatToolResponse({
              action: job.action,
              workingDir: job.workingDir,
              sandbox: job.sandbox,
              sessionName: job.sessionName,
              worktree: job.worktree,
              result,
              extraMeta: job.extraMeta,
              jobId: job.jobId,
            });
      } catch (err) {
        formatted = {
          content: [
            {
              type: "text",
              text: `Job post-processing error (${job.jobId}): ${err.message}`,
            },
          ],
          isError: true,
        };
      }

      job.finalToolResponse = formatted;
      persistJob(job);
      activeJobs.delete(job.jobId);
      resolve(formatted);
    };

    child.on("error", (err) => {
      try {
        fs.unlinkSync(outFile);
      } catch {
        // ignore
      }
      finish({
        ok: false,
        exitCode: -1,
        timedOut: false,
        idleTimedOut: false,
        cancelled: job.cancelled,
        durationMs: Date.now() - startTime,
        codexBin,
        sessionId: job.sessionId,
        response: "",
        usage: null,
        error: `Failed to spawn Codex binary (${codexBin}): ${err.message}`,
        errorType: "cli_error",
        stderr: stderrBuf.trim(),
      });
    });

    child.on("close", (code, signal) => {
      let fileMessage = "";
      try {
        if (fs.existsSync(outFile)) {
          fileMessage = fs.readFileSync(outFile, "utf8").trim();
          fs.unlinkSync(outFile);
        }
      } catch {
        // ignore cleanup errors
      }

      const finalResponse =
        fileMessage || lastAgentMessage || (code === 0 ? stdoutBuf.trim() : "");

      const ok =
        !timedOut &&
        !idleTimedOut &&
        !job.cancelled &&
        !turnFailed &&
        code === 0 &&
        !signal;
      let errorMsg = "";
      if (job.cancelled) {
        errorMsg = "Codex job was cancelled.";
      } else if (idleTimedOut) {
        errorMsg = `Codex produced no output or progress for ${effectiveIdleSeconds}s (idle timeout).`;
      } else if (timedOut) {
        errorMsg = `Codex reached max_timeout_seconds (${effectiveMaxSeconds}s).`;
      } else if (turnFailed) {
        errorMsg =
          errors.join("; ") ||
          stderrBuf.trim() ||
          "Codex reported turn.failed before completing.";
      } else if (signal) {
        errorMsg = `Codex process terminated by signal ${signal}.`;
      } else if (code !== 0) {
        errorMsg =
          errors.join("; ") ||
          stderrBuf.trim() ||
          `Codex exited with code ${code}.`;
      }

      const errorType = ok
        ? null
        : classifyCodexError(
            errorMsg,
            stderrBuf,
            timedOut,
            job.cancelled,
            idleTimedOut
          );

      const completionReason = ok
        ? "completed"
        : job.cancelled
          ? "cancelled"
          : idleTimedOut
            ? "idle_timeout"
            : timedOut
              ? "timeout"
              : errorType === "quota_exhausted"
                ? "quota_exhausted"
                : errorType === "auth_error"
                  ? "auth_error"
                  : turnFailed
                    ? "turn_failed"
                    : signal
                      ? "terminated_by_signal"
                      : "cli_error";

      finish({
        ok,
        exitCode: code,
        signal: signal || null,
        turnCompleted,
        turnFailed,
        completionReason,
        timedOut,
        idleTimedOut,
        cancelled: job.cancelled,
        durationMs: Date.now() - startTime,
        codexBin,
        sessionId: job.sessionId,
        response: finalResponse,
        usage,
        error: errorMsg,
        errorType,
        stderr: stderrBuf.trim(),
        partialWork: ok ? null : buildPartialWork(),
        quotaResetHint:
          !ok && errorType === "quota_exhausted"
            ? parseQuotaResetHint(errorMsg, stderrBuf)
            : null,
      });
    });
  });

  activeJobs.set(jobId, job);
  persistJob(job);

  if (prompt !== null && prompt !== undefined) {
    child.stdin.write(prompt);
  }
  child.stdin.end();

  return job;
}

async function waitForJobOrPromote(job, waitSeconds) {
  const effectiveWait = clampWaitSeconds(waitSeconds);
  if (effectiveWait === 0) {
    return job.finalToolResponse || formatRunningJobResponse(job, 0);
  }

  let waitTimer = null;
  const raceResult = await Promise.race([
    job.donePromise.then((res) => ({ done: true, res })),
    new Promise((resolve) => {
      waitTimer = setTimeout(
        () => resolve({ done: false }),
        effectiveWait * 1000
      );
    }),
  ]);
  if (waitTimer) clearTimeout(waitTimer);

  if (raceResult.done) {
    return raceResult.res;
  }
  // Persist fresh progress snapshot when promoting/returning running status
  persistJob(job);
  return formatRunningJobResponse(job, effectiveWait);
}

// Synchronous helper retained for lightweight `codex_health` probe (<= 120s)
function runCodexProcessSyncProbe({ args, cwd, prompt, timeoutSeconds }) {
  return new Promise((resolve) => {
    const job = startCodexJob({
      action: "codex_health_probe",
      args,
      cwd,
      prompt,
      idleTimeoutSeconds: timeoutSeconds,
      maxTimeoutSeconds: timeoutSeconds,
      sandbox: "read-only",
      goalPreview: "Health probe",
      skipWorkspaceBaseline: true,
      onComplete: (result) => {
        resolve(result);
        return { content: [], isError: !result.ok };
      },
    });
    // Don't clutter persisted job history with ephemeral health probes
    activeJobs.delete(job.jobId);
    try {
      fs.unlinkSync(jobFilePath(job.jobId));
    } catch {
      // ignore
    }
    job.donePromise.then(() => {
      try {
        fs.unlinkSync(jobFilePath(job.jobId));
      } catch {
        // ignore
      }
    });
  });
}

// ---------------------------------------------------------------------------
// MCP Tool Definitions
// ---------------------------------------------------------------------------

const WAIT_SECONDS_PROP = {
  type: "number",
  default: DEFAULT_WAIT_SECONDS,
  description: `Max seconds to wait synchronously before returning a background job_id (0-${MAX_WAIT_SECONDS}, default ${DEFAULT_WAIT_SECONDS}). Keeps every MCP call safely below the 180s MCP timeout ceiling. Set 0 for instant fire-and-forget async dispatch; if still running after wait_seconds, call codex_job(action='wait', job_id=...) to collect the result.`,
};

const IDLE_TIMEOUT_PROP = {
  type: "number",
  default: DEFAULT_IDLE_TIMEOUT_SECONDS,
  description: `Dynamic activity watchdog timeout in seconds (10-${MAX_IDLE_TIMEOUT_SECONDS}, default ${DEFAULT_IDLE_TIMEOUT_SECONDS}). Resets automatically on every Codex event/command/output; Codex is ONLY terminated if it produces zero activity for this entire duration.`,
};

const MAX_TIMEOUT_PROP = {
  type: "number",
  default: DEFAULT_MAX_TIMEOUT_SECONDS,
  description: `Optional hard total wall-clock ceiling in seconds (0 = unlimited while Codex stays active, default 0; max ${HARD_MAX_TIMEOUT_SECONDS}).`,
};

const TOOLS = [
  {
    name: "codex_run",
    description:
      "Run local OpenAI Codex on a focused backend/review task in a clean, isolated context window (default) or resume a named/existing session. Automatically promotes long-running tasks (> wait_seconds, default 120s) to a background job and returns `status: 'running'` + `job_id` + live progress so you NEVER hit the 180s MCP timeout wall (use `codex_job(action='wait', job_id=...)` to collect the result, or pass `wait_seconds: 0` to work on frontend in parallel). Automatically handles `antigravity_takeover` sync on return and marks takeover on `quota_exhausted`.",
    inputSchema: {
      type: "object",
      properties: {
        working_directory: {
          type: "string",
          description: "Absolute path to the target project/workspace root.",
        },
        goal: {
          type: "string",
          description:
            "Clear task objective, scope, and acceptance criteria for Codex.",
        },
        constraints: {
          type: "string",
          description:
            "Hard constraints, files not to touch, coding conventions, or already-rejected approaches to prevent context drift.",
        },
        context_files: {
          type: "array",
          items: { type: "string" },
          description:
            "List of key file paths (API specs, schemas, types, docs, relevant backend files) Codex should read first.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write"],
          default: "read-only",
          description:
            "Sandbox mode. Use 'read-only' for analysis/review/planning, 'workspace-write' when Codex should implement or modify backend code.",
        },
        worktree: {
          type: "boolean",
          default: false,
          description:
            "When true, runs Codex in a managed isolated Git worktree (--worktree) to prevent file conflicts with concurrent frontend/spec edits.",
        },
        session_id: {
          type: "string",
          description:
            "Optional existing Codex session UUID to resume instead of starting a new clean thread.",
        },
        session_name: {
          type: "string",
          description:
            "Optional named session slot scoped to working_directory (e.g. 'backend'). Automatically resumes if already created, or creates and saves a new thread.",
        },
        reset_session: {
          type: "boolean",
          default: false,
          description:
            "When true with session_name, discards any previous thread in that slot and starts a fresh clean session.",
        },
        include_takeover_context: {
          type: "boolean",
          default: true,
          description:
            "When true (default) and the project is returning from `antigravity_takeover`, automatically prepends Antigravity's takeover notes and git diff summary and starts a fresh thread to avoid stale Codex memory.",
        },
        model: {
          type: "string",
          description:
            "Optional Codex model override (defaults to CODEX_DEFAULT_MODEL or ~/.codex/config.toml).",
        },
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
          description:
            "Optional reasoning effort override (defaults to CODEX_DEFAULT_REASONING_EFFORT or ~/.codex/config.toml).",
        },
        wait_seconds: WAIT_SECONDS_PROP,
        idle_timeout_seconds: IDLE_TIMEOUT_PROP,
        max_timeout_seconds: MAX_TIMEOUT_PROP,
        timeout_seconds: {
          type: "number",
          description:
            "Deprecated alias for optional max_timeout_seconds (omit or set 0 for unlimited wall time while Codex stays active).",
        },
      },
      required: ["working_directory", "goal"],
    },
  },
  {
    name: "codex_resume",
    description:
      "Continue an existing Codex session by session_id or (working_directory + session_name) to follow up within the same backend sub-task context. Supports bounded wait (`wait_seconds`) with automatic background job promotion.",
    inputSchema: {
      type: "object",
      properties: {
        working_directory: {
          type: "string",
          description: "Absolute path to the target project/workspace root.",
        },
        session_id: {
          type: "string",
          description:
            "Existing Codex session UUID returned by a previous tool call (optional if session_name is provided).",
        },
        session_name: {
          type: "string",
          description:
            "Named session slot previously used in this working_directory (used if session_id is omitted).",
        },
        prompt: {
          type: "string",
          description:
            "Follow-up instructions or questions. Mention any files Antigravity modified since the last turn so Codex re-reads them.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write"],
          description:
            "Optional sandbox override for this turn via -c sandbox_mode=...",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
          description: "Optional reasoning effort override.",
        },
        wait_seconds: WAIT_SECONDS_PROP,
        idle_timeout_seconds: IDLE_TIMEOUT_PROP,
        max_timeout_seconds: MAX_TIMEOUT_PROP,
        timeout_seconds: {
          type: "number",
          description:
            "Deprecated alias for optional max_timeout_seconds (omit or set 0 for unlimited wall time while Codex stays active).",
        },
      },
      required: ["working_directory", "prompt"],
    },
  },
  {
    name: "codex_fork",
    description:
      "Fork an existing Codex session into a brand-new independent session to explore an alternative backend design or hypothesis without mutating the original thread. Supports bounded wait (`wait_seconds`) with automatic background job promotion.",
    inputSchema: {
      type: "object",
      properties: {
        working_directory: {
          type: "string",
          description: "Absolute path to the target project/workspace root.",
        },
        session_id: {
          type: "string",
          description:
            "Source Codex session UUID to fork (optional if source_session_name is provided).",
        },
        source_session_name: {
          type: "string",
          description:
            "Named session slot to fork from (used if session_id is omitted).",
        },
        new_session_name: {
          type: "string",
          description: "Optional new slot name to store the forked session under.",
        },
        prompt: {
          type: "string",
          description: "Instructions for the forked branch.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write"],
          default: "read-only",
          description: "Sandbox mode for the forked turn.",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
          description: "Optional reasoning effort override.",
        },
        wait_seconds: WAIT_SECONDS_PROP,
        idle_timeout_seconds: IDLE_TIMEOUT_PROP,
        max_timeout_seconds: MAX_TIMEOUT_PROP,
        timeout_seconds: {
          type: "number",
          description:
            "Deprecated alias for optional max_timeout_seconds (omit or set 0 for unlimited wall time while Codex stays active).",
        },
      },
      required: ["working_directory", "prompt"],
    },
  },
  {
    name: "codex_review",
    description:
      "Run a clean, read-only second-opinion code review using Codex's native `codex exec review`. Supports bounded wait (`wait_seconds`) with automatic background job promotion so large diffs never hit the 180s MCP timeout.",
    inputSchema: {
      type: "object",
      properties: {
        working_directory: {
          type: "string",
          description: "Absolute path to the Git repository root.",
        },
        target: {
          type: "string",
          enum: ["uncommitted", "base", "commit"],
          default: "uncommitted",
          description:
            "What to review: 'uncommitted' (staged/unstaged/untracked), 'base' (diff against base_branch), or 'commit' (specific commit_sha).",
        },
        base_branch: {
          type: "string",
          description: "Base branch name when target='base' (e.g. 'main').",
        },
        commit_sha: {
          type: "string",
          description: "Commit SHA when target='commit'.",
        },
        focus: {
          type: "string",
          description:
            "Optional custom review focus, constraints, or acceptance criteria (e.g. concurrency, security, API contract compliance).",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
          description: "Optional reasoning effort override.",
        },
        wait_seconds: WAIT_SECONDS_PROP,
        idle_timeout_seconds: IDLE_TIMEOUT_PROP,
        max_timeout_seconds: MAX_TIMEOUT_PROP,
        timeout_seconds: {
          type: "number",
          description:
            "Deprecated alias for optional max_timeout_seconds (omit or set 0 for unlimited wall time while Codex stays active).",
        },
      },
      required: ["working_directory"],
    },
  },
  {
    name: "codex_job",
    description:
      "Manage and collect results from background Codex jobs started by codex_run / codex_resume / codex_fork / codex_review. Use action='wait' to long-poll safely (up to 150s per call, returning immediately on completion), action='status' for an instant non-blocking check + live progress, action='list' to inspect active/recent jobs, or action='cancel' to stop a running job.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["wait", "status", "list", "cancel"],
          default: "wait",
          description:
            "'wait' waits up to wait_seconds for job completion (returns immediately when done); 'status' returns immediate progress or final result; 'list' lists active & recent jobs; 'cancel' stops a running job.",
        },
        job_id: {
          type: "string",
          description:
            "Target job_id returned when a Codex tool call entered background mode (required for wait/status/cancel).",
        },
        working_directory: {
          type: "string",
          description: "Optional project path filter when action='list'.",
        },
        wait_seconds: {
          type: "number",
          default: DEFAULT_WAIT_SECONDS,
          description: `For action='wait': max seconds to wait in this call (0-${MAX_WAIT_SECONDS}, default ${DEFAULT_WAIT_SECONDS}).`,
        },
      },
      required: ["action"],
    },
  },
  {
    name: "codex_health",
    description:
      "Check Codex availability/quota recovery and return the project's current handoff state (including git diff since takeover). Use at the start of a new conversation when the project was previously in `antigravity_takeover` mode to decide whether Codex can resume backend work.",
    inputSchema: {
      type: "object",
      properties: {
        working_directory: {
          type: "string",
          description: "Absolute path to the target project/workspace root.",
        },
        probe: {
          type: "boolean",
          default: true,
          description:
            "When true (default), runs a lightweight ephemeral read-only ping against Codex to verify whether quota/auth is currently available. Set false to inspect local handoff state with zero Codex usage.",
        },
        timeout_seconds: {
          type: "number",
          default: 45,
          description: "Probe timeout in seconds (10-120, default 45).",
        },
      },
      required: ["working_directory"],
    },
  },
  {
    name: "codex_handoff",
    description:
      "Manage backend ownership and quota-pause checkpoints between Codex and Antigravity for a project. Use action='get' (zero Codex cost) to inspect ownership & frozen partial_work; action='choose_wait' when user chooses Option A (wait & auto-probe for Codex recovery); action='confirm_takeover' when user chooses Option B (Antigravity takes over from Codex's saved checkpoint); action='record_takeover' to log Antigravity's takeover milestones; action='complete_return' to mark ownership returned to Codex.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "get",
            "choose_wait",
            "confirm_takeover",
            "record_takeover",
            "complete_return",
          ],
          default: "get",
          description:
            "'get' returns ownership, frozen partial_work checkpoint, and quota_reset_hint; 'choose_wait' records user chose to wait for Codex recovery & auto-resume; 'confirm_takeover' transitions paused_awaiting_user -> antigravity_takeover; 'record_takeover' appends Antigravity's progress & remaining tasks; 'complete_return' clears pause/takeover and restores ownership to Codex.",
        },
        working_directory: {
          type: "string",
          description: "Absolute path to the target project/workspace root.",
        },
        summary: {
          type: "string",
          description:
            "For action='record_takeover': concise summary of what Antigravity implemented/fixed during takeover.",
        },
        note: {
          type: "string",
          description:
            "Optional note for action='choose_wait' or action='confirm_takeover'.",
        },
        scheduled_probe_at: {
          type: "string",
          description:
            "For action='choose_wait': optional ISO timestamp of the scheduled recovery probe.",
        },
        modified_files: {
          type: "array",
          items: { type: "string" },
          description:
            "For action='record_takeover': list of backend/shared files modified by Antigravity during takeover.",
        },
        remaining_tasks: {
          type: "array",
          items: { type: "string" },
          description:
            "For action='record_takeover': unfinished backend tasks Codex should pick up once quota recovers.",
        },
        backend_session_name: {
          type: "string",
          description:
            "Optional logical session name for backend work (defaults to 'backend').",
        },
      },
      required: ["action", "working_directory"],
    },
  },
  {
    name: "codex_sessions",
    description:
      "List or reset saved named Codex sessions tracked by codex-collab so you can inspect or clear project context cleanly.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "reset", "reset_all"],
          default: "list",
          description:
            "'list' shows tracked sessions (optionally filtered by working_directory); 'reset' deletes one named session or all sessions for working_directory; 'reset_all' clears all tracked sessions.",
        },
        working_directory: {
          type: "string",
          description:
            "Optional project path filter (required for targeted reset).",
        },
        session_name: {
          type: "string",
          description: "Optional specific named session to reset.",
        },
      },
      required: ["action"],
    },
  },
];

// ---------------------------------------------------------------------------
// Tool Handlers
// ---------------------------------------------------------------------------

async function handleCodexRun(args) {
  const workingDir = assertValidDirectory(args.working_directory);
  const goal = String(args.goal || "").trim();
  if (!goal) {
    throw new Error("goal must be a non-empty string.");
  }

  const sandbox =
    args.sandbox === "workspace-write" ? "workspace-write" : "read-only";
  const worktree = Boolean(args.worktree);
  const sessionName = args.session_name ? String(args.session_name).trim() : "";
  const resetSession = Boolean(args.reset_session);
  const includeTakeover = args.include_takeover_context !== false;

  const handoff = getProjectHandoff(workingDir);
  const returningFromTakeover =
    includeTakeover && handoff.owner === "antigravity_takeover";
  const resumingFromPause =
    includeTakeover && handoff.owner === "paused_awaiting_user";
  const takeoverSyncBlock = returningFromTakeover
    ? buildTakeoverSyncBlock(workingDir, handoff)
    : resumingFromPause
      ? buildPausedResumeSyncBlock(workingDir, handoff)
      : "";

  let targetSessionId = args.session_id ? String(args.session_id).trim() : "";
  if (
    !targetSessionId &&
    resumingFromPause &&
    !resetSession &&
    handoff.interrupted_session_id
  ) {
    targetSessionId = handoff.interrupted_session_id;
  }
  if (
    !targetSessionId &&
    sessionName &&
    !resetSession &&
    !returningFromTakeover
  ) {
    const existing = getNamedSession(workingDir, sessionName);
    if (existing?.session_id) {
      targetSessionId = existing.session_id;
    }
  }

  const prompt = buildStructuredPrompt({
    goal,
    constraints: args.constraints,
    context_files: args.context_files,
    takeover_sync_block: takeoverSyncBlock,
  });

  if (targetSessionId) {
    const cliArgs = [
      "exec",
      "resume",
      "--json",
      "--skip-git-repo-check",
      "-c",
      `sandbox_mode="${sandbox}"`,
    ];
    const modelMeta = appendModelArgs(cliArgs, {
      model: args.model,
      reasoningEffort: args.reasoning_effort,
    });
    if (worktree) cliArgs.push("--worktree");
    cliArgs.push(targetSessionId);

    const actionLabel = returningFromTakeover
      ? "codex_run (resumed + takeover_returned)"
      : resumingFromPause
        ? "codex_run (resumed_from_pause)"
        : "codex_run (resumed)";

    const job = startCodexJob({
      action: actionLabel,
      args: cliArgs,
      cwd: workingDir,
      prompt,
      idleTimeoutSeconds: args.idle_timeout_seconds,
      maxTimeoutSeconds: resolveMaxTimeoutArg(args),
      sandbox,
      sessionName,
      worktree,
      goalPreview: goal,
      extraMeta: modelMeta,
      onComplete: (result, finishedJob) => {
        const effectiveId = result.sessionId || targetSessionId;
        let handoffOutcome = null;
        if (result.ok) {
          if (sessionName) {
            upsertNamedSession({
              workingDir,
              sessionName,
              sessionId: effectiveId,
              goal,
              sandbox,
            });
          }
          if (returningFromTakeover || resumingFromPause) {
            markCodexOwnershipRestored(workingDir, {
              sessionId: effectiveId,
              sessionName,
            });
          }
        } else if (result.errorType === "quota_exhausted") {
          handoffOutcome = markQuotaExhaustedHandoff({
            workingDir,
            jobId: finishedJob.jobId,
            sessionId: effectiveId,
            sessionName,
            sandbox,
            goal,
            errorMessage: result.error,
            stderr: result.stderr,
            partialWork: result.partialWork,
          });
        }
        return formatToolResponse({
          action: actionLabel,
          workingDir,
          sandbox,
          sessionName,
          worktree,
          result: { ...result, sessionId: effectiveId },
          extraMeta: {
            ...modelMeta,
            ownership_restored_to_codex: Boolean(
              result.ok && (returningFromTakeover || resumingFromPause)
            ),
            resumed_from_pause: Boolean(result.ok && resumingFromPause),
          },
          jobId: finishedJob.jobId,
          handoffAction: handoffOutcome ? handoffOutcome.handoffAction : null,
          quotaResetHint: handoffOutcome ? handoffOutcome.quotaResetHint : null,
        });
      },
    });

    return waitForJobOrPromote(job, args.wait_seconds);
  }

  const cliArgs = [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "-C",
    workingDir,
    "-s",
    sandbox,
  ];
  const modelMeta = appendModelArgs(cliArgs, {
    model: args.model,
    reasoningEffort: args.reasoning_effort,
  });
  if (worktree) cliArgs.push("--worktree");

  const actionLabel = returningFromTakeover
    ? "codex_run (new_synced_after_takeover)"
    : resumingFromPause
      ? "codex_run (new_after_pause)"
      : "codex_run (new)";

  const job = startCodexJob({
    action: actionLabel,
    args: cliArgs,
    cwd: workingDir,
    prompt,
    idleTimeoutSeconds: args.idle_timeout_seconds,
    maxTimeoutSeconds: resolveMaxTimeoutArg(args),
    sandbox,
    sessionName,
    worktree,
    goalPreview: goal,
    extraMeta: modelMeta,
    onComplete: (result, finishedJob) => {
      let handoffOutcome = null;
      if (result.ok) {
        if (sessionName && result.sessionId) {
          upsertNamedSession({
            workingDir,
            sessionName,
            sessionId: result.sessionId,
            goal,
            sandbox,
          });
        }
        if (returningFromTakeover || resumingFromPause) {
          markCodexOwnershipRestored(workingDir, {
            sessionId: result.sessionId,
            sessionName,
          });
        }
      } else if (result.errorType === "quota_exhausted") {
        handoffOutcome = markQuotaExhaustedHandoff({
          workingDir,
          jobId: finishedJob.jobId,
          sessionId: result.sessionId,
          sessionName,
          sandbox,
          goal,
          errorMessage: result.error,
          stderr: result.stderr,
          partialWork: result.partialWork,
        });
      }
      return formatToolResponse({
        action: actionLabel,
        workingDir,
        sandbox,
        sessionName,
        worktree,
        result,
        extraMeta: {
          ...modelMeta,
          ownership_restored_to_codex: Boolean(
            result.ok && (returningFromTakeover || resumingFromPause)
          ),
          resumed_from_pause: Boolean(result.ok && resumingFromPause),
        },
        jobId: finishedJob.jobId,
        handoffAction: handoffOutcome ? handoffOutcome.handoffAction : null,
        quotaResetHint: handoffOutcome ? handoffOutcome.quotaResetHint : null,
      });
    },
  });

  return waitForJobOrPromote(job, args.wait_seconds);
}

async function handleCodexResume(args) {
  const workingDir = assertValidDirectory(args.working_directory);
  const prompt = String(args.prompt || "").trim();
  if (!prompt) {
    throw new Error("prompt must be a non-empty string.");
  }

  const sessionName = args.session_name ? String(args.session_name).trim() : "";
  let sessionId = args.session_id ? String(args.session_id).trim() : "";
  if (!sessionId && sessionName) {
    const saved = getNamedSession(workingDir, sessionName);
    if (!saved?.session_id) {
      throw new Error(
        `No saved session found for session_name='${sessionName}' in ${workingDir}. Call codex_run first.`
      );
    }
    sessionId = saved.session_id;
  }
  if (!sessionId) {
    throw new Error("Either session_id or session_name is required.");
  }

  const sandbox =
    args.sandbox === "workspace-write" || args.sandbox === "read-only"
      ? args.sandbox
      : null;

  const cliArgs = ["exec", "resume", "--json", "--skip-git-repo-check"];
  if (sandbox) cliArgs.push("-c", `sandbox_mode="${sandbox}"`);
  const modelMeta = appendModelArgs(cliArgs, {
    model: args.model,
    reasoningEffort: args.reasoning_effort,
  });
  cliArgs.push(sessionId);

  const job = startCodexJob({
    action: "codex_resume",
    args: cliArgs,
    cwd: workingDir,
    prompt,
    idleTimeoutSeconds: args.idle_timeout_seconds,
    maxTimeoutSeconds: resolveMaxTimeoutArg(args),
    sandbox,
    sessionName,
    worktree: false,
    goalPreview: prompt,
    extraMeta: modelMeta,
    onComplete: (result, finishedJob) => {
      const effectiveId = result.sessionId || sessionId;
      let handoffOutcome = null;
      const currentHandoff = getProjectHandoff(workingDir);
      if (result.ok) {
        if (sessionName) {
          upsertNamedSession({
            workingDir,
            sessionName,
            sessionId: effectiveId,
            goal: prompt,
            sandbox: sandbox || undefined,
          });
        }
        if (currentHandoff.owner === "paused_awaiting_user") {
          markCodexOwnershipRestored(workingDir, {
            sessionId: effectiveId,
            sessionName,
          });
        }
      } else if (result.errorType === "quota_exhausted") {
        handoffOutcome = markQuotaExhaustedHandoff({
          workingDir,
          jobId: finishedJob.jobId,
          sessionId: effectiveId,
          sessionName,
          sandbox,
          goal: prompt,
          errorMessage: result.error,
          stderr: result.stderr,
          partialWork: result.partialWork,
        });
      }
      return formatToolResponse({
        action: "codex_resume",
        workingDir,
        sandbox,
        sessionName,
        worktree: false,
        result: { ...result, sessionId: effectiveId },
        extraMeta: {
          ...modelMeta,
          resumed_from_pause: Boolean(
            result.ok && currentHandoff.owner === "paused_awaiting_user"
          ),
        },
        jobId: finishedJob.jobId,
        handoffAction: handoffOutcome ? handoffOutcome.handoffAction : null,
        quotaResetHint: handoffOutcome ? handoffOutcome.quotaResetHint : null,
      });
    },
  });

  return waitForJobOrPromote(job, args.wait_seconds);
}

async function handleCodexFork(args) {
  const workingDir = assertValidDirectory(args.working_directory);
  const prompt = String(args.prompt || "").trim();
  if (!prompt) {
    throw new Error("prompt must be a non-empty string.");
  }

  const sourceName = args.source_session_name
    ? String(args.source_session_name).trim()
    : "";
  let sourceId = args.session_id ? String(args.session_id).trim() : "";
  if (!sourceId && sourceName) {
    const saved = getNamedSession(workingDir, sourceName);
    if (!saved?.session_id) {
      throw new Error(
        `No saved session found for source_session_name='${sourceName}' in ${workingDir}.`
      );
    }
    sourceId = saved.session_id;
  }
  if (!sourceId) {
    throw new Error("Either session_id or source_session_name is required.");
  }

  const sandbox =
    args.sandbox === "workspace-write" ? "workspace-write" : "read-only";
  const newSessionName = args.new_session_name
    ? String(args.new_session_name).trim()
    : "";

  const cliArgs = [
    "exec",
    "fork",
    "--json",
    "--skip-git-repo-check",
    "-c",
    `sandbox_mode="${sandbox}"`,
  ];
  const modelMeta = appendModelArgs(cliArgs, {
    model: args.model,
    reasoningEffort: args.reasoning_effort,
  });
  cliArgs.push(sourceId);

  const job = startCodexJob({
    action: "codex_fork",
    args: cliArgs,
    cwd: workingDir,
    prompt,
    idleTimeoutSeconds: args.idle_timeout_seconds,
    maxTimeoutSeconds: resolveMaxTimeoutArg(args),
    sandbox,
    sessionName: newSessionName || null,
    worktree: false,
    goalPreview: prompt,
    extraMeta: modelMeta,
    onComplete: (result, finishedJob) => {
      let handoffOutcome = null;
      if (result.ok && newSessionName && result.sessionId) {
        upsertNamedSession({
          workingDir,
          sessionName: newSessionName,
          sessionId: result.sessionId,
          goal: prompt,
          sandbox,
        });
      } else if (!result.ok && result.errorType === "quota_exhausted") {
        handoffOutcome = markQuotaExhaustedHandoff({
          workingDir,
          jobId: finishedJob.jobId,
          sessionId: result.sessionId || sourceId,
          sessionName: newSessionName || sourceName,
          sandbox,
          goal: prompt,
          errorMessage: result.error,
          stderr: result.stderr,
          partialWork: result.partialWork,
        });
      }
      return formatToolResponse({
        action: "codex_fork",
        workingDir,
        sandbox,
        sessionName: newSessionName || null,
        worktree: false,
        result,
        extraMeta: modelMeta,
        jobId: finishedJob.jobId,
        handoffAction: handoffOutcome ? handoffOutcome.handoffAction : null,
        quotaResetHint: handoffOutcome ? handoffOutcome.quotaResetHint : null,
      });
    },
  });

  return waitForJobOrPromote(job, args.wait_seconds);
}

async function handleCodexReview(args) {
  const workingDir = assertValidDirectory(args.working_directory);
  const target = args.target || "uncommitted";
  const focus = args.focus ? String(args.focus).trim() : "";

  const cliArgs = ["exec", "review", "--json", "--skip-git-repo-check"];
  const modelMeta = appendModelArgs(cliArgs, {
    model: args.model,
    reasoningEffort: args.reasoning_effort,
  });

  let prompt = null;

  if (focus) {
    let scopeInstruction =
      "Review all uncommitted changes in this repository (staged, unstaged, and untracked files via `git status` and `git diff`).";
    if (target === "base") {
      if (!args.base_branch) {
        throw new Error("base_branch is required when target='base'.");
      }
      scopeInstruction = `Review all changes relative to base branch \`${args.base_branch}\` (e.g. \`git diff ${args.base_branch}...HEAD\`).`;
    } else if (target === "commit") {
      if (!args.commit_sha) {
        throw new Error("commit_sha is required when target='commit'.");
      }
      scopeInstruction = `Review the changes introduced by commit \`${args.commit_sha}\` (e.g. \`git show ${args.commit_sha}\`).`;
    }

    prompt = [
      scopeInstruction,
      "",
      "## Review Focus & Criteria",
      focus,
      "",
      "## Output Format",
      "Report findings ordered by severity (Critical / High / Medium / Low) with exact file paths, line numbers, concrete reproduction or failure scenarios, and suggested fixes. If no material issues are found, state that clearly.",
    ].join("\n");
  } else {
    if (target === "uncommitted") {
      cliArgs.push("--uncommitted");
    } else if (target === "base") {
      if (!args.base_branch) {
        throw new Error("base_branch is required when target='base'.");
      }
      cliArgs.push("--base", String(args.base_branch));
    } else if (target === "commit") {
      if (!args.commit_sha) {
        throw new Error("commit_sha is required when target='commit'.");
      }
      cliArgs.push("--commit", String(args.commit_sha));
    } else {
      throw new Error(`Unsupported review target: ${target}`);
    }
  }

  const actionLabel = `codex_review (${target})`;
  const goalDesc = `Code review (${target})${focus ? `: ${focus}` : ""}`;

  const job = startCodexJob({
    action: actionLabel,
    args: cliArgs,
    cwd: workingDir,
    prompt,
    idleTimeoutSeconds: args.idle_timeout_seconds,
    maxTimeoutSeconds: resolveMaxTimeoutArg(args),
    sandbox: "read-only",
    sessionName: null,
    worktree: false,
    goalPreview: goalDesc,
    extraMeta: modelMeta,
    onComplete: (result, finishedJob) => {
      let handoffOutcome = null;
      if (!result.ok && result.errorType === "quota_exhausted") {
        handoffOutcome = markQuotaExhaustedHandoff({
          workingDir,
          jobId: finishedJob.jobId,
          sessionId: result.sessionId,
          sessionName: "review",
          sandbox: "read-only",
          goal: goalDesc,
          errorMessage: result.error,
          stderr: result.stderr,
          partialWork: result.partialWork,
        });
      }
      return formatToolResponse({
        action: actionLabel,
        workingDir,
        sandbox: "read-only",
        sessionName: null,
        worktree: false,
        result,
        extraMeta: modelMeta,
        jobId: finishedJob.jobId,
        handoffAction: handoffOutcome ? handoffOutcome.handoffAction : null,
        quotaResetHint: handoffOutcome ? handoffOutcome.quotaResetHint : null,
      });
    },
  });

  return waitForJobOrPromote(job, args.wait_seconds);
}

async function handleCodexJob(args) {
  const action = args.action || "wait";

  if (action === "list") {
    const filterDir = args.working_directory
      ? normalizeDir(args.working_directory)
      : "";
    const jobs = listAllJobs(filterDir);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              active_count: activeJobs.size,
              count: jobs.length,
              jobs,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  const jobId = String(args.job_id || "").trim();
  if (!jobId) {
    throw new Error(`job_id is required for codex_job(action='${action}').`);
  }

  const active = activeJobs.get(jobId);

  if (action === "cancel") {
    if (!active) {
      const persisted = loadPersistedJob(jobId);
      if (!persisted) {
        throw new Error(`Job not found: ${jobId}`);
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: persisted.status,
                job_id: jobId,
                message: `Job is already ${persisted.status}; nothing to cancel.`,
              },
              null,
              2
            ),
          },
        ],
      };
    }
    active.cancel();
    // Wait briefly (up to 4s) for graceful exit so final state is recorded
    await waitForJobOrPromote(active, 4);
    const snap = loadPersistedJob(jobId) || serializeJobSnapshot(active);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              status: snap.status,
              job_id: jobId,
              elapsed_ms: snap.elapsed_ms,
              message: "Job cancellation requested and process terminated.",
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (action === "status") {
    if (active) {
      return formatRunningJobResponse(active, 0);
    }
    const persisted = loadPersistedJob(jobId);
    if (!persisted) {
      throw new Error(`Job not found: ${jobId}`);
    }
    if (persisted.final_tool_response) {
      return persisted.final_tool_response;
    }
    // Stale running file left over from a previous server restart
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ...persisted,
              status:
                persisted.status === "running"
                  ? "interrupted_by_restart"
                  : persisted.status,
            },
            null,
            2
          ),
        },
      ],
      isError: persisted.status === "running",
    };
  }

  if (action === "wait") {
    if (active) {
      return waitForJobOrPromote(active, args.wait_seconds);
    }
    const persisted = loadPersistedJob(jobId);
    if (!persisted) {
      throw new Error(`Job not found: ${jobId}`);
    }
    if (persisted.final_tool_response) {
      return persisted.final_tool_response;
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              status: "interrupted_by_restart",
              job_id: jobId,
              message:
                "This job was running in an earlier MCP server process that restarted before completion. Inspect git status and start a fresh codex_run if needed.",
              last_known: persisted,
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  throw new Error(`Unknown codex_job action: ${action}`);
}

async function handleCodexHealth(args) {
  const workingDir = assertValidDirectory(args.working_directory);
  const doProbe = args.probe !== false;
  const probeTimeout = Math.min(
    clampMaxTimeoutSeconds(args.timeout_seconds || 45) || 45,
    120
  );
  const handoff = getProjectHandoff(workingDir);
  const gitDelta =
    handoff.owner === "antigravity_takeover" ||
    handoff.owner === "paused_awaiting_user"
      ? computeGitDeltaSinceTakeover(workingDir, handoff.git_head_at_takeover)
      : captureGitSnapshot(workingDir);

  if (!doProbe) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              server_version: SERVER_INFO.version,
              codex_bin: resolveCodexBin(),
              default_model: DEFAULT_MODEL || null,
              default_reasoning_effort: DEFAULT_REASONING_EFFORT || null,
              default_wait_seconds: DEFAULT_WAIT_SECONDS,
              default_idle_timeout_seconds: DEFAULT_IDLE_TIMEOUT_SECONDS,
              default_max_timeout_seconds: DEFAULT_MAX_TIMEOUT_SECONDS,
              active_jobs: activeJobs.size,
              probed: false,
              handoff,
              git_state: gitDelta,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  const cliArgs = [
    "exec",
    "--json",
    "-s",
    "read-only",
    "-C",
    workingDir,
    "--skip-git-repo-check",
    "--ephemeral",
  ];
  const modelMeta = appendModelArgs(cliArgs);
  const probeResult = await runCodexProcessSyncProbe({
    args: cliArgs,
    cwd: workingDir,
    prompt: "Health probe. Reply with exactly: OK",
    timeoutSeconds: probeTimeout,
  });

  const now = new Date().toISOString();
  const freshResetHint =
    !probeResult.ok && probeResult.errorType === "quota_exhausted"
      ? parseQuotaResetHint(probeResult.error, probeResult.stderr)
      : null;

  const updatedHandoff = updateProjectHandoff(workingDir, (prev) => ({
    ...prev,
    last_probe_at: now,
    codex_status: probeResult.ok
      ? "available"
      : probeResult.errorType === "quota_exhausted"
        ? "quota_exhausted"
        : prev.codex_status,
    quota_error_message: probeResult.ok
      ? null
      : probeResult.error || prev.quota_error_message,
    quota_reset_hint: probeResult.ok
      ? null
      : freshResetHint?.parsed
        ? freshResetHint
        : prev.quota_reset_hint || freshResetHint || null,
  }));

  const isPaused = updatedHandoff.owner === "paused_awaiting_user";
  const isTakeover = updatedHandoff.owner === "antigravity_takeover";

  const payload = {
    server_version: SERVER_INFO.version,
    codex_bin: resolveCodexBin(),
    default_model: modelMeta.model,
    default_reasoning_effort: modelMeta.reasoning_effort,
    default_wait_seconds: DEFAULT_WAIT_SECONDS,
    default_idle_timeout_seconds: DEFAULT_IDLE_TIMEOUT_SECONDS,
    default_max_timeout_seconds: DEFAULT_MAX_TIMEOUT_SECONDS,
    active_jobs: activeJobs.size,
    probed: true,
    codex_available: probeResult.ok,
    quota_recovered: probeResult.ok && (isTakeover || isPaused),
    error_type: probeResult.ok ? null : probeResult.errorType,
    error: probeResult.ok ? null : probeResult.error,
    quota_reset_hint: updatedHandoff.quota_reset_hint || null,
    probe_duration_ms: probeResult.durationMs,
    recommended_next_step: probeResult.ok
      ? isPaused
        ? "RESUME_PAUSED_CODEX: Codex quota has recovered! Call codex_run (or codex_resume) to automatically resume the paused session_id from its frozen checkpoint and finish the remaining work."
        : isTakeover
          ? "HAND_BACK_TO_CODEX: Call codex_run (with include_takeover_context=true, default) so Codex receives Antigravity's takeover notes + git diff and resumes backend ownership."
          : "CODEX_READY: Delegate backend tasks and code reviews to Codex normally."
      : probeResult.errorType === "quota_exhausted"
        ? isPaused
          ? "KEEP_WAITING_OR_ASK_USER: Codex quota is still exhausted. Either schedule the next recovery probe using quota_reset_hint, or ask the user whether to switch to Antigravity takeover."
          : "STAY_IN_ANTIGRAVITY_TAKEOVER: Codex quota is still exhausted. Continue backend development in Antigravity and log progress via codex_handoff(action='record_takeover')."
        : "CHECK_CODEX_ERROR: Inspect the error details above before delegating.",
    handoff: updatedHandoff,
    git_state: gitDelta,
  };

  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

function handleCodexHandoff(args) {
  const workingDir = assertValidDirectory(args.working_directory);
  const action = args.action || "get";

  if (action === "get") {
    const handoff = getProjectHandoff(workingDir);
    const gitDelta =
      handoff.owner === "antigravity_takeover" ||
      handoff.owner === "paused_awaiting_user"
        ? computeGitDeltaSinceTakeover(workingDir, handoff.git_head_at_takeover)
        : captureGitSnapshot(workingDir);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              handoff,
              git_state: gitDelta,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (action === "choose_wait") {
    const updated = recordWaitForCodexPreference(workingDir, {
      scheduledProbeAt: args.scheduled_probe_at,
      note: args.note,
    });
    const hint = updated.quota_reset_hint;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              status: "ok",
              message:
                "Paused checkpoint locked for Codex recovery (Option A). Schedule a recovery probe using quota_reset_hint, and once codex_health(probe=true) reports codex_available=true, call codex_run to resume directly from interrupted_session_id.",
              quota_reset_hint: hint,
              handoff: updated,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (action === "confirm_takeover") {
    const updated = confirmAntigravityTakeover(workingDir, {
      note: args.note,
      backendSessionName: args.backend_session_name,
    });
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              status: "ok",
              message:
                "Antigravity takeover confirmed (Option B). Inspect handoff.interrupted_partial_work before editing so you build directly on top of Codex's completed work without redoing it, and call codex_handoff(action='record_takeover') when done.",
              handoff: updated,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (action === "record_takeover") {
    const summary = String(args.summary || "").trim();
    if (!summary) {
      throw new Error("summary is required for action='record_takeover'.");
    }
    const modifiedFiles = Array.isArray(args.modified_files)
      ? args.modified_files.map((f) => String(f).trim()).filter(Boolean)
      : [];
    const remainingTasks = Array.isArray(args.remaining_tasks)
      ? args.remaining_tasks.map((t) => String(t).trim()).filter(Boolean)
      : [];
    const gitSnap = captureGitSnapshot(workingDir);
    const now = new Date().toISOString();

    const updated = updateProjectHandoff(workingDir, (prev) => {
      const notes = Array.isArray(prev.takeover_notes)
        ? [...prev.takeover_notes]
        : [];
      notes.push({
        recorded_at: now,
        summary,
        modified_files: modifiedFiles,
        remaining_tasks: remainingTasks,
      });
      return {
        ...prev,
        working_directory: workingDir,
        owner: "antigravity_takeover",
        backend_session_name:
          args.backend_session_name || prev.backend_session_name || "backend",
        interrupted_at: prev.interrupted_at || now,
        git_head_at_takeover: prev.git_head_at_takeover || gitSnap.head,
        git_status_at_takeover:
          prev.git_status_at_takeover && prev.git_status_at_takeover.length > 0
            ? prev.git_status_at_takeover
            : gitSnap.dirty_files,
        takeover_notes: notes.slice(-20),
      };
    });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              status: "ok",
              message:
                "Takeover progress recorded. In future conversations, call codex_health(probe=true) to check if Codex quota has recovered and hand backend work back seamlessly.",
              handoff: updated,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (action === "complete_return") {
    const updated = markCodexOwnershipRestored(workingDir, {
      sessionName: args.backend_session_name,
    });
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              status: "ok",
              message: "Backend ownership marked as returned to Codex.",
              handoff: updated,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  throw new Error(`Unknown codex_handoff action: ${action}`);
}

function handleCodexSessions(args) {
  const action = args.action || "list";
  const sessions = loadSessions();
  const filterDir = args.working_directory
    ? normalizeDir(args.working_directory)
    : "";
  const sessionName = args.session_name ? String(args.session_name).trim() : "";

  if (action === "list") {
    const items = Object.values(sessions).filter((entry) => {
      if (filterDir && entry.working_directory !== filterDir) return false;
      if (sessionName && entry.session_name !== sessionName) return false;
      return true;
    });
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              codex_bin: resolveCodexBin(),
              count: items.length,
              sessions: items,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (action === "reset_all") {
    const removed = Object.keys(sessions).length;
    saveSessions({});
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { status: "ok", removed_count: removed },
            null,
            2
          ),
        },
      ],
    };
  }

  if (action === "reset") {
    if (!filterDir && !sessionName) {
      throw new Error(
        "Provide working_directory and/or session_name for action='reset' (or use action='reset_all')."
      );
    }
    let removed = 0;
    for (const [key, entry] of Object.entries(sessions)) {
      const dirMatches = !filterDir || entry.working_directory === filterDir;
      const nameMatches = !sessionName || entry.session_name === sessionName;
      if (dirMatches && nameMatches) {
        delete sessions[key];
        removed += 1;
      }
    }
    saveSessions(sessions);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { status: "ok", removed_count: removed },
            null,
            2
          ),
        },
      ],
    };
  }

  throw new Error(`Unknown action: ${action}`);
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Request Dispatcher
// ---------------------------------------------------------------------------

async function handleRequest(msg) {
  const { id, method, params } = msg;

  // Notifications have no id and expect no response
  if (id === undefined || id === null) {
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: SERVER_INFO,
        });
        return;
      }

      case "ping": {
        sendResult(id, {});
        return;
      }

      case "tools/list": {
        sendResult(id, { tools: TOOLS });
        return;
      }

      case "resources/list": {
        sendResult(id, { resources: [] });
        return;
      }

      case "prompts/list": {
        sendResult(id, { prompts: [] });
        return;
      }

      case "tools/call": {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};

        let toolResult;
        switch (toolName) {
          case "codex_run":
            toolResult = await handleCodexRun(toolArgs);
            break;
          case "codex_resume":
            toolResult = await handleCodexResume(toolArgs);
            break;
          case "codex_fork":
            toolResult = await handleCodexFork(toolArgs);
            break;
          case "codex_review":
            toolResult = await handleCodexReview(toolArgs);
            break;
          case "codex_job":
            toolResult = await handleCodexJob(toolArgs);
            break;
          case "codex_health":
            toolResult = await handleCodexHealth(toolArgs);
            break;
          case "codex_handoff":
            toolResult = handleCodexHandoff(toolArgs);
            break;
          case "codex_sessions":
            toolResult = handleCodexSessions(toolArgs);
            break;
          default:
            sendError(id, -32601, `Unknown tool: ${toolName}`);
            return;
        }
        sendResult(id, toolResult);
        return;
      }

      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    if (method === "tools/call") {
      sendResult(id, {
        content: [
          {
            type: "text",
            text: `Tool error: ${err?.message || String(err)}`,
          },
        ],
        isError: true,
      });
    } else {
      sendError(id, -32603, err?.message || String(err));
    }
  }
}

// ---------------------------------------------------------------------------
// Graceful Shutdown (prevent orphan Codex child processes)
// ---------------------------------------------------------------------------

function shutdownAndExit(code = 0) {
  for (const job of activeJobs.values()) {
    try {
      job.cancel();
    } catch {
      // ignore
    }
  }
  process.exit(code);
}

process.on("SIGTERM", () => shutdownAndExit(0));
process.on("SIGINT", () => shutdownAndExit(0));

// ---------------------------------------------------------------------------
// Stdio Loop
// ---------------------------------------------------------------------------

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    sendError(null, -32700, `Parse error: ${err.message}`);
    return;
  }
  handleRequest(msg).catch((err) => {
    logErr("Unhandled request error:", err);
  });
});

rl.on("close", () => {
  shutdownAndExit(0);
});
