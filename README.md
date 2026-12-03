# Codex Swarm for Antigravity

[English](./README.md) | [简体中文](./README.zh-CN.md)

**Orchestrate multiple live OpenAI Codex workers directly from Google Antigravity — with every session visible in real time inside Codex Desktop App, the VS Code Codex extension, and a live Swarm Board side pane.**

> Antigravity plugin ID: `codex-swarm` · Zero npm dependencies · Pure Node.js (≥ 18) · MIT License

---

## Why Codex Swarm for Antigravity?

Antigravity's built-in `/swarm` only spawns Antigravity's internal sessions and models. Meanwhile, naive wrappers that shell out to `codex exec` create headless threads tagged `source: "exec"`, which are **hidden by default** in Codex Desktop App and the VS Code Codex extension and cannot be steered mid-turn.

**Codex Swarm for Antigravity** solves both problems by connecting directly to your local **shared `codex app-server` daemon** (`$CODEX_HOME/app-server-control/app-server-control.sock`) over RFC 6455 WebSocket + JSON-RPC 2.0:

| Capability | `codex exec` wrapper | **Codex Swarm for Antigravity** |
| :--- | :---: | :---: |
| Visible in Codex Desktop App & VS Code | ❌ Filtered out (`source: exec`) | ✅ Live & visible (`source: vscode`) |
| Watch streaming diffs / terminal output in Codex UI | ❌ No | ✅ Real-time (same shared daemon) |
| Manual human takeover in Codex App / VS Code | ❌ No | ✅ Seamless (standard clean thread) |
| Mid-turn steering (`turn/steer`) & interrupt | ❌ No | ✅ Built-in |
| Adopt or fork existing Codex App / VS Code threads | ❌ No | ✅ `adopt_thread_id` / `fork_from_worker` |
| Shared message board, `@mention` auto-routing & Graph UI | ❌ No | ✅ Live Antigravity side pane |
| Optional per-worker `git worktree` isolation | Manual | ✅ Built-in (`workspace_mode: "worktree"`) |

---

## Architecture

```text
Antigravity Coordinator (Gemini / Claude)
        │  MCP stdio (14 codex_swarm_* tools)
        ▼
server/mcp_server.mjs ──► server/orchestrator.mjs ──► ~/.gemini/antigravity/codex-swarm/
                                │  ▲                    ├── index.json
      RFC 6455 WebSocket (UDS)  │  │ streaming events   └── swarms/<id>/
                                ▼  │                        ├── members.json
                 Shared Codex app-server daemon             ├── board.jsonl
            (~/.codex/app-server-control/*.sock)            └── transcripts/<tid>.jsonl
                    │                     │                             │
                    ▼                     ▼                             ▼ (HTTP poll)
            Codex Desktop App     VS Code Extension         sidecars/codex_swarm_board/
            (live threads!)       (live threads!)           (Antigravity Aux-Pane UI)
```

### Key Design Decisions
- **Shared Daemon Peer**: Connects directly to the same `app-server-control.sock` daemon used by Codex Desktop App and the VS Code extension (auto-starting `codex app-server daemon start` if not yet running). No SQLite lock contention, no hidden `exec` runs.
- **Clean Takeover**: Intentionally avoids binding persistent custom `dynamicTools` onto Codex threads so that even after you close Antigravity or stop a swarm, every worker thread stays a 100% standard Codex thread you can keep chatting with inside Codex Desktop App or VS Code.
- **Readable Thread Titles**: Every worker thread is named `[Swarm] <worker> — <swarm title>` so you can spot it instantly in Codex sidebars.
- **Zero Dependencies**: Both the MCP server (`server/`) and the Swarm Board sidecar (`sidecars/codex_swarm_board/`) run on Node.js built-ins only (`node:net`, `node:http`, `node:crypto`, `node:fs`, `node:child_process`).

---

## Prerequisites

1. **Google Antigravity** (App, CLI, or IDE)
2. **Node.js ≥ 18**
3. **OpenAI Codex CLI** installed and logged in (`codex login status` should report logged in)

---

## Installation

### Recommended (one-command installer)

The installer copies the runtime plugin bundle to `~/.gemini/config/plugins/codex-swarm` and pins your local Node binary path in `mcp_config.json` and `sidecar.json` so desktop GUI launches (which often omit `nvm`/`fnm`/`Homebrew` from `PATH`) work reliably:

```bash
git clone https://github.com/<your-org>/codex-swarm-for-antigravity.git
cd codex-swarm-for-antigravity
npm run install-plugin
```

To uninstall:

```bash
npm run uninstall-plugin
```

### Direct Clone (when `node` is on system `PATH`)

Because the repository root is itself a valid Antigravity plugin layout (`plugin.json`, `mcp_config.json`, `skills/`, `sidecars/`), you can also clone directly:

```bash
git clone https://github.com/<your-org>/codex-swarm-for-antigravity.git \
  ~/.gemini/config/plugins/codex-swarm
```

Antigravity auto-discovers the `codex-swarm` plugin on the next turn—no restart required. Open the live **Codex Swarm** side pane from the conversation header's `+` menu (or Customizations).

---

## Usage Examples

Once installed, simply prompt Antigravity in natural language:

- **Parallel implementation + review**
  > Use `codex-swarm` in `/path/to/repo`: spin up `backend` (`gpt-6.2-sol`, worktree) to implement OAuth token refresh and `reviewer` (`gpt-6-luna`, read-only) to audit security and test coverage.
- **Adopt an existing VS Code / Codex Desktop thread**
  > List my recent Codex threads with `codex-swarm` and adopt the `auth-refactor` thread as worker `lead` so we can coordinate a second `tests` worker alongside it.
- **Mid-turn steer or model switch**
  > Steer `@backend` to keep backward compatibility with v1 tokens, and switch `@reviewer` to `gpt-6.2-astra` with high effort.

---

## MCP Tool Reference

All tools are served by the `codex-swarm` MCP server (`server/mcp_server.mjs`):

| Tool | Description |
| :--- | :--- |
| `codex_swarm_models` | Query live available Codex models and reasoning effort levels from the shared daemon |
| `codex_swarm_threads` | List recent visible Codex threads (`source: vscode`) to inspect, adopt, or fork |
| `codex_swarm_create` | Create a new swarm board bound to a project `cwd` |
| `codex_swarm_list` | List all local Codex swarms and active worker counts |
| `codex_swarm_add` | Spawn (or adopt via `adopt_thread_id`, or fork via `fork_from_worker`) a Codex worker on the shared daemon |
| `codex_swarm_post` | Post as coordinator; `@worker` / `@all` automatically wakes or steers mentioned workers |
| `codex_swarm_read` | Read messages from the shared `board.jsonl` |
| `codex_swarm_wait` | Event-driven wait (`any_post`, `mentions`, or `all_idle`) without busy polling |
| `codex_swarm_status` | Inspect worker states, Codex thread IDs/names, worktree branches, and board head |
| `codex_swarm_steer` | Send mid-turn guidance to an actively running worker via `turn/steer` |
| `codex_swarm_interrupt` | Gracefully interrupt an active worker turn via `turn/interrupt` |
| `codex_swarm_model` | Switch a worker's model and/or effort for future turns while keeping context |
| `codex_swarm_kill` | Retire a worker (keeps its Codex thread visible in App / VS Code by default; optional `archive`/`delete` and worktree cleanup) |
| `codex_swarm_delete` | Delete a swarm board record (retires active workers; keeps Codex threads by default) |

---

## Swarm Board Side Pane

The bundled `codex_swarm_board` sidecar provides four real-time views styled with Antigravity's native light/dark theme tokens:

- **Board**: Live message stream with `@mention` pills, clickable `#seq` citations, search, per-member filter chips, and auto-follow.
- **Members**: Active / waiting / killed workers with shimmering live activity (shell commands, file edits, reasoning), model + git worktree badges, and one-click Codex thread ID copy.
- **Graph**: Interactive SVG `@mention` topology graph with weighted directed edges and timeline replay (Prev / Play / Next / Scrubber / Live).
- **Raw**: Raw `members.json` and `board.jsonl` viewer with copy support.

You can also run the board standalone in your browser:

```bash
ANTIGRAVITY_SIDECAR_WEB_PORT=8095 npm run board
# Open http://127.0.0.1:8095/
```

---

## Configuration & Safety

- **Environment variables**:
  - `CODEX_HOME`: Custom Codex home directory (default `~/.codex`).
  - `CODEX_BIN`: Explicit path to the `codex` binary (auto-detected if omitted).
  - `CODEX_SWARM_DATA_DIR`: Custom storage root for swarm boards (default `~/.gemini/antigravity/codex-swarm`).
- **Sandbox & approvals**:
  - Defaults to `sandbox: "workspace-write"`, `approval_policy: "never"`, and `approvals_reviewer: "auto_review"` so unattended workers don't stall.
  - For read-only reviewers/auditors, pass `sandbox: "read-only"`.
  - If you want manual confirmation on risky commands, pass `approval_policy: "on-request"` — approval requests appear right inside Codex Desktop App / VS Code and post a notice to the swarm board.
- **Anti-loop guardrail**: Consecutive worker-to-worker `@mention` auto-wakes are capped at 6 hops until the coordinator steps in.

---

## Development & Testing

```bash
# Offline unit tests (mock Unix-socket daemon, store, orchestrator, MCP, board server — zero token cost)
npm test

# Live end-to-end smoke test against your local shared Codex daemon (creates and deletes 1 short test thread)
npm run test:e2e
```

---

## License

[MIT](./LICENSE)
