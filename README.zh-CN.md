# Codex Swarm for Antigravity

[English](./README.md) | [简体中文](./README.zh-CN.md)

**在 Google Antigravity 中直接编排多个活的 OpenAI Codex Worker——所有会话都会实时出现在 Codex Desktop App、VS Code Codex 插件以及右侧的 Codex Swarm 实时看板中。**

> Antigravity 插件名：`codex-swarm` · 零第三方 npm 依赖 · 纯 Node.js（≥ 18）· MIT 协议

---

## 为什么做这个插件？

Antigravity 原生 `/swarm` 只能拉起 Antigravity 自己的会话和模型目录；而如果简单地用命令行调用 `codex exec`，创建的会话在 Codex 数据库中会被打上 `source: "exec"` 标记，**默认会被 Codex Desktop App 和 VS Code 插件过滤隐藏**，也无法中途插话（`turn/steer`）。

**Codex Swarm for Antigravity** 通过 RFC 6455 WebSocket + JSON-RPC 2.0 直连本机共享的 **`codex app-server` 守护进程**（`$CODEX_HOME/app-server-control/app-server-control.sock`），彻底打通可视化协作体验：

| 能力对比 | 调用 `codex exec` | **Codex Swarm for Antigravity** |
| :--- | :---: | :---: |
| Codex Desktop App / VS Code 侧边栏可见 | ❌ 被过滤（`source: exec`） | ✅ 实时可见（`source: vscode`） |
| 在 Codex 界面实时看流式输出与 Diff | ❌ 不支持 | ✅ 共享同一 Daemon，实时同步 |
| 随时在 Codex App / VS Code 人工接管 | ❌ 不支持 | ✅ 无缝接管（100% 标准干净线程） |
| 执行中途插话（`turn/steer`）与中断 | ❌ 不支持 | ✅ 原生支持 |
| 接入或分叉已有 Codex 会话 | ❌ 不支持 | ✅ 支持 `adopt_thread_id` / `fork_from_worker` |
| 共享留言板、`@mention` 自动唤醒与交互图谱 | ❌ 无 | ✅ 内置 Antigravity 侧栏实时看板 |
| 可选按 Worker 隔离 `git worktree` | 手动 | ✅ 一键开启（`workspace_mode: "worktree"`） |

---

## 架构概览

```text
Antigravity 协调者（Gemini / Claude）
        │  MCP stdio（14 个 codex_swarm_* 工具）
        ▼
server/mcp_server.mjs ──► server/orchestrator.mjs ──► ~/.gemini/antigravity/codex-swarm/
                                │  ▲                    ├── index.json
      RFC 6455 WebSocket (UDS)  │  │ 实时事件流         └── swarms/<id>/
                                ▼  │                        ├── members.json
                 共享 Codex app-server 守护进程             ├── board.jsonl
            (~/.codex/app-server-control/*.sock)            └── transcripts/<tid>.jsonl
                    │                     │                             │
                    ▼                     ▼                             ▼ (HTTP 轮询)
            Codex Desktop App      VS Code 插件             sidecars/codex_swarm_board/
            （实时可见、可接管）   （实时可见、可接管）     （Antigravity 侧栏看板 UI）
```

### 核心设计原则
- **绝不调用 `codex exec`**：直接连接与 Codex Desktop App / VS Code 插件相同的共享守护进程套接字（若尚未启动则自动调用 `codex app-server daemon start`），避免 SQLite 锁冲突，天然具备 `source: "vscode"`。
- **不污染线程，随时人工接管**：刻意不往 Codex 线程持久化注入私有 `dynamicTools`，确保即使关闭 Antigravity 或结束 Swarm，每个 worker 依然是 100% 标准的 Codex 会话，随时可以在 Codex App / VS Code 里继续对话。
- **清晰命名**：每个 worker 线程自动命名为 `[Swarm] <worker> — <任务标题>`，在侧边栏一眼可辨。
- **零外部依赖**：MCP Server 与 Sidecar 看板全部只依赖 Node.js 原生模块，装完即跑。

---

## 环境要求

1. **Google Antigravity**（App / CLI / IDE）
2. **Node.js ≥ 18**
3. 本机已安装并登录 **OpenAI Codex CLI**（执行 `codex login status` 确认为已登录状态）

---

## 安装方式

### 推荐：一键安装脚本

安装脚本会将插件运行时文件安装到 `~/.gemini/config/plugins/codex-swarm`，并自动写入本机当前 `node` 的绝对路径到 `mcp_config.json` 与 `sidecar.json`（解决桌面端 GUI 启动时未加载 `nvm`/`fnm`/`Homebrew` 环境变量导致找不到 `node` 的常见问题）：

```bash
git clone https://github.com/<your-org>/codex-swarm-for-antigravity.git
cd codex-swarm-for-antigravity
npm run install-plugin
```

卸载：

```bash
npm run uninstall-plugin
```

### 直接克隆安装（当系统全局 `PATH` 已包含 `node` 时）

仓库根目录本身就是完整的 Antigravity 插件结构，也可以直接克隆到插件目录：

```bash
git clone https://github.com/<your-org>/codex-swarm-for-antigravity.git \
  ~/.gemini/config/plugins/codex-swarm
```

安装完成后 Antigravity 会在下一轮对话自动加载 `codex-swarm` 插件（无需重启）。可在会话顶部 `+` 菜单打开右侧 **Codex Swarm** 实时看板。

---

## 使用示例

安装好后，直接用自然语言指挥 Antigravity 即可：

- **多 Worker 并行开发 + 审查**
  > 用 `codex-swarm` 在 `/你的项目路径` 启动两个 Codex worker：`backend`（`gpt-6.2-sol`，开 `worktree` 隔离）负责实现 OAuth Token 刷新；`reviewer`（`gpt-6-luna`，`read-only`）负责安全审查与测试核验。
- **把现有 Codex App / VS Code 会话拉进 Swarm**
  > 用 `codex-swarm` 列出我最近的 Codex 会话，把 `auth-refactor` 这个线程接入为 `lead`，再新开一个 `tests` worker 和它配合补全单测。
- **中途插话与动态换模型**
  > 给正在运行的 `@backend` 中途插话要求兼容 v1 token；把 `@reviewer` 的模型切到 `gpt-6.2-astra`（`high` effort）。

---

## MCP 工具一览

| 工具名 | 作用 |
| :--- | :--- |
| `codex_swarm_models` | 查询共享 Codex Daemon 当前账号的全部可用模型与推理强度 |
| `codex_swarm_threads` | 列出 Codex App / VS Code 里可见的最近会话，便于接入或分叉 |
| `codex_swarm_create` | 创建新的 Codex Swarm 并绑定目标项目 `cwd` |
| `codex_swarm_list` | 列出本机所有 Codex Swarm 及其活跃 worker 数量 |
| `codex_swarm_add` | 在共享 Daemon 上新建（或通过 `adopt_thread_id` 接入 / `fork_from_worker` 分叉）Codex worker |
| `codex_swarm_post` | 以协调者身份发消息到共享板；包含 `@worker` 或 `@all` 会自动唤醒或中途 `turn/steer` |
| `codex_swarm_read` | 读取共享留言板（`board.jsonl`）消息 |
| `codex_swarm_wait` | 事件驱动等待（`any_post` / `mentions` / `all_idle`），不空转轮询 |
| `codex_swarm_status` | 查看所有成员状态、Codex Thread ID 与标题、worktree 分支脏状态及板子进度 |
| `codex_swarm_steer` | 对正在执行的 worker 发起 `turn/steer` 中途指令注入 |
| `codex_swarm_interrupt` | 通过 `turn/interrupt` 优雅中断正在运行的轮次 |
| `codex_swarm_model` | 保留上下文为 worker 切换后续轮次的模型或推理强度 |
| `codex_swarm_kill` | 结束 worker（默认 `keep` 保留 Codex 线程便于在 App/VS Code 复盘，也可选 `archive`/`delete` 及清理 worktree） |
| `codex_swarm_delete` | 删除 Swarm 看板记录（默认保留 Codex 历史线程） |

---

## 侧栏实时看板

内置的 `codex_swarm_board` Sidecar 自动适配 Antigravity 明暗主题，提供 4 个视图：

- **Board**：实时消息流、`@mention` 高亮、可点击 `#seq` 跳转、搜索、成员过滤与自动滚动置底，支持多 Swarm 切换。
- **Members**：按 `working` / `waiting` / `killed` 排序，实时流光展示 Codex 当前执行的命令/改文件/思考状态、模型与 worktree 分支标签，支持一键复制 Codex Thread ID。
- **Graph**：交互式 SVG `@mention` 有向关系图与时间轴回放（上一步 / 播放 / 下一步 / 拖拽进度条 / Live）。
- **Raw**：查看和复制原始 `members.json` 与 `board.jsonl`。

也可以在浏览器里独立运行看板调试：

```bash
ANTIGRAVITY_SIDECAR_WEB_PORT=8095 npm run board
# 浏览器打开 http://127.0.0.1:8095/
```

---

## 安全配置与防失控机制

- **环境变量**：
  - `CODEX_HOME`：自定义 Codex 配置目录（默认 `~/.codex`）。
  - `CODEX_BIN`：显式指定 `codex` 可执行文件路径。
  - `CODEX_SWARM_DATA_DIR`：自定义 Swarm 状态存储目录（默认 `~/.gemini/antigravity/codex-swarm`）。
- **沙箱与审批**：
  - 默认 `sandbox: "workspace-write"` + `approval_policy: "never"` + `approvals_reviewer: "auto_review"`，保证多 worker 并发不卡死；
  - 审查类 worker 推荐设为 `sandbox: "read-only"`；
  - 需要人工审批时可设为 `approval_policy: "on-request"`，审批请求会同步出现在 Codex App / VS Code，同时在 Swarm 看板提示。
- **防死循环保护**：worker 之间连续互相 `@mention` 自动唤醒默认最多连跳 6 次，超出后暂停并交回协调者裁决。

---

## 开发与测试

```bash
# 运行离线单元测试（Mock Unix Socket Daemon、持久化、编排器、MCP 握手、看板 API，零 Token 消耗）
npm test

# 运行真实共享 Codex Daemon 端到端冒烟测试（会自动清理临时测试线程）
npm run test:e2e
```

---

## 开源协议

[MIT](./LICENSE)
