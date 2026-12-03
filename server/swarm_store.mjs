/**
 * On-disk persistence for Codex Swarm in 100% Swarm-Board-compatible format:
 *   <dataRoot>/index.json
 *   <dataRoot>/swarms/<swarmId>/members.json
 *   <dataRoot>/swarms/<swarmId>/board.jsonl
 *   <dataRoot>/swarms/<swarmId>/transcripts/<memberConvId>.jsonl
 *
 * Writing transcripts in Antigravity's compact transcript schema lets the reused
 * Swarm Board UI render working/waiting/killed status, live shimmering activity,
 * step counts, errors/quota warnings, and @mention graph replay with zero frontend hacks.
 */
import crypto from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_DATA_ROOT =
  process.env.CODEX_SWARM_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'codex-swarm');

function atomicWriteJson(filePath, obj) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function normalizeWorkerName(name) {
  const s = String(name || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(s)) {
    throw new Error(
      `Invalid worker name "${name}". Must be lowercase [a-z0-9_-], starting with a-z or 0-9, up to 24 chars.`
    );
  }
  if (s === 'all' || s === 'coordinator' || s.startsWith('coordinator-')) {
    throw new Error(`Reserved worker name "${s}".`);
  }
  return s;
}

export class SwarmStore {
  constructor(dataRoot = DEFAULT_DATA_ROOT) {
    this.dataRoot = dataRoot;
    this.swarmsDir = path.join(dataRoot, 'swarms');
    this.indexPath = path.join(dataRoot, 'index.json');
    mkdirSync(this.swarmsDir, { recursive: true });
    this._stepCounters = new Map(); // transcriptPath -> next step_index
  }

  swarmDir(swarmId) {
    return path.join(this.swarmsDir, swarmId);
  }

  membersPath(swarmId) {
    return path.join(this.swarmDir(swarmId), 'members.json');
  }

  boardPath(swarmId) {
    return path.join(this.swarmDir(swarmId), 'board.jsonl');
  }

  transcriptPath(swarmId, convId) {
    return path.join(this.swarmDir(swarmId), 'transcripts', `${convId}.jsonl`);
  }

  readIndex() {
    const idx = readJsonSafe(this.indexPath, null);
    if (idx && typeof idx === 'object') {
      return {
        latestSwarmId: idx.latestSwarmId || null,
        byConversationId: idx.byConversationId && typeof idx.byConversationId === 'object' ? idx.byConversationId : {},
        swarms: idx.swarms && typeof idx.swarms === 'object' ? idx.swarms : {},
      };
    }
    return { latestSwarmId: null, byConversationId: {}, swarms: {} };
  }

  writeIndex(idx) {
    atomicWriteJson(this.indexPath, idx);
  }

  createSwarm({ title, cwd, coordinatorConversationId = null, swarmId = null }) {
    const id = swarmId || crypto.randomUUID();
    const dir = this.swarmDir(id);
    mkdirSync(path.join(dir, 'transcripts'), { recursive: true });

    const coordConvId = coordinatorConversationId || crypto.randomUUID();
    const nowIso = new Date().toISOString();
    const roster = {
      id,
      title: title || 'Codex Swarm',
      cwd: path.resolve(cwd || process.cwd()),
      created_at: nowIso,
      updated_at: nowIso,
      coordinator_conversation_id: coordConvId,
      members: {
        coordinator: {
          conversation_id: coordConvId,
          model: 'Antigravity Coordinator',
          role: 'coordinator',
          wake_mode: 'mentions',
          wait_since: 0,
          last_read_seq: 0,
          killed: false,
        },
      },
    };
    atomicWriteJson(this.membersPath(id), roster);
    if (!existsSync(this.boardPath(id))) {
      writeFileSync(this.boardPath(id), '', 'utf8');
    }
    // Mark coordinator idle on its synthetic transcript so the Members tab renders cleanly.
    this.appendTranscriptStep(id, coordConvId, {
      type: 'PLANNER_RESPONSE',
      content: 'Coordinating Codex swarm.',
      tool_calls: [],
    });

    const idx = this.readIndex();
    idx.latestSwarmId = id;
    if (coordinatorConversationId) {
      idx.byConversationId[coordinatorConversationId] = id;
    }
    idx.swarms[id] = {
      id,
      title: roster.title,
      cwd: roster.cwd,
      createdAt: nowIso,
      updatedAt: nowIso,
      coordinatorConversationId: coordConvId,
    };
    this.writeIndex(idx);
    return roster;
  }

  getRoster(swarmId) {
    return readJsonSafe(this.membersPath(swarmId), null);
  }

  saveRoster(swarmId, roster) {
    roster.updated_at = new Date().toISOString();
    atomicWriteJson(this.membersPath(swarmId), roster);
    const idx = this.readIndex();
    idx.latestSwarmId = swarmId;
    if (!idx.swarms[swarmId]) {
      idx.swarms[swarmId] = {
        id: swarmId,
        title: roster.title || 'Codex Swarm',
        cwd: roster.cwd || '',
        createdAt: roster.created_at || roster.updated_at,
        updatedAt: roster.updated_at,
        coordinatorConversationId: roster.coordinator_conversation_id || null,
      };
    } else {
      idx.swarms[swarmId].title = roster.title || idx.swarms[swarmId].title;
      idx.swarms[swarmId].updatedAt = roster.updated_at;
    }
    this.writeIndex(idx);
  }

  listSwarms() {
    const idx = this.readIndex();
    return Object.values(idx.swarms)
      .filter((s) => existsSync(this.membersPath(s.id)))
      .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
  }

  resolveSwarmId(explicitSwarmId = null, conversationId = null) {
    if (explicitSwarmId && existsSync(this.membersPath(explicitSwarmId))) {
      return explicitSwarmId;
    }
    const idx = this.readIndex();
    if (conversationId && idx.byConversationId[conversationId]) {
      const mapped = idx.byConversationId[conversationId];
      if (existsSync(this.membersPath(mapped))) return mapped;
    }
    if (idx.latestSwarmId && existsSync(this.membersPath(idx.latestSwarmId))) {
      return idx.latestSwarmId;
    }
    const all = this.listSwarms();
    return all.length ? all[0].id : null;
  }

  readBoard(swarmId) {
    const bp = this.boardPath(swarmId);
    if (!existsSync(bp)) return [];
    const text = readFileSync(bp, 'utf8');
    const out = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object') out.push(obj);
      } catch {}
    }
    return out;
  }

  appendPost(swarmId, agent, text) {
    const existing = this.readBoard(swarmId);
    const seq = existing.length ? (Number(existing[existing.length - 1].seq) || existing.length) + 1 : 1;
    const msg = {
      seq,
      agent,
      text: String(text ?? ''),
      time: new Date().toISOString(),
    };
    mkdirSync(this.swarmDir(swarmId), { recursive: true });
    appendFileSync(this.boardPath(swarmId), JSON.stringify(msg) + '\n', 'utf8');

    // Touch index updatedAt so UI ordering stays fresh.
    const idx = this.readIndex();
    if (idx.swarms[swarmId]) {
      idx.swarms[swarmId].updatedAt = msg.time;
      idx.latestSwarmId = swarmId;
      this.writeIndex(idx);
    }
    return msg;
  }

  _nextStepIndex(filePath) {
    if (this._stepCounters.has(filePath)) {
      const n = this._stepCounters.get(filePath);
      this._stepCounters.set(filePath, n + 1);
      return n;
    }
    let count = 0;
    if (existsSync(filePath)) {
      try {
        const content = readFileSync(filePath, 'utf8');
        for (const line of content.split('\n')) {
          if (line.trim()) count++;
        }
      } catch {}
    }
    this._stepCounters.set(filePath, count + 1);
    return count;
  }

  appendTranscriptStep(swarmId, convId, step) {
    const fp = this.transcriptPath(swarmId, convId);
    mkdirSync(path.dirname(fp), { recursive: true });
    const entry = {
      step_index: this._nextStepIndex(fp),
      timestamp: new Date().toISOString(),
      ...step,
    };
    appendFileSync(fp, JSON.stringify(entry) + '\n', 'utf8');
    return entry;
  }

  deleteSwarmData(swarmId) {
    const dir = this.swarmDir(swarmId);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
    const idx = this.readIndex();
    delete idx.swarms[swarmId];
    for (const [conv, sid] of Object.entries(idx.byConversationId)) {
      if (sid === swarmId) delete idx.byConversationId[conv];
    }
    if (idx.latestSwarmId === swarmId) {
      const remaining = Object.values(idx.swarms).sort(
        (a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0)
      );
      idx.latestSwarmId = remaining.length ? remaining[0].id : null;
    }
    this.writeIndex(idx);
  }
}
