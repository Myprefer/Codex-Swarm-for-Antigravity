/**
 * Live end-to-end smoke test against your local shared Codex app-server daemon.
 *
 * Run via: `npm run test:e2e`
 * Creates 1 short read-only test thread on the shared daemon, verifies it appears
 * in default `thread/list` (`source: "vscode"`), verifies the clean-room Swarm Board
 * HTTP API, and deletes the temporary test thread on cleanup.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBoardServer } from '../sidecars/codex_swarm_board/main.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const tmpDataDir = mkdtempSync(path.join(os.tmpdir(), 'codex-swarm-e2e-'));
const boardApp = createBoardServer({ dataRoot: tmpDataDir, port: 0 });
const boardPort = await boardApp.listen();

const mcp = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'mcp_server.mjs')], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, CODEX_SWARM_DATA_DIR: tmpDataDir },
});
mcp.stderr.on('data', (d) => process.stderr.write(`[mcp] ${d}`));

let nextId = 1;
const pending = new Map();
let buf = '';
mcp.stdout.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  const lines = buf.split('\n');
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
  }
});

const rpc = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

async function callTool(name, args = {}) {
  const res = await rpc('tools/call', { name, arguments: args });
  const text = res?.content?.[0]?.text || '';
  if (res?.isError) throw new Error(`${name} failed: ${text}`);
  return JSON.parse(text);
}

let swarmId = null;
try {
  const initRes = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'codex-swarm-e2e', version: '0.1.0' },
  });
  assert.equal(initRes.serverInfo.name, 'codex-swarm');

  const modelsRes = await callTool('codex_swarm_models');
  assert.ok(modelsRes.models.length > 0, 'Expected at least 1 available Codex model');
  const fastModel = modelsRes.models.find((m) => /luna|mini/i.test(m.id))?.id || modelsRes.models[0].id;
  console.log(`[e2e] Using Codex model: ${fastModel}`);

  const created = await callTool('codex_swarm_create', { title: 'E2E Verification', cwd: os.tmpdir() });
  swarmId = created.swarm_id;

  const added = await callTool('codex_swarm_add', {
    swarm_id: swarmId,
    name: 'alpha',
    model: fastModel,
    effort: 'low',
    sandbox: 'read-only',
    brief: 'Remember this exact secret token: MANGO-7391. Reply with exactly: STORED @coordinator',
  });
  assert.equal(added.codex_source, 'vscode');
  assert.equal(added.visible_in_codex_ui, true);
  console.log(`[e2e] Turn 1 started on thread: ${added.codex_thread_id} (${added.codex_thread_name})`);

  const waited1 = await callTool('codex_swarm_wait', {
    swarm_id: swarmId,
    wait_for: 'all_idle',
    timeout_seconds: 45,
  });
  assert.ok(waited1.new_messages.some((m) => m.agent === 'alpha'));
  console.log(`[e2e] Turn 1 reply: ${waited1.new_messages[0].text}`);

  // Turn 2 on the EXACT SAME Codex thread — verify continuous multi-turn memory!
  const posted2 = await callTool('codex_swarm_post', {
    swarm_id: swarmId,
    text: '@alpha What was the exact secret token I asked you to remember in the previous turn? Reply with ONLY that token and @coordinator.',
  });
  assert.equal(posted2.dispatched[0]?.worker, 'alpha');
  assert.equal(posted2.dispatched[0]?.action, 'started');

  const waited2 = await callTool('codex_swarm_wait', {
    swarm_id: swarmId,
    wait_for: 'all_idle',
    timeout_seconds: 45,
  });
  const reply2 = waited2.new_messages.find((m) => m.agent === 'alpha')?.text || '';
  console.log(`[e2e] Turn 2 reply (same session): ${reply2}`);
  assert.ok(reply2.includes('MANGO-7391'), `Expected Turn 2 to recall MANGO-7391 from same thread, got: ${reply2}`);

  const statusAfter = await callTool('codex_swarm_status', { swarm_id: swarmId });
  const alphaStatus = statusAfter.members.find((m) => m.name === 'alpha');
  assert.equal(alphaStatus.codex_thread_id, added.codex_thread_id, 'Thread ID must remain identical across turns');

  // Verify the worker thread appears in Codex's default interactive thread/list
  const threadsRes = await callTool('codex_swarm_threads', { limit: 20 });
  const visible = threadsRes.threads.find((t) => t.id === added.codex_thread_id);
  assert.ok(visible && visible.source === 'vscode', 'Worker thread must appear in default Codex thread/list');
  console.log(`[e2e] Confirmed visible in Codex App / VS Code default thread/list (source=${visible.source})`);

  // Verify clean-room Board sidecar endpoints
  const snap = await fetch(`http://127.0.0.1:${boardPort}/api/swarm`).then((r) => r.json());
  assert.equal(snap.title, 'E2E Verification');
  assert.ok(snap.messages.length >= 4, 'Expected >= 4 board messages across 2 turns');
  assert.ok(snap.edges.some((e) => e.from === 'coordinator' && e.to === 'alpha' && e.count >= 2));
  assert.ok(snap.edges.some((e) => e.from === 'alpha' && e.to === 'coordinator' && e.count >= 2));
  console.log('[e2e] Clean-room Board sidecar verified OK (2-turn multi-turn conversation)');

  console.log('[e2e] ALL LIVE E2E CHECKS PASSED!');
} finally {
  if (swarmId) {
    try {
      await callTool('codex_swarm_delete', { swarm_id: swarmId, codex_thread_action: 'delete' });
      console.log('[e2e] Cleaned up test thread and swarm data');
    } catch (err) {
      console.error('[e2e] Cleanup warning:', err.message);
    }
  }
  mcp.kill();
  await boardApp.close();
  rmSync(tmpDataDir, { recursive: true, force: true });
}
