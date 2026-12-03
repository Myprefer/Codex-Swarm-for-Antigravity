---
name: codex-swarm
description: Orchestrate multiple OpenAI Codex workers from Antigravity via the shared Codex app-server daemon so every worker session is live and visible in Codex Desktop App, VS Code extension, and the Codex Swarm Board side pane. Use when the user asks to run a Codex swarm, delegate parallel tasks to Codex agents, coordinate multiple Codex sessions, or inspect/manage Codex Swarm workers.
---

# Codex Swarm Coordinator Guide

You have access to the `codex-swarm` MCP server (`codex_swarm_*` tools) and the **Codex Swarm** live side-pane UI.

Every worker spawned by `codex_swarm_add` runs on the user's **shared `codex app-server` daemon** (`$CODEX_HOME/app-server-control/app-server-control.sock`, never `codex exec`), which guarantees:
- Every worker thread automatically gets `source: "vscode"` and a clear display title `[Swarm] <worker> — <title>`.
- Once its initial brief turn starts, the thread immediately appears in **Codex Desktop App**, **VS Code Codex Extension**, and `codex` TUI — users can open it live at any time to inspect diffs/commands or type directly to take over.
- All board messages, member states, live tool/reasoning activity, and `@mention` graph edges stream into the **Codex Swarm** side pane.

## Standard Workflow

1. **Discover available models (optional)**:
   Call `codex_swarm_models` to inspect the models and reasoning effort levels available on the user's logged-in Codex daemon.

2. **Create a swarm**:
   Call `codex_swarm_create` with:
   - `title`: short descriptive goal (e.g. `"Auth refactor & test suite"`)
   - `cwd`: absolute path of the target project directory (Codex Desktop App & VS Code group threads by `cwd`)
   - `conversation_id`: current Antigravity conversation ID if available, so the board side pane binds to this conversation automatically.

3. **Spawn, adopt, or fork Codex workers**:
   Call `codex_swarm_add` for each worker:
   - `name`: lowercase roster name (`[a-z0-9_-]`, e.g. `backend`, `frontend`, `reviewer`)
   - `brief`: clear assignment covering scope, owned files, acceptance criteria, and reminding the worker to address `@coordinator` (or `@<teammate>` on handoff)
   - `model` / `effort`: optional per-worker model and reasoning effort
   - `workspace_mode`:
     - `"inherit"` (default): works directly in `cwd` (immediately listed under the active workspace folder in VS Code / Codex App; ideal for disjoint files or read-only review)
     - `"worktree"`: isolates the worker in a dedicated git worktree and branch (`codex-swarm/<swarm>/<worker>`) for conflict-free parallel edits
   - `sandbox`: `"workspace-write"` (default) or `"read-only"` for reviewers/researchers
   - `approval_policy`: `"never"` (default for unattended runs) or `"on-request"` (pauses for approval in Codex App / VS Code)
   - Tip: Pull an existing Codex Desktop / VS Code conversation into the swarm with `codex_swarm_threads` + `adopt_thread_id`, or fork an active worker with `fork_from_worker`.

4. **Wait cleanly without polling**:
   Call `codex_swarm_wait` (`wait_for: "any_post"`, `"mentions"`, or `"all_idle"`, `timeout_seconds: 90–180`) instead of polling `codex_swarm_status` in a loop.
   - Completed worker turns are automatically posted to `board.jsonl` and returned by `codex_swarm_wait`.
   - Worker-to-worker `@mentions` automatically wake the mentioned worker (guarded by a 6-hop limit before pausing for coordinator review).

5. **Follow up, steer, or switch models**:
   - `codex_swarm_post`: post to the board as coordinator (`@worker` / `@all` triggers or steers mentioned workers).
   - `codex_swarm_steer`: inject a mid-turn instruction into an actively running Codex worker (`turn/steer`).
   - `codex_swarm_interrupt`: gracefully halt an active turn (`turn/interrupt`).
   - `codex_swarm_model`: change a worker's model or effort for subsequent turns while preserving thread context.

6. **Wrap up cleanly**:
   - If workers used `workspace_mode: "worktree"`, review their branches/diffs and merge or report branch names before removing worktrees.
   - Call `codex_swarm_kill` with `codex_thread_action: "keep"` (default) so finished Codex threads stay visible in Codex Desktop App and VS Code for inspection. Only use `"archive"` or `"delete"` when the user explicitly requests removing them from Codex history.
