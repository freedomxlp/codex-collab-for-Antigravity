#!/usr/bin/env node
/**
 * Zero-dependency integration test suite for codex-mcp-server.mjs (v1.4.0).
 * Verifies:
 * 1. initialize & tools/list (8 tools, v1.4.0, choose_wait/confirm_takeover)
 * 2. Fast sync completion (`codex_run`)
 * 3. Active long job keeps resetting dynamic heartbeat and SUCCEEDS past idle_timeout_seconds
 * 4. Truly silent/hung job gets cleanly terminated with `error_type: "idle_timeout"`
 * 5. Fire-and-forget (`wait_seconds: 0`) + live telemetry (`process_alive`, `current_activity`) + `codex_job(cancel)`
 * 6. Mid-task `quota_exhausted` in a dirty git repo:
 *    - Isolates THIS job's changed/new files from pre-existing dirty files (`workspace_delta`)
 *    - Captures `edited_files`, `commands_run` (exit code + output), and all `interim_messages`
 *    - Parses `quota_reset_hint` ("resets in 1 hour 30 minutes" -> 5400s / probe after 5430s)
 *    - Pauses in `owner: "paused_awaiting_user"` with `handoff_action: "AWAIT_USER_DECISION"`
 * 7. Option A (Wait & Auto-Resume): `choose_wait` -> `codex_health(probe=true)` reports `quota_recovered=true` ->
 *    `codex_run` automatically executes `exec resume <interrupted_session_id>` with paused sync block and restores `owner="codex"`
 * 8. Option B (Antigravity Takeover): mid-task `quota_exhausted` without reset time falls back to 900s poll ->
 *    `confirm_takeover` transitions to `antigravity_takeover` while preserving `interrupted_partial_work`
 * 9. Return from Antigravity takeover (`record_takeover` -> `codex_run` restores `owner="codex"`)
 * 10. `codex_job(list)` & persisted status replay
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, "codex-mcp-server.mjs");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-mcp-test-"));
const stateDir = path.join(tmpRoot, "state");
const workDir = path.join(tmpRoot, "workspace");
fs.mkdirSync(workDir, { recursive: true });

// Initialize a real git repo with one committed file and one pre-existing dirty file
// so we can verify workspace_delta excludes pre-existing dirty files!
execFileSync("git", ["init", "-q"], { cwd: workDir });
execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workDir });
execFileSync("git", ["config", "user.name", "Test User"], { cwd: workDir });
fs.writeFileSync(path.join(workDir, "preexisting.txt"), "initial\n");
fs.writeFileSync(path.join(workDir, "backend_service.py"), "def old():\n    return 1\n");
execFileSync("git", ["add", "."], { cwd: workDir });
execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: workDir });
// Make preexisting.txt dirty BEFORE any Codex job runs
fs.writeFileSync(path.join(workDir, "preexisting.txt"), "initial\npreexisting dirty line\n");

const mockCodexPath = path.join(tmpRoot, "mock-codex");
fs.writeFileSync(
  mockCodexPath,
  `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const outIdx = args.indexOf("-o");
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const isResume = args.includes("resume");
const cwd = process.cwd();
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (prompt += d));
process.stdin.on("end", () => {
  const threadId = isResume
    ? args[args.indexOf("-o") - 1]
    : prompt.includes("[MODE:QUOTA_PARTIAL]")
      ? "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
      : prompt.includes("[MODE:QUOTA_NOTIME]")
        ? "99999999-8888-4777-8666-555555555555"
        : "11111111-2222-4333-8444-555555555555";
  console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));
  console.log(JSON.stringify({ type: "turn.started" }));

  if (prompt.includes("Health probe.")) {
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "OK" } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 2 } }));
    if (outFile) fs.writeFileSync(outFile, "OK");
    process.exit(0);
  }

  if (prompt.includes("[MODE:FAST]")) {
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "FAST_OK" } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
    if (outFile) fs.writeFileSync(outFile, "FAST_OK");
    process.exit(0);
  }

  if (prompt.includes("[MODE:ACTIVE_HEARTBEAT]")) {
    let step = 0;
    const iv = setInterval(() => {
      step += 1;
      console.log(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "pytest step-" + step } }));
      if (step >= 5) {
        clearInterval(iv);
        console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "HEARTBEAT_SURVIVED_OK" } }));
        console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, output_tokens: 60 } }));
        if (outFile) fs.writeFileSync(outFile, "HEARTBEAT_SURVIVED_OK");
        process.exit(0);
      }
    }, 500);
    return;
  }

  if (prompt.includes("[MODE:SILENT_HANG]")) {
    setTimeout(() => process.exit(0), 60000);
    return;
  }

  if (prompt.includes("[MODE:CANCEL_TARGET]")) {
    setTimeout(() => {
      console.log(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "long-running-build" } }));
    }, 100);
    setTimeout(() => process.exit(0), 60000);
    return;
  }

  // Check explicit resume/return modes FIRST because the sync block intentionally embeds the original interrupted goal!
  if (prompt.includes("[MODE:RESUME_PAUSED]")) {
    const hasSync = prompt.includes("Resuming From Paused Quota Checkpoint");
    const msg = "RESUMED_OK|isResume=" + isResume + "|thread=" + threadId + "|hasSync=" + hasSync;
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: msg } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 20 } }));
    if (outFile) fs.writeFileSync(outFile, msg);
    process.exit(0);
  }

  if (prompt.includes("[MODE:TAKEOVER_RETURN]")) {
    const hasTakeoverSync = prompt.includes("Takeover Sync");
    const msg = "RETURNED_OK|isResume=" + isResume + "|hasTakeoverSync=" + hasTakeoverSync;
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: msg } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 40, output_tokens: 15 } }));
    if (outFile) fs.writeFileSync(outFile, msg);
    process.exit(0);
  }

  // Simulates doing real partial work (editing tracked file, creating new file, running pytest, sending 2 interim updates) then hitting quota limit with explicit reset duration
  if (prompt.includes("[MODE:QUOTA_PARTIAL]")) {
    setTimeout(() => {
      fs.writeFileSync(path.join(cwd, "backend_service.py"), "def old():\\n    return 2  # updated by codex\\n");
      fs.writeFileSync(path.join(cwd, "codex_created.py"), "NEW_HELPER = True\\n");
      console.log(JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: [{ path: path.join(cwd, "backend_service.py"), kind: "update" }, { path: "codex_created.py", kind: "create" }] } }));
      console.log(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "pytest tests/test_service.py", exit_code: 0, aggregated_output: "12 passed in 0.4s" } }));
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Step 1 complete: updated backend_service.py and passed 12 unit tests." } }));
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Step 2 starting: adding integration tests before quota ran out." } }));
      console.error("Error 429: usage limit reached, resets in 1 hour 30 minutes");
      console.log(JSON.stringify({ type: "turn.failed", error: { message: "429 usage limit reached; try again in 1 hour 30 minutes" } }));
      process.exit(1);
    }, 300);
    return;
  }

  // Quota exhausted without a reset time hint -> should trigger fallback poll hint
  if (prompt.includes("[MODE:QUOTA_NOTIME]")) {
    setTimeout(() => {
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Inspected models before quota hit." } }));
      console.error("Error 429: weekly limit reached");
      console.log(JSON.stringify({ type: "turn.failed", error: { message: "429 weekly limit reached" } }));
      process.exit(1);
    }, 200);
    return;
  }

  if (prompt.includes("[MODE:TURN_FAILED_EXIT0]")) {
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Started analysis before stream aborted." } }));
    console.log(JSON.stringify({ type: "turn.failed", error: { message: "stream disconnected mid-turn" } }));
    process.exit(0);
  }

  if (outFile) fs.writeFileSync(outFile, "DEFAULT_OK");
  process.exit(0);
});
`,
  { mode: 0o755 }
);

function parseToolMeta(toolResp) {
  const text = toolResp.content[0].text;
  const match = text.match(/```json\n([\s\S]*?)\n```/);
  if (match) return { meta: JSON.parse(match[1]), text };
  return { meta: JSON.parse(text), text };
}

class McpClient {
  constructor() {
    this.nextId = 1;
    this.pending = new Map();
    this.proc = spawn(process.execPath, [SERVER_PATH], {
      env: {
        ...process.env,
        CODEX_BIN: mockCodexPath,
        CODEX_MCP_STATE_DIR: stateDir,
        CODEX_MCP_MIN_IDLE_SECONDS: "1",
        CODEX_DEFAULT_MODEL: "mock-model",
        CODEX_DEFAULT_REASONING_EFFORT: "medium",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => {
      const msg = JSON.parse(line);
      const handler = this.pending.get(msg.id);
      if (handler) {
        this.pending.delete(msg.id);
        handler(msg);
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, (msg) => {
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      });
      this.proc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`
      );
    });
  }

  callTool(name, args) {
    return this.request("tools/call", { name, arguments: args });
  }

  close() {
    this.proc.stdin.end();
    this.rl.close();
  }
}

async function runTests() {
  const client = new McpClient();
  try {
    // 1. initialize & tools/list
    const init = await client.request("initialize", {
      protocolVersion: "2025-06-18",
    });
    assert.equal(init.serverInfo.version, "1.4.0");

    const { tools } = await client.request("tools/list");
    assert.equal(tools.length, 8);
    const handoffTool = tools.find((t) => t.name === "codex_handoff");
    assert.ok(handoffTool.inputSchema.properties.action.enum.includes("choose_wait"));
    assert.ok(handoffTool.inputSchema.properties.action.enum.includes("confirm_takeover"));
    console.log("PASS 1/10: initialize & tools/list (8 tools, v1.4.0, choose_wait/confirm_takeover)");

    // 2. Fast sync completion
    const fastRes = await client.callTool("codex_run", {
      working_directory: workDir,
      goal: "[MODE:FAST] quick check",
      wait_seconds: 10,
    });
    assert.equal(fastRes.isError, false);
    assert.equal(parseToolMeta(fastRes).meta.status, "ok");
    assert.equal(parseToolMeta(fastRes).meta.completion_reason, "completed");
    console.log("PASS 2/11: fast sync codex_run returns immediately (completion_reason='completed')");

    // 3. Active long job survives past idle_timeout_seconds=1
    const hbStart = await client.callTool("codex_run", {
      working_directory: workDir,
      goal: "[MODE:ACTIVE_HEARTBEAT] keep working with heartbeats",
      sandbox: "workspace-write",
      session_name: "backend",
      wait_seconds: 1,
      idle_timeout_seconds: 1,
    });
    const hbMeta = parseToolMeta(hbStart).meta;
    assert.equal(hbMeta.status, "running");
    assert.equal(hbMeta.process_alive, true);

    const hbDone = await client.callTool("codex_job", {
      action: "wait",
      job_id: hbMeta.job_id,
      wait_seconds: 10,
    });
    assert.equal(hbDone.isError, false);
    assert.match(parseToolMeta(hbDone).text, /HEARTBEAT_SURVIVED_OK/);
    console.log("PASS 3/10: active job resets heartbeat & survives past idle_timeout_seconds");

    // 4. Truly silent hung job terminated by idle_timeout
    const hangStart = await client.callTool("codex_run", {
      working_directory: workDir,
      goal: "[MODE:SILENT_HANG] silent process",
      wait_seconds: 0,
      idle_timeout_seconds: 1,
    });
    const hangDone = await client.callTool("codex_job", {
      action: "wait",
      job_id: parseToolMeta(hangStart).meta.job_id,
      wait_seconds: 10,
    });
    assert.equal(hangDone.isError, true);
    assert.equal(parseToolMeta(hangDone).meta.error_type, "idle_timeout");
    console.log("PASS 4/10: truly silent hung job terminated with error_type='idle_timeout'");

    // 5. Fire-and-forget + live telemetry + cancel
    const cancelStart = await client.callTool("codex_run", {
      working_directory: workDir,
      goal: "[MODE:CANCEL_TARGET] cancel me",
      wait_seconds: 0,
      idle_timeout_seconds: 30,
    });
    const cancelJobId = parseToolMeta(cancelStart).meta.job_id;
    await new Promise((r) => setTimeout(r, 250));
    const liveMeta = parseToolMeta(
      await client.callTool("codex_job", { action: "status", job_id: cancelJobId })
    ).meta;
    assert.equal(liveMeta.process_alive, true);
    assert.match(liveMeta.current_activity || "", /long-running-build/);
    const cancelRes = await client.callTool("codex_job", { action: "cancel", job_id: cancelJobId });
    assert.equal(parseToolMeta(cancelRes).meta.status, "cancelled");
    console.log("PASS 5/10: live telemetry (process_alive/current_activity) & cancel");

    // 6. Mid-task quota_exhausted captures partial_work + isolated workspace_delta + reset_hint + pauses awaiting user
    const quotaStart = await client.callTool("codex_run", {
      working_directory: workDir,
      goal: "[MODE:QUOTA_PARTIAL] implement backend feature",
      sandbox: "workspace-write",
      session_name: "backend",
      reset_session: true,
      wait_seconds: 0,
    });
    const quotaDone = await client.callTool("codex_job", {
      action: "wait",
      job_id: parseToolMeta(quotaStart).meta.job_id,
      wait_seconds: 10,
    });
    assert.equal(quotaDone.isError, true);
    const qParsed = parseToolMeta(quotaDone);
    assert.equal(qParsed.meta.error_type, "quota_exhausted");
    assert.equal(qParsed.meta.handoff_action, "AWAIT_USER_DECISION");
    assert.equal(qParsed.meta.session_id, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");

    // Verify reset hint parsing ("1 hour 30 minutes" => 5400s, probe after 5430s)
    const hint = qParsed.meta.quota_reset_hint;
    assert.equal(hint.parsed, true);
    assert.equal(hint.source, "relative_duration");
    assert.equal(hint.wait_seconds, 5400);
    assert.equal(hint.recommended_probe_after_seconds, 5430);
    assert.ok(Date.parse(hint.estimated_reset_at) > Date.now());

    // Verify partial_work & workspace_delta EXCLUDE preexisting.txt!
    const pw = qParsed.meta.partial_work;
    assert.ok(pw.workspace_delta.changed_files.includes("backend_service.py"));
    assert.ok(pw.workspace_delta.changed_files.includes("codex_created.py"));
    assert.equal(pw.workspace_delta.changed_files.includes("preexisting.txt"), false);
    assert.ok(pw.workspace_delta.new_untracked_files.includes("codex_created.py"));
    assert.match(pw.workspace_delta.diff_stat, /backend_service\.py/);
    assert.equal(pw.commands_run.length, 1);
    assert.equal(pw.commands_run[0].exit_code, 0);
    assert.match(pw.commands_run[0].output_preview, /12 passed/);
    assert.equal(pw.interim_messages.length, 2);
    assert.match(qParsed.text, /Partial Work Completed Before Interruption/);

    const pausedHandoff = parseToolMeta(
      await client.callTool("codex_handoff", { action: "get", working_directory: workDir })
    ).meta.handoff;
    assert.equal(pausedHandoff.owner, "paused_awaiting_user");
    assert.equal(pausedHandoff.interrupted_session_id, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    assert.ok(pausedHandoff.interrupted_partial_work);
    console.log("PASS 6/10: mid-task quota_exhausted captures isolated workspace_delta, partial_work, reset_hint & pauses");

    // 7. Option A: choose_wait -> codex_health(probe=true) detects recovery -> codex_run auto-resumes paused session_id!
    const waitChoice = parseToolMeta(
      await client.callTool("codex_handoff", {
        action: "choose_wait",
        working_directory: workDir,
        note: "User selected Option A: auto-probe on reset",
      })
    ).meta;
    assert.equal(waitChoice.handoff.owner, "paused_awaiting_user");
    assert.equal(waitChoice.handoff.wait_preference, "wait_for_codex_recovery");
    assert.ok(waitChoice.handoff.scheduled_probe_at);

    const healthRec = parseToolMeta(
      await client.callTool("codex_health", { working_directory: workDir, probe: true })
    ).meta;
    assert.equal(healthRec.codex_available, true);
    assert.equal(healthRec.quota_recovered, true);
    assert.match(healthRec.recommended_next_step, /RESUME_PAUSED_CODEX/);

    const resumeRes = await client.callTool("codex_run", {
      working_directory: workDir,
      goal: "[MODE:RESUME_PAUSED] finish step 2 integration tests",
      sandbox: "workspace-write",
      session_name: "backend",
      wait_seconds: 10,
    });
    assert.equal(resumeRes.isError, false);
    const resumeParsed = parseToolMeta(resumeRes);
    assert.equal(resumeParsed.meta.resumed_from_pause, true);
    assert.equal(resumeParsed.meta.ownership_restored_to_codex, true);
    assert.match(resumeParsed.text, /RESUMED_OK\|isResume=true\|thread=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee\|hasSync=true/);

    const restoredHandoff = parseToolMeta(
      await client.callTool("codex_handoff", { action: "get", working_directory: workDir })
    ).meta.handoff;
    assert.equal(restoredHandoff.owner, "codex");
    assert.equal(restoredHandoff.interrupted_partial_work, null);
    console.log("PASS 7/10: Option A wait -> probe recovery -> auto-resume paused session_id & restore owner='codex'");

    // 8. Option B: quota_exhausted with no reset time -> fallback 900s hint -> confirm_takeover preserves partial_work
    const q2 = await client.callTool("codex_run", {
      working_directory: workDir,
      goal: "[MODE:QUOTA_NOTIME] hit weekly limit",
      sandbox: "workspace-write",
      session_name: "backend",
      reset_session: true,
      wait_seconds: 10,
    });
    assert.equal(q2.isError, true);
    const q2Meta = parseToolMeta(q2).meta;
    assert.equal(q2Meta.handoff_action, "AWAIT_USER_DECISION");
    assert.equal(q2Meta.quota_reset_hint.parsed, false);
    assert.equal(q2Meta.quota_reset_hint.recommended_probe_after_seconds, 900);

    const confirmed = parseToolMeta(
      await client.callTool("codex_handoff", {
        action: "confirm_takeover",
        working_directory: workDir,
        note: "User selected Option B: Antigravity takeover",
      })
    ).meta;
    assert.equal(confirmed.handoff.owner, "antigravity_takeover");
    assert.equal(confirmed.handoff.interrupted_partial_work.interim_messages[0], "Inspected models before quota hit.");
    console.log("PASS 8/10: Option B fallback poll hint & confirm_takeover transitions while preserving partial_work");

    // 9. Record Antigravity takeover & return ownership cleanly to fresh Codex thread
    await client.callTool("codex_handoff", {
      action: "record_takeover",
      working_directory: workDir,
      summary: "Finished remaining backend endpoints from Codex checkpoint",
      modified_files: ["backend_service.py"],
      remaining_tasks: ["Add extra edge test"],
    });
    const returnRes = await client.callTool("codex_run", {
      working_directory: workDir,
      goal: "[MODE:TAKEOVER_RETURN] add extra edge test",
      sandbox: "workspace-write",
      session_name: "backend",
      wait_seconds: 10,
    });
    assert.equal(returnRes.isError, false);
    const retParsed = parseToolMeta(returnRes);
    assert.equal(retParsed.meta.ownership_restored_to_codex, true);
    assert.match(retParsed.text, /RETURNED_OK\|isResume=false\|hasTakeoverSync=true/);
    console.log("PASS 9/10: record_takeover -> codex_run injects Takeover Sync into fresh thread & restores owner");

    // 10. codex_job(list) & persisted replay
    const listJson = parseToolMeta(
      await client.callTool("codex_job", { action: "list", working_directory: workDir })
    ).meta;
    assert.equal(listJson.active_count, 0);
    assert.ok(listJson.count >= 8);
    const replay = await client.callTool("codex_job", { action: "status", job_id: hbMeta.job_id });
    assert.match(replay.content[0].text, /HEARTBEAT_SURVIVED_OK/);
    console.log("PASS 10/11: codex_job(list) & persisted job status replay");

    // 11. Strict completion guard: turn.failed with exit code 0 MUST NOT be misclassified as ok!
    const tfRes = await client.callTool("codex_run", {
      working_directory: workDir,
      goal: "[MODE:TURN_FAILED_EXIT0] simulate stream abort with exit 0",
      wait_seconds: 10,
    });
    assert.equal(tfRes.isError, true);
    const tfMeta = parseToolMeta(tfRes).meta;
    assert.equal(tfMeta.status, "error");
    assert.equal(tfMeta.completion_reason, "turn_failed");
    assert.equal(tfMeta.partial_work.interim_messages[0], "Started analysis before stream aborted.");
    console.log("PASS 11/11: turn.failed with exit code 0 caught as completion_reason='turn_failed' (no false ok)");
  } finally {
    client.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
