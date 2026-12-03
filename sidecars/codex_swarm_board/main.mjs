/**
 * Codex Swarm Board — Clean-room zero-dependency HTTP Sidecar Server (MIT).
 *
 * Reads Codex Swarm state from `$CODEX_SWARM_DATA_DIR` (defaults to
 * `~/.gemini/antigravity/codex-swarm/`) and serves the live Aux-Pane web UI
 * (Board, Members, @mention Graph with Replay, and Raw inspector).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_ROOT =
  process.env.CODEX_SWARM_DATA_DIR || join(os.homedir(), '.gemini', 'antigravity', 'codex-swarm');

const STUCK_MS = 10 * 60 * 1000;
const STEP_ERROR_SETTLE_MS = 60 * 1000;
const QUOTA_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|rate.?limit|capacity/i;

const PRELOAD_JS = `(function() {
  const params = new URLSearchParams(window.location.search);
  const boot = window.__SIDECAR_BOOT__ || {};
  const token = params.get('token') || boot.token || '';
  const conversationId = params.get('conversationId') || boot.conversationId || '';

  function applyThemeScheme(bg) {
    if (!bg) return;
    const raw = String(bg).trim();
    let r, g, b;
    const m = raw.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/i);
    if (m) {
      r = Number(m[1]); g = Number(m[2]); b = Number(m[3]);
    } else if (/^#[0-9a-f]{6}$/i.test(raw)) {
      r = parseInt(raw.slice(1, 3), 16);
      g = parseInt(raw.slice(3, 5), 16);
      b = parseInt(raw.slice(5, 7), 16);
    } else {
      return;
    }
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    document.documentElement.setAttribute('data-theme', lum < 0.5 ? 'dark' : 'light');
  }

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'theme-change') {
      const vars = (data.payload && data.payload.cssVariables) || {};
      for (const [k, v] of Object.entries(vars)) {
        document.documentElement.style.setProperty(k, v);
      }
      if (vars['--background']) applyThemeScheme(vars['--background']);
    }
  });

  function secureFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (token) headers.set('X-Sidecar-Token', token);
    return fetch(url, { ...options, headers });
  }

  window.sidecar = { conversationId, fetch: secureFetch };
})();
`;

function statSafe(filePath) {
  try {
    const s = statSync(filePath);
    return { mtime: s.mtimeMs, size: s.size, ino: s.ino };
  } catch {
    return { mtime: 0, size: -1, ino: 0 };
  }
}

function readJsonSafe(filePath) {
  try {
    const obj = JSON.parse(readFileSync(filePath, 'utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function readJsonlSafe(filePath) {
  if (!existsSync(filePath)) return [];
  const out = [];
  let text = '';
  try { text = readFileSync(filePath, 'utf8'); } catch { return []; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') out.push(obj);
    } catch {}
  }
  return out;
}

function unquote(v) {
  if (typeof v !== 'string') return v == null ? '' : String(v);
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { return String(JSON.parse(s)); } catch { return s.slice(1, -1); }
  }
  return s;
}

function oneLine(s, maxLen = 96) {
  const out = String(s || '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > maxLen ? `${out.slice(0, maxLen - 1).trimEnd()}…` : out;
}

function parseMentions(text, names) {
  const byLower = new Map(names.map((n) => [n.toLowerCase(), n]));
  const mentions = [];
  const seen = new Set();
  let all = false;
  const re = /(?:^|[^a-zA-Z0-9_-])@([a-zA-Z0-9_-]+)/g;
  for (const m of String(text || '').matchAll(re)) {
    const tok = m[1].toLowerCase();
    if (tok === 'all') {
      all = true;
      continue;
    }
    const exact = byLower.get(tok);
    if (exact && !seen.has(exact)) {
      seen.add(exact);
      mentions.push(exact);
    }
  }
  return { mentions, all };
}

function describeToolCall(tc) {
  const name = tc?.name || '';
  if (!name) return '';
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  const summary = unquote(args.toolSummary) || unquote(args.toolAction);
  if (summary) return oneLine(summary);
  const p = unquote(args.Path || args.AbsolutePath || args.TargetFile);
  if (p) return `${name} ${basename(p)}`;
  return name;
}

function extractThinkingHeading(thinking) {
  if (typeof thinking !== 'string') return '';
  const matches = [...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g)];
  return matches.length ? oneLine(matches[matches.length - 1][1]) : '';
}

function summarizeTranscriptFile(filePath) {
  const st = statSafe(filePath);
  if (st.size < 0) return { key: '-', summary: null };
  const steps = readJsonlSafe(filePath);
  if (!steps.length) return { key: `${st.mtime}:${st.size}`, summary: null };

  const lastRaw = steps[steps.length - 1];
  const stepCount = Number.isFinite(lastRaw.step_index)
    ? Math.max(steps.length, Math.floor(lastRaw.step_index) + 1)
    : steps.length;

  let activity = '';
  let activityKind = '';
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s.type === 'USER_INPUT') break;
    if (s.type !== 'PLANNER_RESPONSE') continue;
    const calls = Array.isArray(s.tool_calls) ? s.tool_calls : [];
    const labeled = calls.map(describeToolCall).filter(Boolean).pop();
    const heading = extractThinkingHeading(s.thinking);
    if (labeled) {
      activity = labeled;
      activityKind = 'tool';
      break;
    }
    if (heading) {
      activity = heading;
      activityKind = 'thinking';
      break;
    }
  }

  // Turn is idle when the newest step is a PLANNER_RESPONSE with no tool calls.
  const idle =
    lastRaw.type === 'PLANNER_RESPONSE' &&
    (!Array.isArray(lastRaw.tool_calls) || lastRaw.tool_calls.length === 0);

  const last = {
    type: String(lastRaw.type || ''),
    status: String(lastRaw.status || ''),
    error: typeof lastRaw.error === 'string' ? oneLine(lastRaw.error, 240) : '',
  };

  return {
    key: `${st.mtime}:${st.size}:${st.ino}`,
    summary: { steps: stepCount, activity, activityKind, idle, last, mtime: st.mtime },
  };
}

function stepFailure(tr, now) {
  const last = tr?.last;
  if (!last) return null;
  const modelErr = last.type === 'ERROR_MESSAGE';
  const settledToolErr = last.status === 'ERROR' && now - (tr.mtime || 0) >= STEP_ERROR_SETTLE_MS;
  if (!modelErr && !settledToolErr) return null;
  const text = last.error || (modelErr ? 'model error' : 'step failed');
  return { kind: QUOTA_RE.test(text) ? 'quota' : 'error', text };
}

export function createBoardServer({ dataRoot = DEFAULT_DATA_ROOT, port = null, host = '127.0.0.1' } = {}) {
  const swarmsDir = join(dataRoot, 'swarms');
  const indexPath = join(dataRoot, 'index.json');

  const swarmDir = (id) => join(swarmsDir, id);

  function listSwarms() {
    const idx = readJsonSafe(indexPath);
    if (idx?.swarms && typeof idx.swarms === 'object') {
      const list = Object.values(idx.swarms)
        .filter((s) => s?.id && existsSync(join(swarmDir(s.id), 'members.json')))
        .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
      if (list.length) return list;
    }
    if (!existsSync(swarmsDir)) return [];
    const out = [];
    for (const id of readdirSync(swarmsDir)) {
      const mp = join(swarmDir(id), 'members.json');
      if (!existsSync(mp)) continue;
      const r = readJsonSafe(mp);
      const st = statSafe(mp);
      out.push({
        id,
        title: r?.title || id,
        cwd: r?.cwd || '',
        updatedAt: r?.updated_at || new Date(st.mtime || 0).toISOString(),
      });
    }
    return out.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
  }

  function resolveSwarm(convId, explicitSwarmId) {
    if (explicitSwarmId && existsSync(join(swarmDir(explicitSwarmId), 'members.json'))) {
      return explicitSwarmId;
    }
    if (convId && existsSync(join(swarmDir(convId), 'members.json'))) {
      return convId;
    }
    const idx = readJsonSafe(indexPath);
    if (convId && idx?.byConversationId?.[convId]) {
      const mapped = idx.byConversationId[convId];
      if (existsSync(join(swarmDir(mapped), 'members.json'))) return mapped;
    }
    if (idx?.latestSwarmId && existsSync(join(swarmDir(idx.latestSwarmId), 'members.json'))) {
      return idx.latestSwarmId;
    }
    const all = listSwarms();
    return all.length ? all[0].id : null;
  }

  function buildSnapshot(swarmId) {
    const dir = swarmDir(swarmId);
    const membersPath = join(dir, 'members.json');
    const boardPath = join(dir, 'board.jsonl');
    const mStat = statSafe(membersPath);
    const bStat = statSafe(boardPath);

    const roster = readJsonSafe(membersPath) || { title: 'Codex Swarm', cwd: '', members: {} };
    const rawMsgs = readJsonlSafe(boardPath);
    const names = Object.keys(roster.members || {}).filter(
      (n) => roster.members[n] && typeof roster.members[n] === 'object'
    );

    const postsMap = new Map();
    const edgeMap = new Map();
    const messages = rawMsgs.map((m, i) => {
      const seq = Number(m.seq) || i + 1;
      const agent = String(m.agent || '');
      const text = String(m.text || '');
      const time = m.time || '';
      const ts = time ? Date.parse(time) : NaN;
      const { mentions, all } = parseMentions(text, names);

      const prev = postsMap.get(agent) || { posts: 0, lastPostSeq: 0, lastPostTime: '' };
      postsMap.set(agent, { posts: prev.posts + 1, lastPostSeq: seq, lastPostTime: time });

      const directSet = new Set(mentions);
      const targets = new Set(all ? names : mentions);
      targets.delete(agent);
      for (const to of targets) {
        const key = `${agent}\0${to}`;
        const e = edgeMap.get(key) || { from: agent, to, count: 0, direct: 0, viaAll: 0 };
        e.count++;
        if (directSet.has(to)) e.direct++;
        else e.viaAll++;
        edgeMap.set(key, e);
      }

      return { seq, agent, text, time, ts: Number.isFinite(ts) ? ts : null, mentions, all };
    });

    const head = messages.length ? messages[messages.length - 1].seq : 0;
    const now = Date.now();
    const trKeys = [];

    const members = names.map((name) => {
      const m = roster.members[name];
      const trPath = join(dir, 'transcripts', `${m.conversation_id}.jsonl`);
      const trWrap = summarizeTranscriptFile(trPath);
      trKeys.push(`${name}:${trWrap.key}`);
      const tr = trWrap.summary;

      const status = m.killed
        ? 'killed'
        : m.active_turn_id
          ? 'working'
          : typeof tr?.idle === 'boolean'
            ? (tr.idle ? 'waiting' : 'working')
            : 'waiting';
      const lastRead = Number(m.last_read_seq) || 0;
      const failure = stepFailure(tr, now);

      return {
        name,
        role: m.role || 'worker',
        model: m.model || '',
        raw_model: m.raw_model || '',
        effort: m.effort || null,
        status,
        killed: Boolean(m.killed),
        codex_thread_id: m.codex_thread_id || null,
        codex_thread_name: m.codex_thread_name || null,
        codex_source: m.codex_source || null,
        cwd: m.cwd || roster.cwd || '',
        worktree_branch: m.worktree_branch || null,
        last_read_seq: lastRead,
        unread: Math.max(0, head - lastRead),
        steps: tr?.steps || 0,
        activity: tr?.activity || '',
        activityKind: tr?.activityKind || '',
        failure,
        transcriptMtime: tr?.mtime || 0,
        ...(postsMap.get(name) || { posts: 0, lastPostSeq: 0, lastPostTime: '' }),
      };
    });

    members.sort(
      (a, b) =>
        (a.role === 'coordinator' ? 0 : 1) - (b.role === 'coordinator' ? 0 : 1) ||
        a.name.localeCompare(b.name)
    );

    const systemAttention = [];
    for (const m of members) {
      if (m.killed) continue;
      if (m.failure) {
        systemAttention.push({
          id: `err-${m.name}`,
          kind: m.failure.kind,
          member: m.name,
          text: `${m.name}: ${m.failure.kind === 'quota' ? 'rate limit / quota' : 'turn failed'}`,
          detail: m.failure.text,
        });
      } else if (m.status === 'working' && m.transcriptMtime && now - m.transcriptMtime > STUCK_MS) {
        systemAttention.push({
          id: `stuck-${m.name}`,
          kind: 'stuck',
          member: m.name,
          text: `${m.name}: working with no transcript updates for > 10 min`,
          detail: '',
        });
      }
    }

    const etagSource = [
      swarmId,
      roster.title || '',
      `${mStat.mtime}:${mStat.size}:${mStat.ino}`,
      `${bStat.mtime}:${bStat.size}:${bStat.ino}`,
      trKeys.join(','),
      systemAttention.map((a) => `${a.id}:${a.detail}`).join('|'),
    ].join('|');
    const etag = createHash('sha256').update(etagSource).digest('hex').slice(0, 32);

    return {
      swarm: swarmId,
      id: swarmId,
      title: roster.title || 'Codex Swarm',
      cwd: roster.cwd || '',
      head,
      etag,
      members,
      messages,
      edges: [...edgeMap.values()],
      systemAttention,
      swarms: listSwarms().map((s) => ({ id: s.id, title: s.title, updatedAt: s.updatedAt })),
    };
  }

  function readRaw(swarmId) {
    const dir = swarmDir(swarmId);
    let members = '';
    let board = '';
    try { members = readFileSync(join(dir, 'members.json'), 'utf8'); } catch {}
    try { board = readFileSync(join(dir, 'board.jsonl'), 'utf8'); } catch {}
    return { members, board };
  }

  function sendJson(res, obj, status = 200) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  function sendText(res, text, contentType, status = 200) {
    const body = Buffer.from(text, 'utf8');
    res.writeHead(status, {
      'Content-Type': contentType,
      'Content-Length': body.length,
      'Cache-Control': 'no-cache',
    });
    res.end(body);
  }

  const server = http.createServer((req, res) => {
    try {
      if (req.method !== 'GET') return sendJson(res, { error: 'Method not allowed' }, 405);
      const url = new URL(req.url || '/', `http://${host}`);
      const p = url.pathname;
      const q = Object.fromEntries(url.searchParams.entries());

      if (p === '/' || p === '/index.html') {
        return sendText(res, readFileSync(join(__dirname, 'index.html'), 'utf8'), 'text/html; charset=utf-8');
      }
      if (p === '/styles.css') {
        return sendText(res, readFileSync(join(__dirname, 'styles.css'), 'utf8'), 'text/css; charset=utf-8');
      }
      if (p === '/app.js') {
        return sendText(res, readFileSync(join(__dirname, 'app.js'), 'utf8'), 'application/javascript; charset=utf-8');
      }
      if (p === '/preload.js') {
        return sendText(res, PRELOAD_JS, 'application/javascript; charset=utf-8');
      }
      if (p === '/healthz') {
        return sendJson(res, { ok: true, dataRoot });
      }
      if (p === '/api/swarms') {
        return sendJson(res, { swarms: listSwarms() });
      }
      if (p === '/api/swarm/raw') {
        const swarmId = resolveSwarm(q.conversationId || '', q.swarmId || '');
        if (!swarmId) return sendJson(res, { swarm: null, raw: null });
        return sendJson(res, { swarm: swarmId, raw: readRaw(swarmId) });
      }
      if (p === '/api/swarm') {
        const swarmId = resolveSwarm(q.conversationId || '', q.swarmId || '');
        if (!swarmId) {
          return sendJson(res, { swarm: null, swarms: listSwarms() });
        }
        const snap = buildSnapshot(swarmId);
        if (q.etag && q.etag === snap.etag) {
          return sendJson(res, { swarm: swarmId, unchanged: true, etag: snap.etag });
        }
        return sendJson(res, snap);
      }

      return sendText(res, 'Not found', 'text/plain; charset=utf-8', 404);
    } catch (err) {
      process.stderr.write(`[codex_swarm_board] error: ${err?.stack || err}\n`);
      return sendJson(res, { error: err?.message || 'Internal error' }, 500);
    }
  });

  const listenPort = port ?? (parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || '8095', 10) || 8095);
  return {
    server,
    listen() {
      return new Promise((resolve) => {
        server.listen(listenPort, host, () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : listenPort);
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// Run directly when executed as the sidecar entrypoint.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const app = createBoardServer();
  app.listen().then((actualPort) => {
    process.stderr.write(`[codex_swarm_board] listening on http://127.0.0.1:${actualPort} (data: ${DEFAULT_DATA_ROOT})\n`);
  });
}
