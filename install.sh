#!/usr/bin/env bash
set -euo pipefail

# Install or upgrade the codex-collab Antigravity plugin into ~/.gemini/config/plugins/codex-collab
# Usage:
#   ./install.sh [--model <slug>] [--effort <low|medium|high|xhigh|max|ultra>] [--codex-bin <path>]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/codex-collab"

MODEL=""
EFFORT=""
CUSTOM_CODEX_BIN=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --model)
      MODEL="${2:-}"
      shift 2
      ;;
    --effort)
      EFFORT="${2:-}"
      shift 2
      ;;
    --codex-bin)
      CUSTOM_CODEX_BIN="${2:-}"
      shift 2
      ;;
    -h|--help)
      echo "Usage: ./install.sh [--model <slug>] [--effort <low|medium|high|xhigh|max|ultra>] [--codex-bin <path>]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

# 1. Detect Node.js binary (absolute path avoids GUI PATH issues on macOS/nvm)
NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [[ -x "$candidate" ]]; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi

if [[ -z "$NODE_BIN" ]]; then
  echo "Error: Node.js (>= 18) is required but was not found in PATH." >&2
  exit 1
fi

# 2. Detect Codex binary (optional — server also auto-detects at runtime)
DETECTED_CODEX_BIN="$CUSTOM_CODEX_BIN"
if [[ -z "$DETECTED_CODEX_BIN" ]]; then
  for candidate in \
    "$(command -v codex || true)" \
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex" \
    "/Applications/Codex.app/Contents/Resources/codex" \
    "/opt/homebrew/bin/codex" \
    "/usr/local/bin/codex"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      DETECTED_CODEX_BIN="$candidate"
      break
    fi
  done
fi

# 3. Copy plugin files while preserving any existing .state/ directory
mkdir -p "${TARGET_DIR}/server" "${TARGET_DIR}/rules" "${TARGET_DIR}/skills/codex-collab" "${TARGET_DIR}/skills/codex-brainstorm"

cp "${SCRIPT_DIR}/plugin.json" "${TARGET_DIR}/plugin.json"
cp "${SCRIPT_DIR}/README.md" "${TARGET_DIR}/README.md"
[[ -f "${SCRIPT_DIR}/README.zh-CN.md" ]] && cp "${SCRIPT_DIR}/README.zh-CN.md" "${TARGET_DIR}/README.zh-CN.md"
cp "${SCRIPT_DIR}/server/codex-mcp-server.mjs" "${TARGET_DIR}/server/codex-mcp-server.mjs"
cp "${SCRIPT_DIR}/server/codex-mcp-server.test.mjs" "${TARGET_DIR}/server/codex-mcp-server.test.mjs"
cp "${SCRIPT_DIR}/rules/AGENTS.md" "${TARGET_DIR}/rules/AGENTS.md"
cp "${SCRIPT_DIR}/skills/codex-collab/SKILL.md" "${TARGET_DIR}/skills/codex-collab/SKILL.md"
cp "${SCRIPT_DIR}/skills/codex-brainstorm/SKILL.md" "${TARGET_DIR}/skills/codex-brainstorm/SKILL.md"
chmod +x "${TARGET_DIR}/server/codex-mcp-server.mjs"

# 4. Generate machine-local mcp_config.json safely via Node
"$NODE_BIN" -e '
const fs = require("fs");
const [targetDir, nodeBin, codexBin, model, effort] = process.argv.slice(1);
const env = {};
if (codexBin) env.CODEX_BIN = codexBin;
if (model) env.CODEX_DEFAULT_MODEL = model;
if (effort) env.CODEX_DEFAULT_REASONING_EFFORT = effort;
const cfg = {
  mcpServers: {
    "codex-collab": {
      command: nodeBin,
      args: [`${targetDir}/server/codex-mcp-server.mjs`],
      env,
    },
  },
};
fs.writeFileSync(`${targetDir}/mcp_config.json`, JSON.stringify(cfg, null, 2) + "\n", "utf8");
' "$TARGET_DIR" "$NODE_BIN" "$DETECTED_CODEX_BIN" "$MODEL" "$EFFORT"

echo "Installed codex-collab plugin to: ${TARGET_DIR}"
echo "  Node binary : ${NODE_BIN}"
if [[ -n "$DETECTED_CODEX_BIN" ]]; then
  echo "  Codex binary: ${DETECTED_CODEX_BIN}"
else
  echo "  Codex binary: (not auto-detected yet — install Codex CLI or set CODEX_BIN in mcp_config.json)"
fi
if [[ -n "$MODEL" ]]; then
  echo "  Default model: ${MODEL} (${EFFORT:-config default})"
else
  echo "  Default model: (inherits ~/.codex/config.toml)"
fi
echo ""
echo "Next step: Restart Antigravity (or reload the Codex Collab plugin in Plugins Manager)."
