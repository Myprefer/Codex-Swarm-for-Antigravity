# Codex Swarm for Antigravity

[English](./README.md) | [简体中文](./README.zh-CN.md)

在 Google Antigravity 中直接编排多个 OpenAI Codex Worker（插件名：`codex-swarm`）。

## 功能

- **默认单 Session 连续对话，按需扩展多子 Agent**：默认复用同一个持久化 Codex 会话进行多轮连续对话（完整保留上下文）；仅当你明确要求使用多子 Agent / 并行协作时，才拉起多个命名 worker 并自动路由 `@worker` / `@all`。
- **Codex Desktop App / VS Code 实时可见与接管**：直连本机共享 `codex app-server` 守护进程（不使用 `codex exec`），所有会话均为 `source: "vscode"`，可在 Codex App / VS Code / TUI 实时查看流式进度并随时人工接管。
- **灵活会话管理**：支持新建、接入已有 Codex App / VS Code 会话（`adopt`）、分叉会话（`fork`），并可按角色指定不同模型与推理强度。
- **执行中动态控制**：支持中途插话（`turn/steer`）、优雅中断（`turn/interrupt`）以及保留上下文动态切换模型。
- **可选 Git Worktree 隔离**：支持共享项目目录（`inherit`）或按 worker 独立分支隔离（`worktree`）并发修改。
- **内置侧栏实时看板**：提供 **Board**（消息流）、**Members**（实时活动状态与一键复制 Codex Thread ID）、**Graph**（`@mention` 关系图与回放）、**Raw** 四个视图。
- **零外部依赖**：纯 Node.js（≥ 18），MIT 协议。

## 安装方式

### 环境要求

- Google Antigravity
- Node.js ≥ 18
- 已安装并登录 OpenAI Codex CLI（`codex login status`）

### 推荐：一键安装脚本

自动将插件安装到 `~/.gemini/config/plugins/codex-swarm`，并写入本机 `node` 绝对路径，避免桌面端未加载 `nvm` / `fnm` / `Homebrew` 环境变量时无法启动：

```bash
git clone https://github.com/Myprefer/Codex-Swarm-for-Antigravity.git
cd Codex-Swarm-for-Antigravity
npm run install-plugin
```

卸载：

```bash
npm run uninstall-plugin
```

### 直接克隆（当系统全局 `PATH` 已包含 `node` 时）

```bash
git clone https://github.com/Myprefer/Codex-Swarm-for-Antigravity.git \
  ~/.gemini/config/plugins/codex-swarm
```

安装后 Antigravity 会在下一轮对话自动加载 `codex-swarm` 插件，可在会话顶部 `+` 菜单打开 **Codex Swarm** 侧栏看板。
