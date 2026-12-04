---
name: codex-swarm
description: Run and manage persistent OpenAI Codex sessions via the `codex-swarm` MCP tools. Defaults to a single persistent Codex session for continuous multi-turn work; only spawns multiple subagent workers when the user explicitly asks for multiple subagents or parallel workers.
---

# Codex Swarm

Always use the `codex_swarm_*` MCP tools (not terminal `codex` commands) when delegating work to Codex.

## Default: Single Persistent Session

Unless the user explicitly asks for multiple subagents or parallel Codex workers, use one persistent Codex session per workspace:

1. **Reuse an active session first**:
   - Call `codex_swarm_list` or `codex_swarm_status` to check if an active session already exists for the target directory.
   - If one exists, continue the conversation on the same session via `codex_swarm_steer(message)` (or `codex_swarm_post` mentioning `@codex`), then call `codex_swarm_wait`. Do not create a new swarm or spawn another worker for follow-up turns.
2. **Start once if none exists**:
   - Call `codex_swarm_create(title, cwd)` and `codex_swarm_add(brief)` (worker name defaults to `codex`, `workspace_mode` defaults to `"inherit"`).
   - To continue an existing Codex session instead of starting fresh, list threads with `codex_swarm_threads` and pass `adopt_thread_id` to `codex_swarm_add`.
   - Call `codex_swarm_wait` for the reply.
3. **Keep the session alive**:
   - Do not call `codex_swarm_kill` after finishing a turn unless the user asks to end or reset the session.

## Multi-Subagent Mode (Opt-in Only)

Only spawn multiple named workers when the user explicitly requests multiple subagents or parallel execution:

1. Call `codex_swarm_add` with distinct lowercase names (e.g. `backend`, `frontend`, `reviewer`) and optional per-worker `model`, `effort`, and `sandbox` (`"read-only"` for reviewers/researchers).
2. Keep `workspace_mode: "inherit"` when workers own disjoint files or do read-only work; use `workspace_mode: "worktree"` when parallel workers may edit overlapping files.
3. Workers can coordinate via `@<worker>` mentions or report to `@coordinator`.
4. Before cleaning up worktree workers, review or report their branch changes. Leave `codex_thread_action` at `"keep"` unless the user explicitly asks to archive or delete Codex threads.

## Waiting and Controls

- Wait with `codex_swarm_wait` (`wait_for: "all_idle"` or `"any_post"`); do not poll `codex_swarm_status` in a loop.
- Use `codex_swarm_steer` for follow-up turns or mid-turn corrections, `codex_swarm_interrupt` to stop an in-flight turn, `codex_swarm_model` to switch model/effort on the same session, and `codex_swarm_models` to check available models.
