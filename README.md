# Codex Plugin for Antigravity & `agy` CLI (`codex-plugin-agy`)

将 [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) 的核心能力原生移植为 **Antigravity（App / IDE）** 与 **`agy` CLI** 插件，通过**零外部依赖的本地 stdio MCP Server** 包装本地 `codex app-server`，三端（Antigravity 2.0、Antigravity IDE、`agy` CLI）一次安装即可共用。

## 架构特点

- **零运行时外部依赖**：纯 Node.js（>= 18.18）ESM，插件目录无需 `npm install` 即可直接安装运行。
- **内置 MCP Server + 进程内热连接池**：
  - MCP Server 由 Antigravity / `agy` 托管生命周期，在进程内为每个工作区维护一个可复用的 `codex app-server` 热连接（空闲 15 分钟自动回收），并发任务时自动派生独立子进程，彻底替代跨进程 Unix Socket / Windows Named Pipe Broker。
  - 全部工具通过结构化 JSON 传参，避免 Windows PowerShell / cmd 引号转义问题。
  - 会话结束时自动中断未完成的后台 Turn 并优雅关闭所有子进程，不产生孤儿进程。
- **原生 Antigravity 生态适配**：
  - 根目录 `plugin.json`、`mcp_config.json`、`hooks.json`、`rules/AGENTS.md`、`agents/codex-rescue.md`、`skills/*/SKILL.md` 全部通过 `agy plugin validate --strict` 严格校验。
  - `Stop` Review Gate 适配 Antigravity 严格 camelCase protojson 协议（`decision: "continue"` + `continuationActive` 防死循环保护 + `transcriptPath` 解析）。
  - 支持将 Antigravity `transcript.jsonl` 与上下文摘要交接为持久化 Codex 线程（返回 `codex resume <threadId>`），同时兼容导入 Claude Code `~/.claude/projects/*.jsonl`。

## 提供的 MCP 工具（9 个）

| 工具名 | 作用 |
| :--- | :--- |
| `codex_setup` | 检查 `node` / `npm` / `codex` 安装与登录状态，开关 Stop-time Review Gate |
| `codex_review` | 只读标准 Codex 代码评审（内置 `review/start`，支持工作区与分支对比、前后台运行） |
| `codex_adversarial_review` | 只读对抗性设计/风险评审（自适应 `inline-diff` / `self-collect`，按严重度排序输出） |
| `codex_rescue` | 委托 Codex 排查、修复或实现任务（持久化线程，支持 `write`、`resume_last`、`model`/`spark`、`effort`、`background`） |
| `codex_resume_candidate` | 查询当前会话是否存在可续接的 Codex 历史任务线程 |
| `codex_job_status` | 查看当前工作区活跃与历史任务状态，支持对单任务 `wait: true` 等待完成 |
| `codex_job_result` | 获取已完成任务的完整结果及 `codex resume <threadId>` |
| `codex_job_cancel` | 通过 `turn/interrupt` 优雅中断并取消后台任务 |
| `codex_transfer` | 将 Antigravity 会话（或 Claude JSONL）迁移至持久化 Codex 线程 |

## 前置要求

- Node.js >= 18.18
- 本地已安装并登录 Codex CLI：
  ```bash
  npm install -g @openai/codex
  codex login
  ```

## 安装到 Antigravity & `agy`

### 方式 A：使用 `agy` CLI 安装（推荐，Antigravity App / IDE / `agy` 自动共享）

```bash
agy plugin validate ./plugins/codex --strict
agy plugin install ./plugins/codex
```

### 方式 B：手动复制到全局插件目录

将 `plugins/codex` 目录复制（或软链接）到：
- Windows: `%USERPROFILE%\.gemini\config\plugins\codex`
- macOS / Linux: `~/.gemini/config/plugins/codex`

## 开发与测试

```bash
# 运行离线端到端测试（包含 Fake Codex App Server 夹具、MCP 协议测试与 Stop Hook 协议测试）
npm test

# 严格校验 Antigravity 插件结构
npm run validate
```

## 目录结构

```text
codex-plugin-agy/
├── package.json
├── README.md
├── tests/
│   ├── fake-codex-fixture.mjs    # 跨平台（Windows/Unix）Fake Codex App Server 状态机
│   ├── mcp-server.test.mjs       # MCP 协议、9 个工具、后台取消与连接池复用端到端测试
│   └── stop-hook.test.mjs        # Antigravity Stop Hook protojson 契约与防循环测试
└── plugins/codex/                # 可直接安装的独立插件包（零外部依赖）
    ├── plugin.json
    ├── mcp_config.json
    ├── hooks.json
    ├── assets/logo.svg
    ├── rules/AGENTS.md
    ├── agents/codex-rescue.md
    ├── prompts/
    ├── schemas/
    ├── skills/
    │   ├── codex-review/
    │   ├── codex-rescue/
    │   ├── codex-jobs/
    │   ├── codex-setup/
    │   ├── codex-transfer/
    │   └── gpt-5-4-prompting/
    └── scripts/
        ├── mcp-server.mjs
        ├── stop-review-gate-hook.mjs
        └── lib/
```
