/**
 * Codex Swarm Orchestrator.
 *
 * Bridges Antigravity (coordinator) with multiple live Codex threads running on
 * the shared `codex app-server` daemon (`source: "vscode"`, visible in Codex
 * Desktop App, VS Code extension, and `codex` TUI).
 *
 * Responsibilities:
 *  - Spawn / adopt / fork Codex workers via shared daemon (never `codex exec`)
 *  - Name every Codex thread `[Swarm] <name> — <title>` for instant UI recognition
 *  - Translate Codex streaming notifications -> Swarm Board compatible transcript.jsonl
 *  - Maintain board.jsonl + members.json and route @mentions / @all between workers
 *  - Support turn/steer (mid-turn steering), turn/interrupt, model switching, and wait()
 */
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { CodexDaemonClient } from './codex_client.mjs';
import { DEFAULT_DATA_ROOT, normalizeWorkerName, SwarmStore } from './swarm_store.mjs';
import {
  createWorkerWorktree,
  getWorktreeStatus,
  removeWorkerWorktree,
} from './worktree.mjs';

const MAX_AUTO_HOPS = 6;

function oneLine(text, maxLen = 96) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1).trimEnd()}…` : s;
}

export function parseMentions(text, rosterNames) {
  const byLower = new Map();
  for (const name of rosterNames) byLower.set(name.toLowerCase(), name);
  const mentions = [];
  const seen = new Set();
  let all = false;
  const re = /(?:^|[^a-zA-Z0-9_-])@([a-zA-Z0-9_-]+)/g;
  for (const m of String(text || '').matchAll(re)) {
    const token = m[1].toLowerCase();
    if (token === 'all') {
      all = true;
      continue;
    }
    const exact = byLower.get(token);
    if (exact && !seen.has(exact)) {
      seen.add(exact);
      mentions.push(exact);
    }
  }
  return { mentions, all };
}

export function describeCodexItem(item) {
  if (!item || typeof item !== 'object') return null;
  switch (item.type) {
    case 'commandExecution': {
      const cmd = Array.isArray(item.command) ? item.command.join(' ') : String(item.command || '');
      return {
        kind: 'tool',
        toolName: 'run_command',
        summary: cmd ? oneLine(`Run: ${cmd}`, 88) : 'Running shell command',
      };
    }
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const firstPath = changes[0]?.path || changes[0]?.file || '';
      const base = firstPath ? path.basename(String(firstPath)) : '';
      const extra = changes.length > 1 ? ` (+${changes.length - 1})` : '';
      return {
        kind: 'tool',
        toolName: 'edit_file',
        summary: base ? oneLine(`Edit ${base}${extra}`, 88) : `Editing ${changes.length || ''} file(s)`.trim(),
      };
    }
    case 'mcpToolCall': {
      const label = [item.server, item.tool].filter(Boolean).join('.');
      return {
        kind: 'tool',
        toolName: label || 'mcp_tool',
        summary: label ? oneLine(`MCP: ${label}`, 88) : 'Calling MCP tool',
      };
    }
    case 'webSearch': {
      const q = item.query || item.action?.query || '';
      return {
        kind: 'tool',
        toolName: 'web_search',
        summary: q ? oneLine(`Search: ${q}`, 88) : 'Searching the web',
      };
    }
    case 'imageView': {
      const p = item.path ? path.basename(String(item.path)) : '';
      return {
        kind: 'tool',
        toolName: 'read_file',
        summary: p ? `View ${p}` : 'Viewing image',
      };
    }
    case 'collabAgentToolCall': {
      return {
        kind: 'tool',
        toolName: 'subagent',
        summary: oneLine(`Subagent: ${item.tool || 'delegate'}`, 88),
      };
    }
    case 'plan': {
      return {
        kind: 'thinking',
        heading: 'Updating implementation plan',
      };
    }
    case 'reasoning': {
      const sum = Array.isArray(item.summary) ? item.summary.join(' ') : String(item.summary || '');
      return {
        kind: 'thinking',
        heading: sum ? oneLine(sum, 88) : 'Reasoning',
      };
    }
    default:
      return null;
  }
}

function buildWorkerDeveloperInstructions({ workerName, swarmTitle, rosterNames, cwd, branch }) {
  const otherWorkers = rosterNames.filter((n) => n !== workerName && n !== 'coordinator');
  const branchNote = branch ? `You are working in an isolated git worktree on branch \`${branch}\`.` : '';
  if (otherWorkers.length === 0) {
    return [
      `You are a persistent Codex session ("${workerName}") collaborating continuously with @coordinator on "${swarmTitle}".`,
      `Working directory: ${cwd}. ${branchNote}`.trim(),
      `Collaboration rules:`,
      `- Preserve context across turns in this session and provide concise, high-signal replies.`,
      `- Include concrete results: files edited, commands/tests run, git branch/commit if applicable, and any blockers.`,
      `- Address @coordinator when reporting results or asking follow-up questions.`,
    ].join('\n');
  }
  const membersList = ['@coordinator', ...otherWorkers.map((n) => `@${n}`)].join(', ');
  return [
    `You are subagent worker "${workerName}" in a collaborative multi-agent Codex Swarm titled "${swarmTitle}".`,
    `Working directory: ${cwd}. ${branchNote}`.trim(),
    `Active swarm members: ${membersList}.`,
    `Collaboration rules:`,
    `- When you finish a turn, write a concise, high-signal update for the shared swarm board.`,
    `- Start or end your final message with @coordinator (or @<teammate> if explicitly handing off to another worker) so the swarm knows who should act next.`,
    `- Include concrete results: files edited, commands/tests run, git branch/commit if applicable, and any blockers.`,
    `- Do not mention other workers unless you actually want them woken up to take action.`,
  ].join('\n');
}

export class CodexSwarmOrchestrator extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.dataRoot = opts.dataRoot || DEFAULT_DATA_ROOT;
    this.store = new SwarmStore(this.dataRoot);
    this.codex = opts.codexClient || new CodexDaemonClient(opts.codexOpts);
    this.maxAutoHops = opts.maxAutoHops ?? MAX_AUTO_HOPS;

    // Runtime state keyed by codex threadId
    this.threadMap = new Map(); // threadId -> { swarmId, memberName }
    this.turnBuffers = new Map(); // threadId -> { turnId, agentText, finalAnswers[], lastReasoningAt, reasoningBuf, startedByUs }
    this.pendingQueues = new Map(); // threadId -> Array<{ promptText, model?, effort? }>
    this.swarmHops = new Map(); // swarmId -> consecutive worker-to-worker auto-wake count

    this._hydrateThreadMap();
    this._bindCodexEvents();
  }

  _hydrateThreadMap() {
    for (const s of this.store.listSwarms()) {
      const roster = this.store.getRoster(s.id);
      if (!roster?.members) continue;
      for (const [name, m] of Object.entries(roster.members)) {
        if (m?.codex_thread_id && !m.killed) {
          this.threadMap.set(m.codex_thread_id, { swarmId: s.id, memberName: name });
        }
      }
    }
  }

  _bindCodexEvents() {
    this.codex.on('notification', (msg) => {
      try {
        this._handleCodexNotification(msg);
      } catch (err) {
        this.emit('internalError', err);
      }
    });

    this.codex.on('serverRequest', (msg) => {
      try {
        this._handleCodexServerRequest(msg);
      } catch (err) {
        this.emit('internalError', err);
      }
    });
  }

  _handleCodexServerRequest(msg) {
    // Only intervene on threads we own AND only if configured for auto-approval.
    // Otherwise let Codex Desktop App / VS Code UI handle user approval interactively!
    const threadId = msg.params?.threadId || msg.params?.conversationId;
    const owner = threadId ? this.threadMap.get(threadId) : null;
    if (!owner) return;

    const roster = this.store.getRoster(owner.swarmId);
    const member = roster?.members?.[owner.memberName];
    if (!member) return;

    const isApprovalMethod =
      msg.method === 'item/commandExecution/requestApproval' ||
      msg.method === 'item/fileChange/requestApproval' ||
      msg.method === 'execCommandApproval' ||
      msg.method === 'applyPatchApproval';

    if (isApprovalMethod && member.approval_policy === 'on-request') {
      // Surface an attention note on the board so the user can approve in Codex App / VS Code.
      const detail = msg.params?.command || msg.params?.reason || msg.method;
      this.store.appendPost(
        owner.swarmId,
        owner.memberName,
        `@coordinator [waiting for approval in Codex App / VS Code] ${oneLine(detail, 160)}`
      );
      this.emit('boardUpdated', { swarmId: owner.swarmId });
    }
  }

  _handleCodexNotification(msg) {
    const { method, params = {} } = msg;
    const threadId = params.threadId || params.thread?.id;
    if (!threadId) return;

    const owner = this.threadMap.get(threadId);
    if (!owner) return;

    const { swarmId, memberName } = owner;
    const roster = this.store.getRoster(swarmId);
    const member = roster?.members?.[memberName];
    if (!member) return;

    const convId = member.conversation_id;

    if (method === 'turn/started') {
      const turnId = params.turn?.id || null;
      const existingBuf = this.turnBuffers.get(threadId);
      if (!existingBuf || !existingBuf.startedByUs) {
        // Turn started externally (e.g., user typed in Codex Desktop App or VS Code!)
        this.store.appendTranscriptStep(swarmId, convId, {
          type: 'USER_INPUT',
          content: '[Codex turn started]',
        });
      }
      this.turnBuffers.set(threadId, {
        turnId,
        agentText: '',
        finalAnswers: [],
        lastReasoningAt: 0,
        reasoningBuf: '',
        startedByUs: Boolean(existingBuf?.startedByUs),
      });
      member.active_turn_id = turnId;
      this.store.saveRoster(swarmId, roster);
      this.emit('workerStateChanged', { swarmId, memberName, status: 'working', turnId });
      return;
    }

    if (method === 'item/started') {
      const item = params.item;
      const desc = describeCodexItem(item);
      if (desc?.kind === 'tool') {
        this.store.appendTranscriptStep(swarmId, convId, {
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: desc.toolName, args: { toolSummary: JSON.stringify(desc.summary) } }],
        });
      } else if (desc?.kind === 'thinking') {
        this.store.appendTranscriptStep(swarmId, convId, {
          type: 'PLANNER_RESPONSE',
          thinking: `**${desc.heading}**`,
          tool_calls: [],
        });
      }
      return;
    }

    if (method === 'item/reasoning/summaryTextDelta') {
      const buf = this.turnBuffers.get(threadId);
      if (!buf) return;
      buf.reasoningBuf += String(params.delta || '');
      const now = Date.now();
      if (now - buf.lastReasoningAt > 2500 && buf.reasoningBuf.trim().length >= 12) {
        buf.lastReasoningAt = now;
        const heading = oneLine(buf.reasoningBuf.replace(/\*\*/g, ''), 84);
        if (heading) {
          this.store.appendTranscriptStep(swarmId, convId, {
            type: 'PLANNER_RESPONSE',
            thinking: `**${heading}**`,
            tool_calls: [],
          });
        }
      }
      return;
    }

    if (method === 'item/agentMessage/delta') {
      const buf = this.turnBuffers.get(threadId);
      if (buf) {
        buf.agentText += String(params.delta || '');
      }
      return;
    }

    if (method === 'item/completed') {
      const item = params.item;
      if (!item || typeof item !== 'object') return;

      if (item.type === 'agentMessage') {
        const buf = this.turnBuffers.get(threadId);
        if (buf && typeof item.text === 'string' && item.text.trim()) {
          buf.finalAnswers.push({ phase: item.phase || null, text: item.text });
        }
        return;
      }

      const desc = describeCodexItem(item);
      if (desc?.kind === 'tool') {
        const failed =
          item.status === 'failed' ||
          Boolean(item.error) ||
          (typeof item.exitCode === 'number' && item.exitCode !== 0);
        this.store.appendTranscriptStep(swarmId, convId, {
          type: 'GENERIC',
          status: failed ? 'ERROR' : 'DONE',
          ...(failed ? { error: oneLine(item.error?.message || `exit ${item.exitCode}`, 200) } : {}),
        });
      }
      return;
    }

    if (method === 'turn/completed') {
      const turn = params.turn || {};
      const buf = this.turnBuffers.get(threadId) || { agentText: '', finalAnswers: [] };
      this.turnBuffers.delete(threadId);

      // Extract final text from turn.items (authoritative) or accumulated stream buffer.
      let replyText = '';
      if (Array.isArray(turn.items) && turn.items.length) {
        const msgs = turn.items.filter((it) => it?.type === 'agentMessage' && typeof it.text === 'string' && it.text.trim());
        const finals = msgs.filter((it) => it.phase === 'final_answer');
        const chosen = finals.length ? finals : msgs;
        replyText = chosen.map((it) => it.text.trim()).join('\n\n');
      }
      if (!replyText && buf.finalAnswers.length) {
        const finals = buf.finalAnswers.filter((a) => a.phase === 'final_answer');
        const chosen = finals.length ? finals : buf.finalAnswers;
        replyText = chosen.map((a) => a.text.trim()).join('\n\n');
      }
      if (!replyText && buf.agentText.trim()) {
        replyText = buf.agentText.trim();
      }

      const freshRoster = this.store.getRoster(swarmId);
      const freshMember = freshRoster?.members?.[memberName];
      if (freshMember) {
        freshMember.active_turn_id = null;
        this.store.saveRoster(swarmId, freshRoster);
      }

      const status = turn.status || 'completed';
      if (status === 'failed' || turn.error) {
        const errMsg =
          typeof turn.error === 'string'
            ? turn.error
            : turn.error?.message || JSON.stringify(turn.error || 'Codex turn failed');
        this.store.appendTranscriptStep(swarmId, convId, {
          type: 'ERROR_MESSAGE',
          status: 'ERROR',
          error: oneLine(errMsg, 240),
        });
        const post = this.store.appendPost(
          swarmId,
          memberName,
          `@coordinator [error] Codex turn failed: ${errMsg}`
        );
        this.emit('boardUpdated', { swarmId, post });
        this.emit('workerStateChanged', { swarmId, memberName, status: 'error', error: errMsg });
      } else if (status === 'interrupted') {
        this.store.appendTranscriptStep(swarmId, convId, {
          type: 'PLANNER_RESPONSE',
          content: replyText || '[Turn interrupted]',
          tool_calls: [],
        });
        if (replyText) {
          const post = this.store.appendPost(swarmId, memberName, `${replyText}\n\n_(interrupted)_`);
          this.emit('boardUpdated', { swarmId, post });
        }
        this.emit('workerStateChanged', { swarmId, memberName, status: 'waiting' });
      } else {
        this.store.appendTranscriptStep(swarmId, convId, {
          type: 'PLANNER_RESPONSE',
          content: replyText || '(completed with no message)',
          tool_calls: [],
        });
        const postText = replyText || '@coordinator (turn completed with no text output)';
        const post = this.store.appendPost(swarmId, memberName, postText);

        // Update worker's own read cursor through its own post.
        const r2 = this.store.getRoster(swarmId);
        if (r2?.members?.[memberName]) {
          r2.members[memberName].last_read_seq = Math.max(r2.members[memberName].last_read_seq || 0, post.seq);
          this.store.saveRoster(swarmId, r2);
        }

        this.emit('boardUpdated', { swarmId, post });
        this.emit('workerStateChanged', { swarmId, memberName, status: 'waiting' });

        // Auto-route worker-to-worker @mentions (guarded by maxAutoHops).
        this._routeMentionsAfterPost(swarmId, post, { fromCoordinator: false }).catch((err) => {
          this.emit('internalError', err);
        });
      }

      // Drain any queued prompt for this worker.
      this._drainPendingQueue(swarmId, memberName, threadId).catch((err) => {
        this.emit('internalError', err);
      });
    }
  }

  async _drainPendingQueue(swarmId, memberName, threadId) {
    const q = this.pendingQueues.get(threadId);
    if (!q || !q.length) return;
    const next = q.shift();
    if (!q.length) this.pendingQueues.delete(threadId);
    await this._dispatchPromptToWorker(swarmId, memberName, next.promptText, {
      model: next.model,
      effort: next.effort,
      steerIfBusy: false,
    });
  }

  // ---- Public Orchestration API (called by MCP tools) ----

  async listModels() {
    return this.codex.listModels();
  }

  async listDaemonThreads({ cwd = null, limit = 20 } = {}) {
    const params = { limit };
    if (cwd) params.cwd = cwd;
    const res = await this.codex.listThreads(params);
    return (res?.data || []).map((t) => ({
      id: t.id,
      name: t.name || t.preview || '',
      cwd: t.cwd,
      source: t.source,
      status: t.status?.type || 'unknown',
      updatedAt: t.updatedAt,
    }));
  }

  createSwarm({ title, cwd, coordinatorConversationId = null }) {
    const resolvedCwd = path.resolve(cwd || process.cwd());
    const roster = this.store.createSwarm({
      title: title || `Codex Swarm (${path.basename(resolvedCwd)})`,
      cwd: resolvedCwd,
      coordinatorConversationId,
    });
    this.swarmHops.set(roster.id, 0);
    return {
      swarm_id: roster.id,
      title: roster.title,
      cwd: roster.cwd,
      data_dir: this.store.swarmDir(roster.id),
    };
  }

  listSwarms() {
    return this.store.listSwarms().map((s) => {
      const r = this.store.getRoster(s.id);
      const members = r ? Object.entries(r.members).filter(([n]) => n !== 'coordinator') : [];
      return {
        ...s,
        worker_count: members.length,
        active_workers: members.filter(([, m]) => !m.killed && m.active_turn_id).length,
      };
    });
  }

  _requireSwarmId(swarmId = null) {
    const id = this.store.resolveSwarmId(swarmId);
    if (!id) {
      throw new Error('No Codex Swarm exists yet. Call codex_swarm_create first.');
    }
    return id;
  }

  _resolveTargetWorkerName(swarmId, name = null) {
    if (name && String(name).trim()) {
      return normalizeWorkerName(name);
    }
    const roster = this.store.getRoster(swarmId);
    const activeWorkers = Object.entries(roster?.members || {})
      .filter(([n, m]) => n !== 'coordinator' && m && !m.killed)
      .map(([n]) => n);
    if (activeWorkers.length === 1) return activeWorkers[0];
    if (activeWorkers.length === 0) {
      throw new Error('No active Codex worker in this swarm. Call codex_swarm_add first.');
    }
    throw new Error(
      `Multiple active workers exist (${activeWorkers.join(', ')}); please specify "name" explicitly.`
    );
  }

  async addWorker({
    swarmId = null,
    name = 'codex',
    brief,
    model = null,
    effort = null,
    cwd = null,
    workspaceMode = 'inherit', // 'inherit' | 'worktree'
    sandbox = 'workspace-write',
    approvalPolicy = 'never',
    approvalsReviewer = 'auto_review',
    adoptThreadId = null,
    forkFromWorker = null,
    forkThreadId = null,
  }) {
    const sid = this._requireSwarmId(swarmId);
    const workerName = normalizeWorkerName(name);
    const roster = this.store.getRoster(sid);
    if (!roster) throw new Error(`Swarm not found: ${sid}`);
    if (roster.members[workerName]) {
      throw new Error(`Worker "${workerName}" already exists in swarm ${sid}.`);
    }

    const baseCwd = path.resolve(cwd || roster.cwd || process.cwd());
    let workerCwd = baseCwd;
    let worktreeInfo = null;
    if (workspaceMode === 'worktree') {
      worktreeInfo = createWorkerWorktree(baseCwd, sid, workerName, this.dataRoot);
      workerCwd = worktreeInfo.worktreePath;
    }

    const rosterNames = [...Object.keys(roster.members), workerName];
    const devInstructions = buildWorkerDeveloperInstructions({
      workerName,
      swarmTitle: roster.title,
      rosterNames,
      cwd: workerCwd,
      branch: worktreeInfo?.branch || null,
    });

    await this.codex.ensureConnected();

    let started;
    if (adoptThreadId) {
      started = await this.codex.resumeThread({
        threadId: adoptThreadId,
        cwd: workerCwd,
        model,
        sandbox,
        approvalPolicy,
        approvalsReviewer,
        developerInstructions: devInstructions,
      });
    } else if (forkFromWorker || forkThreadId) {
      const parentThreadId = forkThreadId || roster.members[forkFromWorker]?.codex_thread_id;
      if (!parentThreadId) {
        throw new Error(`Cannot fork: parent worker "${forkFromWorker}" has no Codex thread.`);
      }
      started = await this.codex.forkThread({
        threadId: parentThreadId,
        cwd: workerCwd,
        model,
        sandbox,
        approvalPolicy,
        developerInstructions: devInstructions,
      });
    } else {
      started = await this.codex.startThread({
        cwd: workerCwd,
        model,
        sandbox,
        approvalPolicy,
        approvalsReviewer,
        developerInstructions: devInstructions,
        ephemeral: false,
      });
    }

    const threadId = started.thread?.id;
    if (!threadId) {
      throw new Error(`Codex daemon did not return a thread ID: ${JSON.stringify(started)}`);
    }

    const displayThreadName = `[Swarm] ${workerName} — ${oneLine(roster.title, 48)}`;
    try {
      await this.codex.setThreadName(threadId, displayThreadName);
    } catch {
      // Non-fatal; thread is still usable.
    }

    const actualModel = started.model || model || 'codex-default';
    roster.members[workerName] = {
      conversation_id: threadId,
      codex_thread_id: threadId,
      codex_thread_name: displayThreadName,
      codex_source: started.thread?.source || 'vscode',
      model: `codex/${actualModel}`,
      raw_model: actualModel,
      effort: effort || null,
      cwd: workerCwd,
      repo_root: worktreeInfo?.repoRoot || null,
      worktree_path: worktreeInfo?.worktreePath || null,
      worktree_branch: worktreeInfo?.branch || null,
      sandbox,
      approval_policy: approvalPolicy,
      approvals_reviewer: approvalsReviewer,
      role: 'worker',
      wake_mode: 'mentions',
      wait_since: 0,
      last_read_seq: 0,
      killed: false,
      active_turn_id: null,
    };
    this.store.saveRoster(sid, roster);
    this.threadMap.set(threadId, { swarmId: sid, memberName: workerName });

    // Post the assignment brief onto the shared board as `@workerName ...` (mirrors native /swarm).
    const trimmedBrief = String(brief || '').trim();
    let briefPost = null;
    if (trimmedBrief) {
      const boardText = trimmedBrief.startsWith(`@${workerName}`)
        ? trimmedBrief
        : `@${workerName} ${trimmedBrief}`;
      briefPost = this.store.appendPost(sid, 'coordinator', boardText);
      const rPre = this.store.getRoster(sid);
      if (rPre?.members?.coordinator) {
        rPre.members.coordinator.last_read_seq = Math.max(rPre.members.coordinator.last_read_seq || 0, briefPost.seq);
        this.store.saveRoster(sid, rPre);
      }
      this.swarmHops.set(sid, 0);
      this.emit('boardUpdated', { swarmId: sid, post: briefPost });

      // Dispatch initial turn immediately so the thread materializes into Codex App / VS Code!
      await this._dispatchPromptToWorker(sid, workerName, this._formatBoardPrompt(sid, workerName, [briefPost]), {
        model: actualModel,
        effort,
        steerIfBusy: false,
      });

      const r2 = this.store.getRoster(sid);
      if (r2?.members?.[workerName]) {
        r2.members[workerName].last_read_seq = Math.max(r2.members[workerName].last_read_seq || 0, briefPost.seq);
        this.store.saveRoster(sid, r2);
      }
    } else {
      // Idle initial transcript if added without an initial brief
      this.store.appendTranscriptStep(sid, threadId, {
        type: 'PLANNER_RESPONSE',
        content: 'Ready and waiting for assignment.',
        tool_calls: [],
      });
    }

    return {
      swarm_id: sid,
      name: workerName,
      codex_thread_id: threadId,
      codex_thread_name: displayThreadName,
      codex_source: started.thread?.source || 'vscode',
      model: actualModel,
      effort: effort || null,
      cwd: workerCwd,
      worktree_branch: worktreeInfo?.branch || null,
      brief_seq: briefPost?.seq || null,
      visible_in_codex_ui: started.thread?.source === 'vscode',
    };
  }

  _formatBoardPrompt(swarmId, workerName, unreadPosts) {
    const lines = unreadPosts.map((p) => `[#${p.seq}] @${p.agent}: ${p.text}`);
    return [
      `New message(s) on the Swarm Board for @${workerName}:`,
      '',
      ...lines,
      '',
      `Respond with your work/results and address @coordinator (or a specific @teammate if handing off).`,
    ].join('\n');
  }

  async _dispatchPromptToWorker(swarmId, workerName, promptText, { model = null, effort = null, steerIfBusy = true } = {}) {
    const roster = this.store.getRoster(swarmId);
    const member = roster?.members?.[workerName];
    if (!member || member.killed) {
      throw new Error(`Worker "${workerName}" is not active.`);
    }
    const threadId = member.codex_thread_id;
    await this.codex.ensureConnected();

    if (member.active_turn_id) {
      if (steerIfBusy) {
        try {
          await this.codex.steerTurn({
            threadId,
            expectedTurnId: member.active_turn_id,
            text: promptText,
          });
          return { action: 'steered', turn_id: member.active_turn_id };
        } catch {
          // Turn may have just completed; queue or fall through to turn/start.
        }
      }
      // If still marked busy, queue it to run immediately on turn/completed.
      const latestMember = this.store.getRoster(swarmId)?.members?.[workerName];
      if (latestMember?.active_turn_id) {
        const q = this.pendingQueues.get(threadId) || [];
        q.push({ promptText, model, effort });
        this.pendingQueues.set(threadId, q);
        return { action: 'queued', queue_length: q.length };
      }
    }

    // Mark transcript as working right away before turn/start resolves.
    this.store.appendTranscriptStep(swarmId, member.conversation_id, {
      type: 'USER_INPUT',
      content: oneLine(promptText, 200),
    });
    this.turnBuffers.set(threadId, {
      turnId: null,
      agentText: '',
      finalAnswers: [],
      lastReasoningAt: 0,
      reasoningBuf: '',
      startedByUs: true,
    });

    try {
      const res = await this.codex.startTurn({
        threadId,
        text: promptText,
        model: model || member.raw_model || null,
        effort: effort || member.effort || null,
        cwd: member.cwd,
      });
      const turnId = res?.turn?.id || null;
      const r2 = this.store.getRoster(swarmId);
      if (r2?.members?.[workerName]) {
        r2.members[workerName].active_turn_id = turnId;
        this.store.saveRoster(swarmId, r2);
      }
      const buf = this.turnBuffers.get(threadId);
      if (buf) buf.turnId = turnId;
      return { action: 'started', turn_id: turnId };
    } catch (err) {
      // If the thread was unloaded from daemon memory, resume it once and retry!
      if (/not loaded|unloaded|not found|not active|not open|thread.*closed/i.test(String(err?.message || ''))) {
        await this.codex.resumeThread({ threadId, cwd: member.cwd });
        const res = await this.codex.startTurn({
          threadId,
          text: promptText,
          model: model || member.raw_model || null,
          effort: effort || member.effort || null,
          cwd: member.cwd,
        });
        const turnId = res?.turn?.id || null;
        const r2 = this.store.getRoster(swarmId);
        if (r2?.members?.[workerName]) {
          r2.members[workerName].active_turn_id = turnId;
          this.store.saveRoster(swarmId, r2);
        }
        const buf = this.turnBuffers.get(threadId);
        if (buf) buf.turnId = turnId;
        return { action: 'resumed_and_started', turn_id: turnId };
      }
      this.turnBuffers.delete(threadId);
      this.store.appendTranscriptStep(swarmId, member.conversation_id, {
        type: 'ERROR_MESSAGE',
        status: 'ERROR',
        error: oneLine(err?.message || String(err), 240),
      });
      throw err;
    }
  }

  async _routeMentionsAfterPost(swarmId, post, { fromCoordinator = false, steerIfBusy = true } = {}) {
    const roster = this.store.getRoster(swarmId);
    if (!roster) return [];
    const names = Object.keys(roster.members);
    const { mentions, all } = parseMentions(post.text, names);

    const targets = new Set(all ? names : mentions);
    targets.delete('coordinator');
    targets.delete(post.agent);

    const activeTargets = [...targets].filter((n) => roster.members[n] && !roster.members[n].killed);
    if (!activeTargets.length) return [];

    if (!fromCoordinator) {
      const hops = (this.swarmHops.get(swarmId) || 0) + 1;
      if (hops > this.maxAutoHops) {
        this.store.appendPost(
          swarmId,
          'coordinator',
          `[auto-hop limit (${this.maxAutoHops}) reached — pausing worker-to-worker auto-wake until coordinator posts]`
        );
        return [];
      }
      this.swarmHops.set(swarmId, hops);
    }

    const allPosts = this.store.readBoard(swarmId);
    const dispatched = [];
    for (const target of activeTargets) {
      const m = this.store.getRoster(swarmId)?.members?.[target];
      if (!m || m.killed) continue;
      const since = Number(m.last_read_seq) || 0;
      const unread = allPosts.filter((p) => p.seq > since && p.agent !== target);
      const batch = unread.length ? unread : [post];
      const prompt = this._formatBoardPrompt(swarmId, target, batch);
      const r = await this._dispatchPromptToWorker(swarmId, target, prompt, { steerIfBusy });
      const latestR = this.store.getRoster(swarmId);
      if (latestR?.members?.[target]) {
        latestR.members[target].last_read_seq = Math.max(latestR.members[target].last_read_seq || 0, post.seq);
        this.store.saveRoster(swarmId, latestR);
      }
      dispatched.push({ worker: target, ...r });
    }
    return dispatched;
  }

  async postMessage({ swarmId = null, text, steerIfBusy = true }) {
    const sid = this._requireSwarmId(swarmId);
    this.swarmHops.set(sid, 0);
    const post = this.store.appendPost(sid, 'coordinator', text);

    const roster = this.store.getRoster(sid);
    if (roster?.members?.coordinator) {
      roster.members.coordinator.last_read_seq = post.seq;
      this.store.saveRoster(sid, roster);
    }
    this.emit('boardUpdated', { swarmId: sid, post });

    const dispatched = await this._routeMentionsAfterPost(sid, post, {
      fromCoordinator: true,
      steerIfBusy,
    });
    return { swarm_id: sid, post, dispatched };
  }

  readBoard({ swarmId = null, sinceSeq = 0, limit = 50 }) {
    const sid = this._requireSwarmId(swarmId);
    const msgs = this.store.readBoard(sid);
    const filtered = msgs.filter((m) => m.seq > sinceSeq);
    const sliced = limit > 0 ? filtered.slice(-limit) : filtered;
    const head = msgs.length ? msgs[msgs.length - 1].seq : 0;

    // Update coordinator's last_read_seq
    const roster = this.store.getRoster(sid);
    if (roster?.members?.coordinator && head > (roster.members.coordinator.last_read_seq || 0)) {
      roster.members.coordinator.last_read_seq = head;
      this.store.saveRoster(sid, roster);
    }
    return { swarm_id: sid, head, messages: sliced };
  }

  async waitForEvents({
    swarmId = null,
    waitFor = 'any_post', // 'any_post' | 'mentions' | 'all_idle'
    sinceSeq = null,
    timeoutSeconds = 90,
  }) {
    const sid = this._requireSwarmId(swarmId);
    const timeoutMs = Math.max(1, Math.min(300, Number(timeoutSeconds) || 90)) * 1000;
    const initialRoster = this.store.getRoster(sid);
    const baselineSeq =
      sinceSeq != null
        ? Number(sinceSeq)
        : Number(initialRoster?.members?.coordinator?.last_read_seq) || 0;

    const advanceCoordinatorCursor = (newPosts) => {
      if (!newPosts?.length) return;
      const maxSeq = newPosts[newPosts.length - 1].seq;
      const r = this.store.getRoster(sid);
      if (r?.members?.coordinator && maxSeq > (r.members.coordinator.last_read_seq || 0)) {
        r.members.coordinator.last_read_seq = maxSeq;
        this.store.saveRoster(sid, r);
      }
    };

    const checkSatisfied = () => {
      const roster = this.store.getRoster(sid);
      const board = this.store.readBoard(sid);
      const newPosts = board.filter((m) => m.seq > baselineSeq && m.agent !== 'coordinator');
      const workers = Object.entries(roster?.members || {}).filter(([n, m]) => n !== 'coordinator' && !m.killed);
      const workingCount = workers.filter(([, m]) => Boolean(m.active_turn_id)).length;

      if (waitFor === 'all_idle') {
        if (workingCount === 0) return { done: true, reason: 'all_idle', newPosts };
        return { done: false };
      }
      if (waitFor === 'mentions') {
        const hit = newPosts.some((p) => {
          const { mentions, all } = parseMentions(p.text, Object.keys(roster?.members || {}));
          return all || mentions.includes('coordinator');
        });
        if (hit) return { done: true, reason: 'mentioned', newPosts };
        // Also return early if every worker became idle so coordinator isn't stuck waiting forever!
        if (workingCount === 0 && newPosts.length > 0) {
          return { done: true, reason: 'all_idle_with_posts', newPosts };
        }
        return { done: false };
      }
      // Default: 'any_post'
      if (newPosts.length > 0) return { done: true, reason: 'new_posts', newPosts };
      return { done: false };
    };

    const immediate = checkSatisfied();
    if (immediate.done) {
      advanceCoordinatorCursor(immediate.newPosts);
      return {
        swarm_id: sid,
        reason: immediate.reason,
        new_messages: immediate.newPosts,
        status: await this.getStatus({ swarmId: sid }),
      };
    }

    return new Promise((resolve) => {
      let finished = false;
      const done = async (reason, newPosts) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.off('boardUpdated', onEvent);
        this.off('workerStateChanged', onEvent);
        advanceCoordinatorCursor(newPosts);
        resolve({
          swarm_id: sid,
          reason,
          new_messages: newPosts,
          status: await this.getStatus({ swarmId: sid }),
        });
      };

      const onEvent = (ev) => {
        if (ev?.swarmId !== sid) return;
        const res = checkSatisfied();
        if (res.done) done(res.reason, res.newPosts);
      };

      const timer = setTimeout(() => {
        const board = this.store.readBoard(sid);
        const newPosts = board.filter((m) => m.seq > baselineSeq && m.agent !== 'coordinator');
        done('timeout', newPosts);
      }, timeoutMs);

      this.on('boardUpdated', onEvent);
      this.on('workerStateChanged', onEvent);
    });
  }

  async steerWorker({ swarmId = null, name = null, message }) {
    const sid = this._requireSwarmId(swarmId);
    const workerName = this._resolveTargetWorkerName(sid, name);
    const post = this.store.appendPost(sid, 'coordinator', `@${workerName} ${message}`);
    const rPre = this.store.getRoster(sid);
    if (rPre?.members?.coordinator) {
      rPre.members.coordinator.last_read_seq = Math.max(rPre.members.coordinator.last_read_seq || 0, post.seq);
      this.store.saveRoster(sid, rPre);
    }
    this.swarmHops.set(sid, 0);
    this.emit('boardUpdated', { swarmId: sid, post });
    const res = await this._dispatchPromptToWorker(sid, workerName, message, { steerIfBusy: true });
    const rPost = this.store.getRoster(sid);
    if (rPost?.members?.[workerName]) {
      rPost.members[workerName].last_read_seq = Math.max(rPost.members[workerName].last_read_seq || 0, post.seq);
      this.store.saveRoster(sid, rPost);
    }
    return { swarm_id: sid, worker: workerName, post_seq: post.seq, ...res };
  }

  async interruptWorker({ swarmId = null, name = null }) {
    const sid = this._requireSwarmId(swarmId);
    const workerName = this._resolveTargetWorkerName(sid, name);
    const roster = this.store.getRoster(sid);
    const member = roster?.members?.[workerName];
    if (!member) throw new Error(`Worker "${workerName}" not found.`);
    if (!member.active_turn_id) {
      return { swarm_id: sid, worker: workerName, interrupted: false, note: 'Worker is already idle.' };
    }
    await this.codex.interruptTurn(member.codex_thread_id, member.active_turn_id);
    return { swarm_id: sid, worker: workerName, interrupted: true, turn_id: member.active_turn_id };
  }

  async changeWorkerModel({ swarmId = null, name = null, model, effort = null }) {
    const sid = this._requireSwarmId(swarmId);
    const workerName = this._resolveTargetWorkerName(sid, name);
    const roster = this.store.getRoster(sid);
    const member = roster?.members?.[workerName];
    if (!member || member.killed) throw new Error(`Worker "${workerName}" is not active.`);
    member.raw_model = model;
    member.model = `codex/${model}`;
    if (effort !== null) member.effort = effort;
    this.store.saveRoster(sid, roster);
    return { swarm_id: sid, worker: workerName, model, effort: member.effort };
  }

  async killWorker({
    swarmId = null,
    name,
    codexThreadAction = 'keep', // 'keep' (default: stays visible in App/VS Code) | 'archive' | 'delete'
    removeWorktree = false,
    deleteBranch = false,
  }) {
    const sid = this._requireSwarmId(swarmId);
    const workerName = normalizeWorkerName(name);
    const roster = this.store.getRoster(sid);
    const member = roster?.members?.[workerName];
    if (!member) throw new Error(`Worker "${workerName}" not found.`);

    const threadId = member.codex_thread_id;
    this.pendingQueues.delete(threadId);
    if (member.active_turn_id) {
      try { await this.codex.interruptTurn(threadId, member.active_turn_id); } catch {}
    }

    if (codexThreadAction === 'archive') {
      try { await this.codex.archiveThread(threadId); } catch {}
    } else if (codexThreadAction === 'delete') {
      try { await this.codex.deleteThread(threadId); } catch {}
    }

    if (removeWorktree && member.worktree_path) {
      removeWorkerWorktree(member.repo_root, member.worktree_path, {
        force: true,
        deleteBranch,
        branch: member.worktree_branch,
      });
    }

    member.killed = true;
    member.active_turn_id = null;
    this.threadMap.delete(threadId);
    this.turnBuffers.delete(threadId);
    this.store.saveRoster(sid, roster);
    this.emit('workerStateChanged', { swarmId: sid, memberName: workerName, status: 'killed' });

    return {
      swarm_id: sid,
      worker: workerName,
      killed: true,
      codex_thread_id: threadId,
      codex_thread_action: codexThreadAction,
      worktree_removed: Boolean(removeWorktree && member.worktree_path),
    };
  }

  async getStatus({ swarmId = null }) {
    const sid = this._requireSwarmId(swarmId);
    const roster = this.store.getRoster(sid);
    const board = this.store.readBoard(sid);
    const head = board.length ? board[board.length - 1].seq : 0;

    const members = Object.entries(roster.members).map(([name, m]) => {
      const worktreeStatus = m.worktree_path ? getWorktreeStatus(m.worktree_path) : null;
      return {
        name,
        role: m.role,
        model: m.raw_model || m.model,
        effort: m.effort || null,
        status: m.killed ? 'killed' : m.active_turn_id ? 'working' : 'waiting',
        codex_thread_id: m.codex_thread_id || null,
        codex_thread_name: m.codex_thread_name || null,
        codex_source: m.codex_source || null,
        cwd: m.cwd || roster.cwd,
        worktree_branch: m.worktree_branch || null,
        worktree_dirty: worktreeStatus ? worktreeStatus.dirty : null,
        queued_turns: m.codex_thread_id ? (this.pendingQueues.get(m.codex_thread_id)?.length || 0) : 0,
        last_read_seq: m.last_read_seq || 0,
      };
    });

    return {
      swarm_id: sid,
      title: roster.title,
      cwd: roster.cwd,
      board_head: head,
      daemon_connected: this.codex.connected,
      members,
    };
  }

  async deleteSwarm({ swarmId = null, codexThreadAction = 'keep', removeWorktrees = true, deleteBranches = false }) {
    const sid = this._requireSwarmId(swarmId);
    const roster = this.store.getRoster(sid);
    if (roster?.members) {
      for (const [name, m] of Object.entries(roster.members)) {
        if (name === 'coordinator') continue;
        if (!m.killed) {
          await this.killWorker({
            swarmId: sid,
            name,
            codexThreadAction,
            removeWorktree: removeWorktrees,
            deleteBranch: deleteBranches,
          });
        } else if (removeWorktrees && m.worktree_path) {
          removeWorkerWorktree(m.repo_root, m.worktree_path, {
            force: true,
            deleteBranch: deleteBranches,
            branch: m.worktree_branch,
          });
        }
      }
    }
    this.store.deleteSwarmData(sid);
    return { deleted_swarm_id: sid, codex_thread_action: codexThreadAction };
  }

  close() {
    this.codex.close();
  }
}
