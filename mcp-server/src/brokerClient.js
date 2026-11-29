// Thin client to the BrowserCTRL broker.
//
// - Auto-spawns the broker if no handshake file exists or the handshake
//   names a dead process.
// - Establishes a WS session and HELLO-authenticates with the shared token.
// - Provides a request/response API for sending COMMAND / LEASE_TAB /
//   RELEASE_TAB / STATUS_REQUEST / LIST_SESSIONS / UPDATE_SESSION through the broker.
// - Resumes detached sessions and keeps original request deadlines alive.

import { WebSocket } from 'ws';
import { spawn } from 'child_process';
import net from 'net';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

import {
  readHandshake,
  handshakePath,
  processAlive,
  browserctrlHome
} from '../../broker/src/handshake.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BROKER_ENTRY = path.resolve(__dirname, '../../broker/index.js');
const SPAWN_WAIT_MS = 10_000;
const SPAWN_POLL_INTERVAL_MS = 100;
const CLIENT_VERSION = 1;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const RECONNECT_BASE_MS = 250;
const RECONNECT_MAX_MS = 10_000;
const USER_ENDED_NOTE = 'The user ended this browser session. Its tab leases are gone. Later actions use a new session; select or create tabs again.';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A confined client (Lyca runs this server under bubblewrap with its own PID
// namespace) cannot see the broker's pid, so `processAlive` says "dead" for a
// broker that is serving fine. Liveness is therefore also proven by the client
// endpoint accepting a TCP connection; that check is what the handshake is for.
const ENDPOINT_PROBE_MS = 500;

export function endpointReachable(endpoint) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL(endpoint); } catch { resolve(false); return; }
    const port = Number.parseInt(url.port, 10);
    if (!Number.isInteger(port) || port <= 0) { resolve(false); return; }
    const socket = net.connect({ host: url.hostname, port });
    const done = (ok) => { socket.removeAllListeners(); socket.destroy(); resolve(ok); };
    socket.setTimeout(ENDPOINT_PROBE_MS, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

export async function handshakeUsable(hs) {
  if (!hs || !hs.token || !hs.clientEndpoint) return false;
  if (processAlive(hs.pid)) return true;
  return endpointReachable(hs.clientEndpoint);
}

async function waitForBrokerHandshake() {
  const deadline = Date.now() + SPAWN_WAIT_MS;
  while (Date.now() < deadline) {
    const hs = readHandshake();
    if (await handshakeUsable(hs)) {
      return hs;
    }
    await delay(SPAWN_POLL_INTERVAL_MS);
  }
  throw new Error(`Broker did not write a usable handshake at ${handshakePath()} within ${SPAWN_WAIT_MS}ms.`);
}

const BROKER_LOG_MAX_BYTES = 5 * 1024 * 1024;

function rotateBrokerLog(logPath, logger) {
  try {
    const stat = fs.statSync(logPath);
    if (stat.size > BROKER_LOG_MAX_BYTES) {
      fs.renameSync(logPath, `${logPath}.1`); // single-generation rotation
      logger?.(`rotated ${logPath} (${Math.round(stat.size / 1024)}KB) -> broker.log.1`);
    }
  } catch {}
}

function spawnBroker(logger) {
  if (!fs.existsSync(BROKER_ENTRY)) {
    throw new Error(`Broker entry not found at ${BROKER_ENTRY}. Reinstall BrowserCTRL.`);
  }
  const home = browserctrlHome();
  try { fs.mkdirSync(home, { recursive: true, mode: 0o700 }); } catch {}
  const logPath = path.join(home, 'broker.log');
  rotateBrokerLog(logPath, logger);
  let out;
  try {
    out = fs.openSync(logPath, 'a');
  } catch (err) {
    logger?.(`could not open ${logPath}: ${err.message}; using ignore`);
    out = 'ignore';
  }

  const child = spawn(process.execPath, [BROKER_ENTRY], {
    detached: true,
    stdio: ['ignore', out === 'ignore' ? 'ignore' : out, out === 'ignore' ? 'ignore' : out],
    env: { ...process.env }
  });
  child.unref();
  logger?.(`spawned broker pid=${child.pid} log=${logPath}`);
  return child;
}

async function ensureBrokerRunning(logger) {
  const hs = readHandshake();
  if (await handshakeUsable(hs)) {
    return hs;
  }
  spawnBroker(logger);
  return waitForBrokerHandshake();
}

export class BrokerClient {
  constructor({ logger, clientInfo, transport = WebSocket, ensureBroker = ensureBrokerRunning, random = Math.random } = {}) {
    this.random = random;
    this.transport = transport;
    this.ensureBroker = ensureBroker;
    this.logger = logger || (() => {});
    this.clientInfo = clientInfo || {};
    this.sessionConfig = {};
    this.handshake = null;
    this.socket = null;
    this.sessionId = null;
    this.resumeToken = null;
    this.reconnects = 0;
    this.lastResumeAt = null;
    this.lastResumeResult = null;
    this.sessionReset = null;
    this._welcomedSocket = null;
    this.welcomePayload = null;
    this.pending = new Map(); // requestId -> { resolve, reject, timeout, method }
    this.statusListeners = new Set();
    this.closed = false;
    this.idleExpired = false;
    this.connecting = null;
  }

  onStatus(listener) {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  async connect() {
    if (this.closed) throw new Error('Client closed');
    if (this.isConnected()) return;
    if (this.connecting) return this.connecting;
    this.connecting = this._reconnectLoop().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async _reconnectLoop() {
    let failures = 0;
    while (!this.closed) {
      try { return await this._connect(); }
      catch (error) {
        if (this.closed) throw error;
        this.logger(`[broker-client] reconnect failed: ${error?.message || error}`);
        const ceiling = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(failures++, 6));
        // 50–100% jitter caps waits at 10s while avoiding synchronized retries.
        this.lastReconnectDelayMs = Math.round(ceiling * (0.5 + this.random() * 0.5));
        await new Promise(resolve => {
          this._retryResolve = resolve;
          this._retryTimer = setTimeout(resolve, this.lastReconnectDelayMs);
        });
        this._retryResolve = null;
        this._retryTimer = null;
      }
    }
    throw new Error('Client closed');
  }

  async waitUntilConnected(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    let timer;
    try {
      return await Promise.race([this.connect(), new Promise((_, reject) => {
        timer = setTimeout(() => reject({ code: 'BROKER_DISCONNECTED', message: 'Broker did not reconnect before the request deadline.' }), timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }

  async _connect() {
    const attempt = this._connectionAttempt = Symbol('connection');
    const handshake = await this.ensureBroker((m) => this.logger(`[broker-spawn] ${m}`));
    if (this.closed || this._connectionAttempt !== attempt) throw new Error('Connection superseded');
    this.handshake = handshake;
    const ws = new this.transport(handshake.clientEndpoint);
    this.socket = ws;
    let welcome;
    try {
      welcome = await new Promise((resolve, reject) => {
        // Headless startup (15s), SESSION_OPEN (15s), plus transport margin.
        const timer = setTimeout(() => finish(new Error('Broker did not WELCOME within 35s')), 35_000);
        const current = () => this.socket === ws && this._connectionAttempt === attempt && !this.closed;
        const cleanup = () => {
          clearTimeout(timer);
          ws.off('open', onOpen);
          ws.off('error', onError);
          ws.off('close', onClose);
          if (this._helloResolve === onWelcome) {
            this._helloResolve = null;
            this._helloReject = null;
          }
        };
        const finish = (error, msg) => { cleanup(); error ? reject(error) : resolve(msg); };
        const onWelcome = msg => finish(null, msg);
        const onError = error => finish(error);
        const onClose = () => finish(new Error('Broker closed before WELCOME'));
        const onOpen = () => {
          if (!current()) return finish(new Error('Connection superseded'));
          try { ws.send(JSON.stringify({ type: 'HELLO', version: CLIENT_VERSION,
            token: handshake.token,
            ...(this.sessionId && this.resumeToken ? { resumeSessionId: this.sessionId, resumeToken: this.resumeToken } : {}),
            clientInfo: this.clientInfo, sessionConfig: this.sessionConfig })); }
          catch (error) { finish(error); }
        };
        this._helloResolve = onWelcome;
        this._helloReject = onError;
        ws.on('message', raw => { if (current()) this._handleMessage(raw); });
        ws.on('error', error => { if (current()) this.logger(`[broker-ws] error ${error?.message || error}`); });
        ws.once('open', onOpen);
        ws.once('error', onError);
        ws.once('close', onClose);
      });
      if (this.socket !== ws || this._connectionAttempt !== attempt || this.closed || ws.readyState !== WebSocket.OPEN) throw new Error('Connection superseded');
    } catch (error) {
      if (this.socket === ws) { this.socket = null; this._welcomedSocket = null; }
      try { ws.close(); } catch {}
      throw error;
    }
    ws.on('close', (code, reason) => {
      if (this.socket === ws && this._connectionAttempt === attempt) this._handleClose(code, reason?.toString?.());
    });

    const previousSessionId = this.sessionId;
    this.sessionId = welcome.sessionId;
    this.resumeToken = welcome.resumeToken || null;
    this._welcomedSocket = ws;
    this.idleExpired = false;
    if (previousSessionId) {
      this.reconnects += 1;
      this.lastResumeAt = Date.now();
      this.lastResumeResult = { resumed: welcome.resumed === true, ...(welcome.resumeFailure || {}) };
      if (!welcome.resumed) {
        const reason = welcome.resumeFailure?.reason || 'SESSION_NOT_FOUND';
        const note = reason === 'SESSION_ENDED_BY_USER'
          ? USER_ENDED_NOTE
          : 'The previous session could not be resumed. Its tab bindings, leases, headless context and handles are gone; select or create tabs again.';
        this.sessionReset = { reason, note };
        for (const [id, pending] of this.pending) {
          if (!pending.sent) continue;
          clearTimeout(pending.timeout);
          this.pending.delete(id);
          pending.reject({ code: 'BROKER_SESSION_RESET', message: this.sessionReset.note });
        }
      } else {
        for (const pending of this.pending.values()) pending.disconnected = false;
      }
    }
    // Keep only the public projection; the secret stays in resumeToken.
    const { resumeToken: _secret, ...publicWelcome } = welcome;
    this._acceptStatus(publicWelcome);
    const brokerVersion = welcome.broker?.version || 'unknown';
    if (typeof brokerVersion === 'string' && !brokerVersion.startsWith('2.')) {
      this.logger(`[broker-client] WARNING: broker version ${brokerVersion} != client major 2.x — restart the broker to pick up the new build (kill pid from ~/.browserctrl/broker.json).`);
    }
    this.logger(`[broker-client] session ${this.sessionId} attached to ${this.handshake.clientEndpoint} (broker v${brokerVersion})`);

    // Keepalive ping so the broker doesn't sweep us as stale.
    clearInterval(this._keepalive);
    this._keepalive = setInterval(() => {
      if (this.socket?.readyState === WebSocket.OPEN) {
        try { this.socket.send(JSON.stringify({ type: 'PING', ts: Date.now() })); } catch {}
      }
    }, 15_000);

    return publicWelcome;
  }

  _handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (err) {
      this.logger(`[broker-client] bad json from broker: ${err.message}`);
      return;
    }
    if (!msg || !msg.type) return;

    switch (msg.type) {
      case 'WELCOME':
        if (this._helloResolve) {
          const r = this._helloResolve;
          this._helloResolve = null;
          this._helloReject = null;
          r(msg);
        }
        return;
      case 'AUTH_ERROR':
        if (this._helloReject) {
          const r = this._helloReject;
          this._helloResolve = null;
          this._helloReject = null;
          r(new Error(`${msg.code}: ${msg.message}`));
        }
        return;
      case 'PONG':
        return;
      case 'STATUS':
        this._acceptStatus(msg.payload);
        return;
      case 'RESULT':
      case 'ERROR': {
        const pending = this.pending.get(msg.requestId);
        if (!pending) return;
        clearTimeout(pending.timeout);
        this.pending.delete(msg.requestId);
        if (msg.type === 'RESULT') pending.resolve(msg.payload);
        else pending.reject({ code: msg.code, message: msg.message, payload: msg.payload });
        return;
      }
      case 'SESSION_ENDED': {
        // Drop the resume secret before close. The close handler reconnects,
        // and a late copy of this frame on an old socket must not see it.
        this.logger('[broker-client] session ended by user');
        this.sessionReset = { reason: 'SESSION_ENDED_BY_USER', note: USER_ENDED_NOTE };
        this.resumeToken = null;
        this.sessionId = null;
        for (const [id, pending] of this.pending) {
          clearTimeout(pending.timeout);
          this.pending.delete(id);
          pending.reject({ code: 'BROKER_SESSION_RESET', message: USER_ENDED_NOTE });
        }
        try { this.socket?.close(1000, 'session ended by user'); } catch {}
        return;
      }
      case 'SESSION_TERMINATED':
        this.logger(`[broker-client] session terminated: ${msg.reason || 'unknown'}`);
        try { this.socket?.close(1000, 'session terminated'); } catch {}
        return;
      default:
        this.logger(`[broker-client] unhandled ${msg.type}`);
    }
  }

  _handleClose(code, reason) {
    this.logger(`[broker-client] socket closed code=${code} reason=${reason || ''}`);
    clearInterval(this._keepalive);
    this._keepalive = null;
    this.socket = null;
    this._welcomedSocket = null;
    for (const pending of this.pending.values()) if (pending.sent) pending.disconnected = true;
    this.idleExpired = code === 4008;
    if (!this.closed) {
      // Wait past a just-completing connect() before starting its successor.
      queueMicrotask(() => {
        const previous = this.connecting;
        Promise.resolve(previous).catch(() => {}).then(() => {
          if (!this.closed) this.connect().catch(() => {});
        });
      });
    }
  }

  async close() {
    this.closed = true;
    this._connectionAttempt = null;
    clearTimeout(this._retryTimer);
    this._retryResolve?.();
    this._helloReject?.(new Error('Client closed'));
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timeout);
      this.pending.delete(id);
      pending.reject({ code: 'BROKER_DISCONNECTED', message: 'Client closed.' });
    }
    this.sessionId = null;
    this.resumeToken = null;
    this._welcomedSocket = null;
    clearInterval(this._keepalive);
    this._keepalive = null;
    if (this.socket) {
      try { this.socket.send(JSON.stringify({ type: 'BYE' })); } catch {}
      try { this.socket.close(1000, 'bye'); } catch {}
      this.socket = null;
    }
  }

  isConnected() {
    return !!(this.socket && this.socket.readyState === WebSocket.OPEN && this.sessionId && this._welcomedSocket === this.socket);
  }

  async _send(message, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    if (this.closed) throw { code: 'BROKER_DISCONNECTED', message: 'Client closed.' };
    return new Promise((resolve, reject) => {
      const requestId = `c-${crypto.randomBytes(6).toString('hex')}`;
      const pending = { resolve, reject, method: message.type, sent: false, disconnected: false };
      pending.timeout = setTimeout(() => {
        this.pending.delete(requestId);
        const disconnected = !pending.sent || pending.disconnected || !this.isConnected();
        reject({ code: disconnected ? 'BROKER_DISCONNECTED' : 'BROKER_TIMEOUT', message: `Broker did not respond within ${Math.round(timeoutMs / 1000)}s.` });
      }, timeoutMs);
      this.pending.set(requestId, pending);
      const send = () => {
        if (!this.pending.has(requestId)) return;
        if (!this.isConnected()) {
          this.connect().then(send).catch(() => {});
          return;
        }
        // Fake transports may respond synchronously.
        pending.sent = true;
        try { this.socket.send(JSON.stringify({ ...message, requestId })); }
        catch {
          // Delivery is ambiguous. Never replay a mutation; resume/outbox or
          // the original deadline settles it.
          pending.disconnected = true;
          const socket = this.socket;
          this._handleClose(1006, 'send failed');
          try { socket?.close(); } catch {}
        }
      };
      send();
    });
  }

  reconnectStatus() {
    return { reconnects: this.reconnects, lastResumeAt: this.lastResumeAt, lastResumeResult: this.lastResumeResult };
  }

  // Run at the MCP tool-result boundary so tools/list cannot consume notices.
  decorateToolResult(result) {
    if (!this.sessionReset) return result;
    const sessionReset = this.sessionReset;
    this.sessionReset = null;
    return { ...result, sessionReset, content: [
      { type: 'text', text: JSON.stringify({ sessionReset }) }, ...(result.content || [])
    ] };
  }

  // commandTimeoutMs is forwarded to the broker (which clamps it) so slow
  // commands like container scans get an honest deadline; the local wait is
  // that plus a small buffer so the broker's timeout always fires first and
  // produces the more descriptive error.
  sendCommand(action, args = {}, { commandTimeoutMs } = {}) {
    const msg = { type: 'COMMAND', action, args };
    let localTimeout;
    if (Number.isInteger(commandTimeoutMs) && commandTimeoutMs > 0) {
      msg.timeoutMs = commandTimeoutMs;
      localTimeout = commandTimeoutMs + 5_000;
    }
    return this._send(msg, { timeoutMs: localTimeout });
  }

  leaseTab(tabId, ttlMs, lane) {
    const msg = { type: 'LEASE_TAB', tabId };
    if (Number.isInteger(ttlMs) && ttlMs > 0) msg.ttlMs = ttlMs;
    if (typeof lane === 'string' && lane) msg.lane = lane;
    return this._send(msg);
  }

  useTab(tabId, lane) {
    const msg = { type: 'USE_TAB', tabId };
    if (typeof lane === 'string' && lane) msg.lane = lane;
    return this._send(msg);
  }

  releaseTab(tabId, lane) {
    const msg = { type: 'RELEASE_TAB' };
    if (tabId !== undefined) msg.tabId = tabId;
    if (typeof lane === 'string' && lane) msg.lane = lane;
    return this._send(msg);
  }

  listLanes() {
    return this._send({ type: 'LIST_LANES' });
  }

  async fetchStatus() {
    return { ...(await this._send({ type: 'STATUS_REQUEST' })), ...this.reconnectStatus() };
  }

  listSessions() {
    return this._send({ type: 'LIST_SESSIONS' });
  }

  async updateSession(config = {}, clientInfo) {
    const result = await this._send({ type: 'UPDATE_SESSION', config, clientInfo });
    if (result?.success === true) {
      // Cache the sanitized, accepted configuration; resetContext is a command,
      // never a reconnect policy. Null values are explicit clears.
      const accepted = result.session?.config || { ...this.sessionConfig, ...config };
      this.sessionConfig = { ...accepted };
      delete this.sessionConfig.resetContext;
      if (clientInfo) this.clientInfo = { ...this.clientInfo, ...clientInfo };
      this._acceptStatus(result);
    }
    return result;
  }

  _acceptStatus(payload) {
    this.welcomePayload = { ...this.welcomePayload, ...payload };
    for (const listener of this.statusListeners) {
      try { listener(this.welcomePayload); } catch {}
    }
  }

  // Flow memory (v2.13.0): storage lives broker-side (edition-dependent
  // backend — local disk in standalone, CentralCtrl in the connected edition).
  sitePluginOp(op, payload = {}) {
    const timeoutMs = op === 'run_site_verb' ? 15 * 60 * 1000 : op === 'run_native_tool' ? 60 * 1000 : 0;
    return this._send({ ...payload, type: 'SITE_PLUGIN_OP', op }, timeoutMs ? { timeoutMs } : {});
  }

  flowOp(op, payload = {}) {
    return this._send({ type: 'FLOW_OP', op, ...payload });
  }
}
