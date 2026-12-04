/**
 * Offline unit & integration test suite for Codex Swarm for Antigravity.
 * Runs with `node --test test/unit.test.mjs` — zero API calls, zero external dependencies.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CodexDaemonClient } from '../server/codex_client.mjs';
import {
  CodexSwarmOrchestrator,
  describeCodexItem,
  parseMentions,
} from '../server/orchestrator.mjs';
import { normalizeWorkerName, SwarmStore } from '../server/swarm_store.mjs';
import { createBoardServer } from '../sidecars/codex_swarm_board/main.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'codex-swarm-test-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---- Minimal RFC 6455 WebSocket-over-UDS test server ----
function encodeServerFrame(opcode, payloadBuf, fin = true) {
  const b0 = (fin ? 0x80 : 0x00) | opcode;
  let hdr;
  if (payloadBuf.length < 126) {
    hdr = Buffer.from([b0, payloadBuf.length]);
  } else if (payloadBuf.length < 65536) {
    hdr = Buffer.alloc(4);
    hdr[0] = b0;
    hdr[1] = 126;
    hdr.writeUInt16BE(payloadBuf.length, 2);
  } else {
    hdr = Buffer.alloc(10);
    hdr[0] = b0;
    hdr[1] = 127;
    hdr.writeBigUInt64BE(BigInt(payloadBuf.length), 2);
  }
  return Buffer.concat([hdr, payloadBuf]);
}

function startMockUnixWsServer(sockPath, onMessage) {
  const server = net.createServer((sock) => {
    let upgraded = false;
    let buf = Buffer.alloc(0);

    const sendJson = (obj, { fragment = false } = {}) => {
      const raw = Buffer.from(JSON.stringify(obj), 'utf8');
      if (fragment && raw.length > 8) {
        const mid = Math.floor(raw.length / 2);
        sock.write(encodeServerFrame(0x1, raw.subarray(0, mid), false));
        sock.write(encodeServerFrame(0x0, raw.subarray(mid), true));
      } else {
        sock.write(encodeServerFrame(0x1, raw, true));
      }
    };

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const hdr = buf.subarray(0, idx).toString('utf8');
        const keyMatch = hdr.match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
        const accept = crypto
          .createHash('sha1')
          .update(`${keyMatch?.[1]?.trim() || ''}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64');
        sock.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
        );
        upgraded = true;
        buf = buf.subarray(idx + 4);
      }
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        let mask = null;
        if (masked) { if (buf.length < off + 4) return; mask = buf.subarray(off, off + 4); off += 4; }
        if (buf.length < off + len) return;
        const payload = Buffer.from(buf.subarray(off, off + len));
        buf = buf.subarray(off + len);
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        if (opcode === 0x1) {
          onMessage(JSON.parse(payload.toString('utf8')), { sendJson, sock });
        }
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(sockPath, () => resolve(server));
  });
}

// ---- Test 1: CodexDaemonClient over mock Unix WebSocket ----
test('CodexDaemonClient performs WS handshake, fragmented frames, and JSON-RPC', async () => {
  const dir = makeTempDir();
  const sockPath = path.join(dir, 'mock-codex.sock');
  const receivedNotifications = [];

  const mockServer = await startMockUnixWsServer(sockPath, (msg, { sendJson }) => {
    if (msg.method === 'initialize') {
      sendJson({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'MockCodex/1.0' } });
    } else if (msg.method === 'model/list') {
      // Send fragmented WS frame to verify reassembly
      sendJson(
        {
          jsonrpc: '2.0',
          id: msg.id,
          result: { data: [{ id: 'gpt-6.2-sol', isDefault: true }, { id: 'gpt-6-luna' }] },
        },
        { fragment: true }
      );
      sendJson({ jsonrpc: '2.0', method: 'thread/status/changed', params: { threadId: 't-1' } });
    }
  });

  const client = new CodexDaemonClient({ sockPath });
  client.on('notification', (n) => receivedNotifications.push(n));

  try {
    const models = await client.listModels();
    assert.deepEqual(models.map((m) => m.id), ['gpt-6.2-sol', 'gpt-6-luna']);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(receivedNotifications.length, 1);
    assert.equal(receivedNotifications[0].method, 'thread/status/changed');
  } finally {
    client.close();
    await new Promise((r) => mockServer.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Test 2: SwarmStore, worker names, mention parsing, and item descriptions ----
test('SwarmStore, mention parser, and Codex item descriptor', () => {
  assert.equal(normalizeWorkerName('Backend_1'), 'backend_1');
  assert.throws(() => normalizeWorkerName('coordinator'));
  assert.throws(() => normalizeWorkerName('all'));
  assert.throws(() => normalizeWorkerName('bad name!'));

  const m = parseMentions('Hey @Backend and @ALL (cc foo@backend.com, @unknown)', [
    'coordinator',
    'backend',
    'reviewer',
  ]);
  assert.deepEqual(m.mentions, ['backend']);
  assert.equal(m.all, true);

  assert.equal(
    describeCodexItem({ type: 'commandExecution', command: ['npm', 'test'] })?.summary,
    'Run: npm test'
  );
  assert.equal(
    describeCodexItem({ type: 'fileChange', changes: [{ path: '/a/b/auth.ts' }, { path: '/a/b/user.ts' }] })?.summary,
    'Edit auth.ts (+1)'
  );
  assert.equal(
    describeCodexItem({ type: 'reasoning', summary: ['Check JWT expiry'] })?.heading,
    'Check JWT expiry'
  );

  const dir = makeTempDir();
  try {
    const store = new SwarmStore(dir);
    const roster = store.createSwarm({ title: 'Unit Swarm', cwd: '/tmp', coordinatorConversationId: 'conv-123' });
    assert.equal(store.resolveSwarmId(null, 'conv-123'), roster.id);

    const p1 = store.appendPost(roster.id, 'coordinator', '@alpha hello');
    const p2 = store.appendPost(roster.id, 'alpha', '@coordinator hi');
    assert.equal(p1.seq, 1);
    assert.equal(p2.seq, 2);
    assert.equal(store.readBoard(roster.id).length, 2);

    store.deleteSwarmData(roster.id);
    assert.equal(store.getRoster(roster.id), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Test 3: Orchestrator lifecycle, @mention auto-routing, steer, hop limit, and Board HTTP API ----
class FakeCodexClient extends EventEmitter {
  constructor() {
    super();
    this.connected = true;
    this.calls = [];
    this.seq = 1;
  }
  async ensureConnected() { this.connected = true; }
  async listModels() { return [{ id: 'gpt-6-luna', isDefault: true }]; }
  async startThread(opts) {
    this.calls.push({ method: 'thread/start', opts });
    const id = `01a20000-0000-7000-8000-${String(this.seq++).padStart(12, '0')}`;
    return { thread: { id, source: 'vscode', status: { type: 'idle' } }, model: opts.model || 'gpt-6-luna' };
  }
  async setThreadName(threadId, name) { this.calls.push({ method: 'thread/name/set', threadId, name }); }
  async startTurn(opts) {
    this.calls.push({ method: 'turn/start', opts });
    const turnId = `turn-${this.seq++}`;
    return { turn: { id: turnId, status: 'inProgress' } };
  }
  async steerTurn(opts) { this.calls.push({ method: 'turn/steer', opts }); return { turnId: opts.expectedTurnId }; }
  async interruptTurn(threadId, turnId) { this.calls.push({ method: 'turn/interrupt', threadId, turnId }); }
  async deleteThread(threadId) { this.calls.push({ method: 'thread/delete', threadId }); }
  close() {}
}

test('Orchestrator translates streaming events, auto-routes @mentions, and feeds clean-room Board API', async () => {
  const dir = makeTempDir();
  const fakeCodex = new FakeCodexClient();
  const orch = new CodexSwarmOrchestrator({ dataRoot: dir, codexClient: fakeCodex, maxAutoHops: 2 });
  const boardApp = createBoardServer({ dataRoot: dir, port: 0 });
  const port = await boardApp.listen();

  try {
    const sw = orch.createSwarm({ title: 'Auth Refactor', cwd: '/tmp', coordinatorConversationId: 'conv-abc' });
    const wA = await orch.addWorker({ swarmId: sw.swarm_id, name: 'backend', brief: 'Implement auth', model: 'gpt-6-luna' });
    const wB = await orch.addWorker({ swarmId: sw.swarm_id, name: 'reviewer', brief: 'Stand by for backend', model: 'gpt-6-luna' });

    assert.equal(wA.visible_in_codex_ui, true);
    assert.equal(wA.codex_source, 'vscode');

    // Simulate backend running a command tool while working
    const turnA = fakeCodex.calls.find((c) => c.method === 'turn/start' && c.opts.threadId === wA.codex_thread_id);
    fakeCodex.emit('notification', {
      method: 'item/started',
      params: { threadId: wA.codex_thread_id, item: { type: 'commandExecution', command: ['pytest', '-q'] } },
    });

    // Check Board UI reflects live working status + shimmering activity!
    const liveSnap = await fetch(`http://127.0.0.1:${port}/api/swarm?conversationId=conv-abc`).then((r) => r.json());
    const backendRow = liveSnap.members.find((m) => m.name === 'backend');
    assert.equal(backendRow.status, 'working');
    assert.equal(backendRow.activity, 'Run: pytest -q');

    // Test mid-turn steer while backend is busy
    const steerRes = await orch.steerWorker({ swarmId: sw.swarm_id, name: 'backend', message: 'Also add token TTL test' });
    assert.equal(steerRes.action, 'steered');

    // Complete reviewer's initial turn first so it's idle to receive backend's handoff
    fakeCodex.emit('notification', {
      method: 'turn/completed',
      params: {
        threadId: wB.codex_thread_id,
        turn: { id: 't-rev-1', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'Ready @coordinator' }] },
      },
    });

    // Now complete backend's turn with an @reviewer handoff — should auto-wake reviewer!
    const waitPromise = orch.waitForEvents({ swarmId: sw.swarm_id, waitFor: 'any_post', timeoutSeconds: 5 });
    fakeCodex.emit('notification', {
      method: 'turn/completed',
      params: {
        threadId: wA.codex_thread_id,
        turn: {
          id: 't-be-1',
          status: 'completed',
          items: [{ type: 'agentMessage', phase: 'final_answer', text: 'Done! @reviewer please audit auth.ts' }],
        },
      },
    });
    const waited = await waitPromise;
    assert.equal(waited.reason, 'new_posts');

    // Give microtask auto-routing a tick
    await new Promise((r) => setTimeout(r, 30));
    const reviewerTurns = fakeCodex.calls.filter(
      (c) => c.method === 'turn/start' && c.opts.threadId === wB.codex_thread_id
    );
    assert.equal(reviewerTurns.length, 2, 'reviewer should have been auto-woken by backend @mention');

    // Verify Board UI HTML, preload, ETag unchanged, edges, and Raw endpoint
    const html = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
    assert.ok(html.includes('Codex Swarm'));
    const snap2 = await fetch(`http://127.0.0.1:${port}/api/swarm`).then((r) => r.json());
    assert.ok(snap2.edges.some((e) => e.from === 'backend' && e.to === 'reviewer'));
    const cached = await fetch(`http://127.0.0.1:${port}/api/swarm?etag=${snap2.etag}`).then((r) => r.json());
    assert.equal(cached.unchanged, true);
    const raw = await fetch(`http://127.0.0.1:${port}/api/swarm/raw`).then((r) => r.json());
    assert.ok(raw.raw.members.includes('backend'));
    assert.ok(raw.raw.board.includes('please audit auth.ts'));
  } finally {
    orch.close();
    await boardApp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Test 4: MCP server stdio protocol ----
test('MCP server responds cleanly to initialize, ping, and tools/list', async () => {
  const dir = makeTempDir();
  const proc = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'mcp_server.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, CODEX_SWARM_DATA_DIR: dir },
  });

  let buf = '';
  const pending = new Map();
  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const send = (id, method, params = {}) =>
    new Promise((resolve) => {
      pending.set(id, resolve);
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const init = await send(1, 'initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'codex-swarm');

    const ping = await send(2, 'ping');
    assert.deepEqual(ping.result, {});

    const tools = await send(3, 'tools/list');
    assert.equal(tools.result.tools.length, 14);
    assert.ok(tools.result.tools.every((t) => t.name.startsWith('codex_swarm_')));
  } finally {
    proc.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Test 5: Default single-session mode (omitted worker name -> "codex" + auto-resolve) ----
test('Default single-session mode defaults to "codex" and auto-resolves follow-up calls', async () => {
  const dir = makeTempDir();
  const fakeCodex = new FakeCodexClient();
  const orch = new CodexSwarmOrchestrator({ dataRoot: dir, codexClient: fakeCodex });

  try {
    const sw = orch.createSwarm({ title: 'Single Session', cwd: '/tmp' });
    const w = await orch.addWorker({ swarmId: sw.swarm_id, brief: 'Check build status' });
    assert.equal(w.name, 'codex');

    const startCall = fakeCodex.calls.find((c) => c.method === 'thread/start');
    assert.equal(startCall.opts.developerInstructions, null);
    const firstTurn = fakeCodex.calls.find((c) => c.method === 'turn/start');
    assert.equal(firstTurn.opts.text, 'Check build status');

    // Complete Turn 1
    fakeCodex.emit('notification', {
      method: 'turn/completed',
      params: {
        threadId: w.codex_thread_id,
        turn: { id: 't-1', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'Build OK @coordinator' }] },
      },
    });

    // Follow-up steer & model switch WITHOUT specifying `name` — auto-resolves sole active worker "codex"
    const switched = await orch.changeWorkerModel({ swarmId: sw.swarm_id, model: 'gpt-6.2-sol', effort: 'high' });
    assert.equal(switched.worker, 'codex');

    const turn2 = await orch.steerWorker({ swarmId: sw.swarm_id, message: 'Now run unit tests' });
    assert.equal(turn2.worker, 'codex');
    assert.equal(turn2.action, 'started');

    const startTurnCalls = fakeCodex.calls.filter((c) => c.method === 'turn/start');
    assert.equal(startTurnCalls.length, 2);
    assert.equal(startTurnCalls[0].opts.threadId, startTurnCalls[1].opts.threadId);
    assert.equal(startTurnCalls[1].opts.model, 'gpt-6.2-sol');
  } finally {
    orch.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
