---
name: codex-swarm
description: Run and coordinate OpenAI Codex sessions from Antigravity via the shared Codex app-server daemon so every session stays live and visible in Codex Desktop App, VS Code extension, and the Codex Swarm Board side pane. Defaults to a single persistent Codex session with continuous multi-turn dialogue; only spawns multiple subagent workers when the user explicitly asks for multi-subagent or parallel execution.
---

# Codex Swarm Coordinator Guide

You have access to the `codex-swarm` MCP server (`codex_swarm_*` tools) and the **Codex Swarm** live side-pane UI.

Every Codex session runs on the user's **shared `codex app-server` daemon** (`$CODEX_HOME/app-server-control/app-server-control.sock`, never `codex exec`), which guarantees:
- Every thread automatically gets `source: "vscode"` and a clear display title `[Swarm] <worker> — <title>`.
- Once its first turn starts, the thread immediately appears in **Codex Desktop App**, **VS Code Codex Extension**, and `codex` TUI — users can open it live at any time to inspect diffs/commands or type directly to take over.
- All messages, live tool/reasoning activity, and `@mention` graphs stream into the **Codex Swarm** side pane.

## Mode Selection Rule (IMPORTANT)

### 1. Default Mode: Single Persistent Session (Continuous Multi-Turn)

**Use this mode by default for every request unless the user explicitly asks for multiple subagents / parallel Codex workers.**

1. **Reuse an existing active session first**:
   - Call `codex_swarm_list` (or `codex_swarm_status`) to check if an active swarm for the current workspace already has a persistent worker (default name: `codex`).
   - **If an active session exists**, do **NOT** create a new swarm or spawn another worker. Continue the conversation on the **same Codex thread** by calling `codex_swarm_post` (`@codex ...`) or `codex_swarm_steer` (`message: ...`), then call `codex_swarm_wait`.
2. **Initialize once if no active session exists**:
   - Call `codex_swarm_create` with `title` and target project `cwd` (and `conversation_id` if available).
   - Call `codex_swarm_add` with a single worker (`name: "codex"`, `workspace_mode: "inherit"`, and the user's initial `brief`).
   - Or, if the user wants to continue an existing Codex Desktop / VS Code thread, inspect via `codex_swarm_threads` and pass `adopt_thread_id`.
3. **Keep the session alive across turns**:
   - Wait cleanly via `codex_swarm_wait` (`wait_for: "all_idle"` or `"any_post"`, `timeout_seconds: 90–180`) instead of polling `codex_swarm_status`.
   - Do **not** kill the worker after a single task completes — keep it warm for follow-up turns unless the user asks to reset or end the session.
   - Mid-turn adjustments: use `codex_swarm_steer` (`turn/steer`), `codex_swarm_interrupt` (`turn/interrupt`), or `codex_swarm_model` to change model/effort while keeping the same thread context.

### 2. Multi-Subagent Mode (Opt-in Only)

**Only use this mode when the user explicitly asks for multiple subagents / parallel workers** (e.g. "开多个子 agent", "并行启动两个 Codex", "分别做开发和 review").

1. Call `codex_swarm_create` (if starting a new swarm) and spawn multiple named workers via `codex_swarm_add` (e.g. `backend`, `frontend`, `reviewer`), optionally with role-specific `model` / `effort` and `sandbox` (`"read-only"` for reviewers).
2. Choose `workspace_mode`:
   - `"inherit"` (default): shared project directory when workers own disjoint files or do read-only analysis.
   - `"worktree"`: isolated per-worker git worktree & branch (`codex-swarm/<swarm>/<worker>`) for conflict-free parallel edits.
3. Workers can hand off via `@<teammate>` (guarded by a 6-hop auto-route limit) or report back to `@coordinator`.
4. Before cleaning up worktree workers, review/merge or report their branches. Always default to `codex_thread_action: "keep"` in `codex_swarm_kill` so completed Codex threads stay visible in Codex Desktop App & VS Code unless the user explicitly asks to archive/delete them.

## Optional Model Discovery

Call `codex_swarm_models` whenever you or the user want to check available Codex models and supported reasoning effort levels on the local daemon.
