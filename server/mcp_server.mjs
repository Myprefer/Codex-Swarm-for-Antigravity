#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio server for the `codex-swarm` Antigravity plugin.
 *
 * Exposes `codex_swarm_*` tools that orchestrate live Codex threads via the
 * shared `codex app-server` daemon (`source: "vscode"`), keeping every worker
 * session visible and take-over-ready in Codex Desktop App and VS Code.
 */
import readline from 'node:readline';
import { CodexSwarmOrchestrator } from './orchestrator.mjs';

const SERVER_INFO = { name: 'codex-swarm', version: '0.1.0' };
const PROTOCOL_VERSION = '2024-11-05';

const orchestrator = new CodexSwarmOrchestrator();
orchestrator.on('internalError', (err) => {
  process.stderr.write(`[codex-swarm] internal error: ${err?.stack || err}\n`);
});

const TOOLS = [
  {
    name: 'codex_swarm_models',
    description:
      'List all Codex models currently available on the local shared Codex daemon (e.g. gpt-6.2-sol, gpt-6.2-astra, gpt-6-luna) along with supported reasoning effort levels.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'codex_swarm_threads',
    description:
      'List recent interactive Codex threads visible in Codex Desktop App / VS Code on the shared daemon. Useful if you want to adopt or fork an existing Codex session into a swarm.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Optional exact working directory filter.' },
        limit: { type: 'integer', description: 'Max number of threads to return (default 20).' },
      },
    },
  },
  {
    name: 'codex_swarm_create',
    description:
      'Create a new Codex Swarm backed by the shared Codex daemon and a Swarm Board data directory. Call this before adding Codex workers.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short human-readable title for the swarm.' },
        cwd: {
          type: 'string',
          description: 'Absolute path of the target project workspace. Codex App / VS Code groups sessions by this directory.',
        },
        conversation_id: {
          type: 'string',
          description: 'Optional Antigravity coordinator conversation ID so the Codex Swarm Board side pane auto-binds to this conversation.',
        },
      },
      required: ['title', 'cwd'],
    },
  },
  {
    name: 'codex_swarm_list',
    description: 'List all local Codex Swarms with their IDs, titles, working directories, and active worker counts.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'codex_swarm_add',
    description:
      'Add a Codex worker on the shared Codex daemon (never `codex exec`). Every worker gets `source: "vscode"`, a `[Swarm] <name>` thread title, and appears live in Codex Desktop App & VS Code. DEFAULT: use a single persistent worker (name defaults to "codex") and continue multi-turn conversation on it via codex_swarm_steer / codex_swarm_post; only spawn multiple workers when the user explicitly requests multi-subagent / parallel workers.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID (defaults to the latest active swarm).' },
        name: {
          type: 'string',
          description: 'Worker roster name: lowercase [a-z0-9_-], starting with a-z or 0-9, max 24 chars (defaults to "codex" for single-session mode; e.g. backend/reviewer for explicit multi-subagent mode).',
        },
        brief: {
          type: 'string',
          description: 'Initial assignment posted to the shared board as `@<name> ...` and immediately dispatched as the first turn (which materializes the thread in Codex App / VS Code).',
        },
        model: {
          type: 'string',
          description: 'Optional Codex model ID from codex_swarm_models (omit to use Codex default).',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: 'Optional reasoning effort level for this worker.',
        },
        cwd: {
          type: 'string',
          description: 'Optional override working directory (defaults to the swarm cwd).',
        },
        workspace_mode: {
          type: 'string',
          enum: ['inherit', 'worktree'],
          description:
            '"inherit" (default): work directly in the project cwd (shows under the exact same workspace folder in VS Code / Codex App). "worktree": isolate in a dedicated git worktree branch for conflict-free parallel edits.',
        },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Codex sandbox mode (default: "workspace-write").',
        },
        approval_policy: {
          type: 'string',
          enum: ['never', 'on-request', 'untrusted'],
          description: 'Approval policy (default: "never" for unattended runs; use "on-request" to approve in Codex App / VS Code).',
        },
        approvals_reviewer: {
          type: 'string',
          enum: ['auto_review', 'user'],
          description: 'Who reviews escalations (default: "auto_review").',
        },
        adopt_thread_id: {
          type: 'string',
          description: 'Optional existing Codex thread UUID to adopt into this swarm instead of creating a new thread.',
        },
        fork_from_worker: {
          type: 'string',
          description: 'Optional existing worker name in this swarm whose Codex thread to fork.',
        },
        fork_thread_id: {
          type: 'string',
          description: 'Optional Codex thread UUID to fork into this new worker.',
        },
      },
      required: ['brief'],
    },
  },
  {
    name: 'codex_swarm_post',
    description:
      'Post a message to the shared swarm board as coordinator to continue multi-turn dialogue on the same persistent Codex thread(s). Any @worker or @all mention automatically wakes (or steers, if busy) the mentioned worker(s) while preserving full prior context.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID (defaults to latest active swarm).' },
        text: { type: 'string', description: 'Message content. Include @<worker> (e.g. @codex) or @all to trigger Codex workers.' },
        steer_if_busy: {
          type: 'boolean',
          description: 'If a mentioned worker is mid-turn, inject via turn/steer (true, default) or queue until turn finishes (false).',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'codex_swarm_read',
    description: 'Read messages from the shared swarm board.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID (defaults to latest active swarm).' },
        since_seq: { type: 'integer', description: 'Return only messages with seq > since_seq (default 0).' },
        limit: { type: 'integer', description: 'Max number of recent messages to return (default 50).' },
      },
    },
  },
  {
    name: 'codex_swarm_wait',
    description:
      'Block cleanly until Codex workers post new updates, @mention coordinator, or all become idle (or until timeout). Use this instead of polling status in a loop.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID (defaults to latest active swarm).' },
        wait_for: {
          type: 'string',
          enum: ['any_post', 'mentions', 'all_idle'],
          description:
            '"any_post" (default): wake on any worker post; "mentions": wake when a worker @mentions coordinator/all (or all go idle); "all_idle": wait until every worker finishes its active turn.',
        },
        since_seq: { type: 'integer', description: 'Baseline sequence number (defaults to current board head).' },
        timeout_seconds: { type: 'integer', description: 'Max wait time in seconds (1-300, default 90).' },
      },
    },
  },
  {
    name: 'codex_swarm_status',
    description:
      'Get current swarm status: every worker state (working/waiting/killed), Codex thread ID & visible name, model, git worktree branch/dirty state, and board head seq.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID (defaults to latest active swarm).' },
      },
    },
  },
  {
    name: 'codex_swarm_steer',
    description:
      'Continue multi-turn dialogue on the same persistent Codex thread (starts a new turn if idle, or injects mid-turn via `turn/steer` if busy) and logs it on the shared board. If only one worker is active, `name` can be omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID (defaults to latest active swarm).' },
        name: { type: 'string', description: 'Target worker name (optional when only one active worker exists).' },
        message: { type: 'string', description: 'Follow-up message or mid-turn steering instruction.' },
      },
      required: ['message'],
    },
  },
  {
    name: 'codex_swarm_interrupt',
    description: 'Gracefully interrupt an active Codex worker turn via `turn/interrupt`. If only one worker is active, `name` can be omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID (defaults to latest active swarm).' },
        name: { type: 'string', description: 'Target worker name (optional when only one active worker exists).' },
      },
    },
  },
  {
    name: 'codex_swarm_model',
    description: 'Switch a Codex worker to another model and/or reasoning effort for subsequent turns while keeping its thread context. If only one worker is active, `name` can be omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID (defaults to latest active swarm).' },
        name: { type: 'string', description: 'Target worker name (optional when only one active worker exists).' },
        model: { type: 'string', description: 'New Codex model ID.' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'], description: 'Optional new reasoning effort.' },
      },
      required: ['model'],
    },
  },
  {
    name: 'codex_swarm_kill',
    description:
      'Retire a worker from the swarm. By default keeps the underlying Codex thread visible in Codex App / VS Code so you can inspect or continue it later.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID (defaults to latest active swarm).' },
        name: { type: 'string', description: 'Worker name to retire.' },
        codex_thread_action: {
          type: 'string',
          enum: ['keep', 'archive', 'delete'],
          description: 'What to do with the underlying Codex thread (default: "keep").',
        },
        remove_worktree: {
          type: 'boolean',
          description: 'Remove isolated git worktree directory if one was created (default: false).',
        },
        delete_branch: {
          type: 'boolean',
          description: 'Also delete the worker git branch when removing worktree (default: false).',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'codex_swarm_delete',
    description: 'Delete a Codex Swarm board record (retires active workers; keeps Codex threads by default unless specified).',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID to delete (defaults to latest).' },
        codex_thread_action: {
          type: 'string',
          enum: ['keep', 'archive', 'delete'],
          description: 'What to do with underlying Codex threads (default: "keep").',
        },
        remove_worktrees: { type: 'boolean', description: 'Remove isolated git worktrees (default: true).' },
        delete_branches: { type: 'boolean', description: 'Delete worker branches too (default: false).' },
      },
    },
  },
];

async function executeTool(name, args = {}) {
  switch (name) {
    case 'codex_swarm_models':
      return { models: await orchestrator.listModels() };
    case 'codex_swarm_threads':
      return { threads: await orchestrator.listDaemonThreads({ cwd: args.cwd || null, limit: args.limit || 20 }) };
    case 'codex_swarm_create':
      return orchestrator.createSwarm({
        title: args.title,
        cwd: args.cwd,
        coordinatorConversationId: args.conversation_id || process.env.ANTIGRAVITY_CONVERSATION_ID || null,
      });
    case 'codex_swarm_list':
      return { swarms: orchestrator.listSwarms() };
    case 'codex_swarm_add':
      return orchestrator.addWorker({
        swarmId: args.swarm_id || null,
        name: args.name || 'codex',
        brief: args.brief,
        model: args.model || null,
        effort: args.effort || null,
        cwd: args.cwd || null,
        workspaceMode: args.workspace_mode || 'inherit',
        sandbox: args.sandbox || 'workspace-write',
        approvalPolicy: args.approval_policy || 'never',
        approvalsReviewer: args.approvals_reviewer || 'auto_review',
        adoptThreadId: args.adopt_thread_id || null,
        forkFromWorker: args.fork_from_worker || null,
        forkThreadId: args.fork_thread_id || null,
      });
    case 'codex_swarm_post':
      return orchestrator.postMessage({
        swarmId: args.swarm_id || null,
        text: args.text,
        steerIfBusy: args.steer_if_busy !== false,
      });
    case 'codex_swarm_read':
      return orchestrator.readBoard({
        swarmId: args.swarm_id || null,
        sinceSeq: Number(args.since_seq) || 0,
        limit: args.limit != null ? Number(args.limit) : 50,
      });
    case 'codex_swarm_wait':
      return orchestrator.waitForEvents({
        swarmId: args.swarm_id || null,
        waitFor: args.wait_for || 'any_post',
        sinceSeq: args.since_seq != null ? Number(args.since_seq) : null,
        timeoutSeconds: args.timeout_seconds != null ? Number(args.timeout_seconds) : 90,
      });
    case 'codex_swarm_status':
      return orchestrator.getStatus({ swarmId: args.swarm_id || null });
    case 'codex_swarm_steer':
      return orchestrator.steerWorker({
        swarmId: args.swarm_id || null,
        name: args.name,
        message: args.message,
      });
    case 'codex_swarm_interrupt':
      return orchestrator.interruptWorker({
        swarmId: args.swarm_id || null,
        name: args.name,
      });
    case 'codex_swarm_model':
      return orchestrator.changeWorkerModel({
        swarmId: args.swarm_id || null,
        name: args.name,
        model: args.model,
        effort: args.effort ?? null,
      });
    case 'codex_swarm_kill':
      return orchestrator.killWorker({
        swarmId: args.swarm_id || null,
        name: args.name,
        codexThreadAction: args.codex_thread_action || 'keep',
        removeWorktree: Boolean(args.remove_worktree),
        deleteBranch: Boolean(args.delete_branch),
      });
    case 'codex_swarm_delete':
      return orchestrator.deleteSwarm({
        swarmId: args.swarm_id || null,
        codexThreadAction: args.codex_thread_action || 'keep',
        removeWorktrees: args.remove_worktrees !== false,
        deleteBranches: Boolean(args.delete_branches),
      });
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function sendJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  // Notifications (no id) require no response.
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      const clientProto = typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION;
      sendJson({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientProto,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === 'ping') {
      sendJson({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendJson({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const result = await executeTool(toolName, toolArgs);
        sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: false,
          },
        });
      } catch (err) {
        sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Error: ${err?.message || String(err)}` }],
            isError: true,
          },
        });
      }
      return;
    }

    sendJson({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    sendJson({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err?.message || String(err) },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[codex-swarm] invalid JSON input: ${err.message}\n`);
    return;
  }
  handleRequest(msg).catch((err) => {
    process.stderr.write(`[codex-swarm] unhandled request error: ${err?.stack || err}\n`);
  });
});

rl.on('close', () => {
  orchestrator.close();
  process.exit(0);
});

process.on('SIGTERM', () => {
  orchestrator.close();
  process.exit(0);
});
process.on('SIGINT', () => {
  orchestrator.close();
  process.exit(0);
});
