# Codex Collab for Antigravity

[English](./README.md) | **简体中文**

将本机已安装并登录的 **OpenAI Codex CLI** 封装为零依赖本地 **MCP Server**，并打包为完整的 **Antigravity Plugin**（含常驻协作规则 + 两个专项 Skill），实现 **Antigravity (Gemini) × Codex** 跨模型协同开发与多视角头脑风暴。

> 仓库地址：[freedomxlp/codex-collab-for-Antigravity](https://github.com/freedomxlp/codex-collab-for-Antigravity)

---

## 核心特性

- **清晰角色分工**：Antigravity 负责**需求分析、API/数据契约落盘与前端设计实现**；Codex 负责**后端开发与独立只读 Code Review**。
- **项目级上下文强隔离**：所有会话槽位（`<project_root>::<slot>`）、交接状态与工作区沙盒均按项目绝对路径隔离，多项目并行不串台。
- **动态活跃心跳 + 后台异步任务（零总时长硬截断）**：单次 MCP 调用安全等待 `wait_seconds`（默认 120s，上限 150s），长任务自动转后台；只要 Codex 持续输出事件/命令/文件活动就不会被误杀，由动态空闲看门狗（`idle_timeout_seconds` 默认 300s）兜底。
- **中途断点零丢失 + 额度耗尽双路径容灾**：
  - 实时采集 `edited_files`、`commands_run`、`interim_messages` 及排除原有脏文件后的 `workspace_delta`；
  - 遇到 `quota_exhausted` 时暂停并自动解析额度恢复时间，提供 **Option A（暂停并定时自动探活续跑原会话）** 与 **Option B（Antigravity 基于断点无缝接管，后续额度恢复时自动注入接管变更与 `git diff` 交还 Codex）**。
- **双模型背靠背头脑风暴（`codex-brainstorm`）**：全程 `read-only`、使用独立槽位 `brainstorm-<topic>`，通过「背靠背并行独立提案 → 反迎合交叉辩论 → 共识/分歧决策表」挖掘单模型盲区。
- **零外部依赖**：纯 Node.js 标准库实现，无需 `npm install`，直接复用本机官方 `codex exec` 二进制与登录态（无反代、无凭证提取）。

---

## 环境要求

1. **Antigravity**（桌面端或 CLI）
2. **Node.js ≥ 18**
3. **OpenAI Codex CLI**（任选一种）：
   - 独立安装的 `codex` CLI（`codex login` 登录订阅，或配置 `CODEX_API_KEY`）；
   - macOS 版 `ChatGPT.app` / `Codex.app` 内置的 `codex` CLI（插件会自动探测路径）。

---

## 快速安装

### 方式一：一键脚本安装（推荐，自动适配本机 `node` 与 `codex` 路径）

```bash
git clone https://github.com/freedomxlp/codex-collab-for-Antigravity.git
cd codex-collab-for-Antigravity
./install.sh
```

如需单独为 Antigravity MCP 指定默认模型与推理强度（不影响你 Codex 客户端自己的默认配置）：

```bash
./install.sh --model gpt-6.2-sol --effort high
```

### 方式二：直接克隆到 Antigravity 插件目录

如果你的系统 `node` 与 `codex` 已在 GUI 环境变量 `PATH` 中，也可以直接克隆：

```bash
git clone https://github.com/freedomxlp/codex-collab-for-Antigravity.git \
  ~/.gemini/config/plugins/codex-collab
```

安装完成后，**重启 Antigravity**（或在 Plugins Manager 中重新加载 **Codex Collab**）即可生效。

---

## 目录结构

```text
codex-collab-for-Antigravity/
├── plugin.json                        # Antigravity 插件清单 (v1.4.0)
├── mcp_config.json                    # 通用 MCP stdio 服务配置模板
├── install.sh                         # 跨环境一键安装/升级脚本（保留已有 .state/）
├── README.md                          # 英文说明文档
├── README.zh-CN.md                    # 简体中文说明文档
├── rules/
│   └── AGENTS.md                      # 常驻协作与额度容灾规则（插件启用时自动生效）
├── skills/
│   ├── codex-collab/SKILL.md          # 分工、异步并行、暂停续跑与接管交还 SOP
│   └── codex-brainstorm/SKILL.md      # 背靠背多模型头脑风暴与反迎合辩论 SOP
└── server/
    ├── codex-mcp-server.mjs           # 零依赖 Node.js MCP Server
    └── codex-mcp-server.test.mjs      # 11 项全流程集成测试
```

---

## 提供的 8 个 MCP 工具

| 工具 | 用途 | 关键特性 |
| :--- | :--- | :--- |
| `codex_run` | 结构化派发任务（`goal`、`constraints`、`context_files`、`sandbox`、`worktree`、`wait_seconds`） | 默认 120s 自动转后台；动态心跳无总时长上限；失败附带断点 `partial_work` |
| `codex_job` | 后台任务管理（`wait` / `status` / `list` / `cancel`） | 安全长轮询（≤150s）、实时存活与活动观测、优雅取消 |
| `codex_review` | 只读代码审查（`uncommitted` / `base` / `commit` + 自定义 `focus`） | 每次全新独立只读会话，避免先入为主 |
| `codex_resume` | 按 `session_id` 或项目内 `session_name` 继续多轮对话 | 保留同子任务上下文，支持自动转后台 |
| `codex_fork` | 从已有会话分叉出新线程探索备选方案 | 不污染原会话上下文 |
| `codex_handoff` | 查看/决策/记录交接状态（`get` / `choose_wait` / `confirm_takeover` / `record_takeover` / `complete_return`） | `get` 零额度消耗；持久化断点与接管进度 |
| `codex_health` | 轻量 `--ephemeral` 只读探活，检测额度是否恢复并刷新 `git diff` | 同时支持暂停等待恢复与接管恢复 |
| `codex_sessions` | 列出或重置项目级命名会话槽位 | 中断时亦保留 `session_id` 便于续跑 |

---

## 可选环境变量配置

在已安装的 `~/.gemini/config/plugins/codex-collab/mcp_config.json` 的 `env` 字段中可按需配置：

| 变量名 | 说明 |
| :--- | :--- |
| `CODEX_BIN` | 手动指定 `codex` 可执行文件绝对路径（留空则自动探测） |
| `CODEX_DEFAULT_MODEL` | 仅针对 MCP 覆盖默认模型（留空则沿用 `~/.codex/config.toml`） |
| `CODEX_DEFAULT_REASONING_EFFORT` | 覆盖默认推理强度（`low` / `medium` / `high` / `xhigh` / `max` / `ultra`） |
| `CODEX_API_KEY` | 若需走 OpenAI API 按量计费（高频自动化/团队场景推荐），在此配置 API Key |

---

## 本地测试

```bash
node server/codex-mcp-server.test.mjs
```

测试脚本全部使用隔离的 mock Codex 与临时目录，**不消耗任何真实 Codex 额度**，也不会触碰你现有的 `.state/` 数据。

---

## 隐私与使用说明

- 运行时产生的会话映射、交接记录和后台任务日志仅保存在本机插件目录的 `.state/` 下，已被 `.gitignore` 忽略，切勿手动提交到公开仓库。
- 本插件仅调用本机官方 `codex` CLI 可执行文件，不采集、不反代、不上传任何登录凭证；个人订阅使用请遵守 OpenAI 服务条款，保持正常个人开发频率（高频自动化流水线建议配置 `CODEX_API_KEY`）。

---

## 开源协议

[MIT](./LICENSE)
