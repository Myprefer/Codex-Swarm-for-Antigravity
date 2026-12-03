# Codex Swarm for Antigravity

[English](./README.md) | [简体中文](./README.zh-CN.md)

Orchestrate multiple live OpenAI Codex workers directly from Google Antigravity (`codex-swarm` plugin).

## Features

- **Live visibility in Codex Desktop App & VS Code**: Connects to the local shared `codex app-server` daemon (never `codex exec`), so every worker thread has `source: "vscode"`, appears in real time in Codex Desktop App / VS Code / TUI, and supports seamless human takeover.
- **Multi-worker coordination**: Create swarms, spawn/adopt/fork Codex workers with per-worker models and reasoning effort, route `@worker` / `@all` mentions automatically, and wait on updates without polling.
- **Mid-turn control**: Steer running Codex workers via `turn/steer`, interrupt turns cleanly via `turn/interrupt`, or switch models while preserving thread context.
- **Optional Git worktree isolation**: Run workers directly in your project directory (`inherit`) or in isolated per-worker branches (`worktree`) for conflict-free parallel edits.
- **Built-in Swarm Board side pane**: Real-time Antigravity auxiliary pane with **Board**, **Members** (live activity & one-click Codex thread ID copy), **Graph** (`@mention` topology with replay), and **Raw** views.
- **Zero dependencies**: Pure Node.js (≥ 18), MIT licensed.

## Installation

### Prerequisites

- Google Antigravity
- Node.js ≥ 18
- OpenAI Codex CLI installed and logged in (`codex login status`)

### Recommended (installer script)

Automatically installs the plugin to `~/.gemini/config/plugins/codex-swarm` and pins your local Node binary path for GUI compatibility (`nvm` / `fnm` / `Homebrew`):

```bash
git clone https://github.com/<your-org>/codex-swarm-for-antigravity.git
cd codex-swarm-for-antigravity
npm run install-plugin
```

Uninstall:

```bash
npm run uninstall-plugin
```

### Direct Clone (when `node` is on system `PATH`)

```bash
git clone https://github.com/<your-org>/codex-swarm-for-antigravity.git \
  ~/.gemini/config/plugins/codex-swarm
```

Antigravity auto-loads the `codex-swarm` plugin on the next turn. Open the **Codex Swarm** side pane from the conversation header `+` menu.
