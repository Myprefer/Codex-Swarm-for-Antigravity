/**
 * Shared Codex App-Server Daemon RPC Client (RFC 6455 WebSocket over Unix Domain Socket).
 *
 * Connects directly to `$CODEX_HOME/app-server-control/app-server-control.sock`
 * (starting `codex app-server daemon start` if not yet running) so every thread
 * created here lives inside the SAME daemon used by Codex Desktop App, the VS Code
 * extension, and `codex` TUI — giving `source: "vscode"`, live streaming visibility,
 * and seamless human takeover.
 */
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const DEFAULT_CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const DEFAULT_SOCK_PATH = path.join(DEFAULT_CODEX_HOME, 'app-server-control', 'app-server-control.sock');
const CLIENT_INFO = { name: 'codex-swarm', version: '0.1.0' };

export function resolveCodexBin() {
  const candidates = [
    process.env.CODEX_BIN,
    path.join(path.dirname(process.execPath), 'codex'),
    path.join(os.homedir(), '.local', 'bin', 'codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    '/usr/bin/codex',
    'codex',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'codex' || existsSync(c)) return c;
  }
  return 'codex';
}

function execFileAsync(bin, args, opts = {}) {
  const extraBinDir = path.dirname(process.execPath);
  const env = {
    ...process.env,
    PATH: process.env.PATH?.includes(extraBinDir)
      ? process.env.PATH
      : `${extraBinDir}:${process.env.PATH || ''}`,
    ...opts.env,
  };
  return new Promise((resolve, reject) => {
    execFile(bin, args, { encoding: 'utf8', timeout: 15000, ...opts, env }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export class CodexDaemonClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.sockPath = opts.sockPath || DEFAULT_SOCK_PATH;
    this.clientInfo = opts.clientInfo || CLIENT_INFO;
    this.codexBin = opts.codexBin || resolveCodexBin();
    this.sock = null;
    this.connected = false;
    this.connecting = null;
    this.upgraded = false;
    this.buf = Buffer.alloc(0);
    this.fragOpcode = 0;
    this.fragChunks = [];
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer, method }
    this.serverInfo = null;
    this.closedByUser = false;
  }

  async ensureConnected() {
    if (this.connected && this.sock && !this.sock.destroyed) return;
    if (this.connecting) return this.connecting;
    this.connecting = this._connectWithAutoStart().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async _connectWithAutoStart() {
    this.closedByUser = false;
    try {
      await this._dialAndHandshake();
      return;
    } catch (firstErr) {
      // Try starting the shared daemon if socket missing or refused.
      try {
        await execFileAsync(this.codexBin, ['app-server', 'daemon', 'start']);
      } catch {
        // Ignore start error; we'll retry dialing and surface the real socket error if it still fails.
      }
      let lastErr = firstErr;
      for (let attempt = 0; attempt < 16; attempt++) {
        await sleep(500);
        try {
          await this._dialAndHandshake();
          return;
        } catch (err) {
          lastErr = err;
        }
      }
      throw new Error(
        `Failed to connect to Codex shared app-server daemon at ${this.sockPath}: ${lastErr?.message || lastErr}`
      );
    }
  }

  _dialAndHandshake() {
    return new Promise((resolve, reject) => {
      if (this.sock) {
        try { this.sock.destroy(); } catch {}
        this.sock = null;
      }
      this.upgraded = false;
      this.buf = Buffer.alloc(0);
      this.fragOpcode = 0;
      this.fragChunks = [];

      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        try { sock.destroy(); } catch {}
        reject(err);
      };

      const sock = net.createConnection(this.sockPath, () => {
        const wsKey = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET / HTTP/1.1\r\n` +
          `Host: localhost\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${wsKey}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`
        );
      });

      const connectTimer = setTimeout(() => fail(new Error('WebSocket upgrade timed out')), 8000);

      sock.on('error', (err) => {
        clearTimeout(connectTimer);
        if (!settled) {
          fail(err);
        } else {
          this._handleDisconnect(err);
        }
      });

      sock.on('close', () => {
        clearTimeout(connectTimer);
        if (!settled) {
          fail(new Error('Socket closed during WebSocket handshake'));
        } else {
          this._handleDisconnect(new Error('Codex daemon connection closed'));
        }
      });

      sock.on('data', (chunk) => {
        this.buf = Buffer.concat([this.buf, chunk]);
        if (!this.upgraded) {
          const headerEnd = this.buf.indexOf('\r\n\r\n');
          if (headerEnd < 0) return;
          const headerText = this.buf.subarray(0, headerEnd).toString('utf8');
          if (!headerText.startsWith('HTTP/1.1 101')) {
            clearTimeout(connectTimer);
            return fail(new Error(`Unexpected WebSocket upgrade response: ${headerText.split('\r\n')[0]}`));
          }
          this.upgraded = true;
          this.sock = sock;
          this.connected = true;
          this.buf = this.buf.subarray(headerEnd + 4);
          clearTimeout(connectTimer);

          // Run JSON-RPC initialize -> initialized handshake before resolving connect.
          this._rawRequest('initialize', {
            clientInfo: this.clientInfo,
            capabilities: { experimentalApi: true },
          }, 10000)
            .then((initRes) => {
              this.serverInfo = initRes;
              this._rawNotify('initialized');
              if (!settled) {
                settled = true;
                this.emit('connected', initRes);
                resolve(initRes);
              }
            })
            .catch((err) => fail(err));
        }
        this._drainFrames();
      });
    });
  }

  _handleDisconnect(err) {
    const wasConnected = this.connected;
    this.connected = false;
    this.upgraded = false;
    this.sock = null;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
    if (wasConnected && !this.closedByUser) {
      this.emit('disconnected', err);
    }
  }

  _drainFrames() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const bigLen = this.buf.readBigUInt64BE(2);
        if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
          this.sock?.destroy(new Error('WebSocket frame exceeds safe integer length'));
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }

      let maskKey = null;
      if (masked) {
        if (this.buf.length < offset + 4) return;
        maskKey = this.buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buf.length < offset + len) return;

      let payload = Buffer.from(this.buf.subarray(offset, offset + len));
      this.buf = this.buf.subarray(offset + len);
      if (maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }

      // Control frames (may be interleaved inside fragmented data messages)
      if (opcode === 0x8) {
        // Close
        try { this._sendFrame(0x8, payload.subarray(0, 2)); } catch {}
        this.sock?.end();
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        this._sendFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) {
        // Pong
        continue;
      }

      // Data frames (text=0x1, binary=0x2, continuation=0x0)
      if (opcode !== 0x0) {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
      } else {
        this.fragChunks.push(payload);
      }

      if (fin) {
        const full = this.fragChunks.length === 1 ? this.fragChunks[0] : Buffer.concat(this.fragChunks);
        const messageOpcode = this.fragOpcode;
        this.fragOpcode = 0;
        this.fragChunks = [];
        if (messageOpcode === 0x1) {
          this._handleTextMessage(full.toString('utf8'));
        }
      }
    }
  }

  _handleTextMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    // Response to our client->server request
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || JSON.stringify(msg.error));
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Server -> Client JSON-RPC Request (e.g., approval or dynamic tool call)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      this.emit('serverRequest', msg);
      return;
    }

    // Server -> Client JSON-RPC Notification
    if (typeof msg.method === 'string') {
      this.emit('notification', msg);
    }
  }

  _sendFrame(opcode, data) {
    if (!this.sock || this.sock.destroyed) {
      throw new Error('Codex daemon socket is not connected');
    }
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const mask = crypto.randomBytes(4);
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    const maskedPayload = Buffer.allocUnsafe(payload.length);
    for (let i = 0; i < payload.length; i++) {
      maskedPayload[i] = payload[i] ^ mask[i & 3];
    }
    this.sock.write(Buffer.concat([header, mask, maskedPayload]));
  }

  _rawRequest(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this._sendFrame(0x1, JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  _rawNotify(method, params) {
    const msg = params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method };
    this._sendFrame(0x1, JSON.stringify(msg));
  }

  respond(id, result) {
    this._sendFrame(0x1, JSON.stringify({ jsonrpc: '2.0', id, result }));
  }

  respondError(id, code, message, data) {
    const error = data !== undefined ? { code, message, data } : { code, message };
    this._sendFrame(0x1, JSON.stringify({ jsonrpc: '2.0', id, error }));
  }

  async request(method, params = {}, timeoutMs = 30000) {
    await this.ensureConnected();
    return this._rawRequest(method, params, timeoutMs);
  }

  // ---- High-level Codex App-Server API helpers ----

  async listModels() {
    const res = await this.request('model/list', {});
    const raw = res?.data || res?.models || [];
    return raw.map((m) => ({
      id: m.id || m.model || m.slug || '',
      displayName: m.displayName || m.name || m.id || m.model || '',
      description: m.description || '',
      defaultReasoningEffort: m.defaultReasoningEffort || null,
      supportedReasoningEfforts: m.supportedReasoningEfforts || null,
      isDefault: Boolean(m.isDefault),
    })).filter((m) => m.id);
  }

  async startThread({
    cwd,
    model = null,
    sandbox = 'workspace-write',
    approvalPolicy = 'never',
    approvalsReviewer = 'auto_review',
    developerInstructions = null,
    ephemeral = false,
  }) {
    const params = {
      ephemeral,
      cwd,
      threadSource: 'user',
      sandbox,
      approvalPolicy,
      approvalsReviewer,
    };
    if (model) params.model = model;
    if (developerInstructions) params.developerInstructions = developerInstructions;
    return this.request('thread/start', params);
  }

  async resumeThread({
    threadId,
    cwd = null,
    model = null,
    sandbox = null,
    approvalPolicy = null,
    approvalsReviewer = null,
    developerInstructions = null,
  }) {
    const params = { threadId };
    if (cwd) params.cwd = cwd;
    if (model) params.model = model;
    if (sandbox) params.sandbox = sandbox;
    if (approvalPolicy) params.approvalPolicy = approvalPolicy;
    if (approvalsReviewer) params.approvalsReviewer = approvalsReviewer;
    if (developerInstructions) params.developerInstructions = developerInstructions;
    return this.request('thread/resume', params);
  }

  async forkThread({
    threadId,
    cwd = null,
    model = null,
    sandbox = null,
    approvalPolicy = null,
    developerInstructions = null,
  }) {
    const params = { threadId, ephemeral: false, threadSource: 'user' };
    if (cwd) params.cwd = cwd;
    if (model) params.model = model;
    if (sandbox) params.sandbox = sandbox;
    if (approvalPolicy) params.approvalPolicy = approvalPolicy;
    if (developerInstructions) params.developerInstructions = developerInstructions;
    return this.request('thread/fork', params);
  }

  async setThreadName(threadId, name) {
    return this.request('thread/name/set', { threadId, name });
  }

  async startTurn({ threadId, text, model = null, effort = null, cwd = null, approvalPolicy = null }) {
    const params = {
      threadId,
      input: [{ type: 'text', text }],
    };
    if (model) params.model = model;
    if (effort) params.effort = effort;
    if (cwd) params.cwd = cwd;
    if (approvalPolicy) params.approvalPolicy = approvalPolicy;
    return this.request('turn/start', params);
  }

  async steerTurn({ threadId, expectedTurnId, text }) {
    return this.request('turn/steer', {
      threadId,
      expectedTurnId,
      input: [{ type: 'text', text }],
    });
  }

  async interruptTurn(threadId, turnId = null) {
    const params = turnId ? { threadId, turnId } : { threadId };
    return this.request('turn/interrupt', params);
  }

  async readThread(threadId) {
    return this.request('thread/read', { threadId });
  }

  async listThreads(params = {}) {
    return this.request('thread/list', params);
  }

  async listLoadedThreads() {
    return this.request('thread/loaded/list', {});
  }

  async archiveThread(threadId) {
    return this.request('thread/archive', { threadId });
  }

  async deleteThread(threadId) {
    return this.request('thread/delete', { threadId });
  }

  close() {
    this.closedByUser = true;
    this.connected = false;
    if (this.sock) {
      try { this.sock.destroy(); } catch {}
      this.sock = null;
    }
  }
}
