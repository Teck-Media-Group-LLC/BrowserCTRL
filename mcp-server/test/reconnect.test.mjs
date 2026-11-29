// Exercise real _connect/_handleClose with an in-memory WebSocket server.
// No handshake files, network endpoints, brokers or browsers are launched.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { BrokerClient } from '../src/brokerClient.js';
import { BrokerState } from '../../broker/src/state.js';
import { attachClientServer } from '../../broker/src/clientLink.js';
import { attachExtensionServer } from '../../broker/src/extensionLink.js';

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
class ServerSocket extends EventEmitter {
  readyState = 1;
  sent = [];
  send(raw) {
    this.sent.push(JSON.parse(raw));
    if (this.peer) queueMicrotask(() => this.peer.emit('message', Buffer.from(raw)));
  }
  receive(msg) { this.emit('message', Buffer.from(JSON.stringify(msg))); }
  close(code = 1006, reason = '') {
    this.readyState = 3; this.emit('close', code, reason);
    if (this.peer) { this.peer.readyState = 3; this.peer.emit('close', code, reason); }
  }
}
function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  const state = new BrokerState({ version: '2.test' }), wss = new EventEmitter(), providers = new EventEmitter();
  attachClientServer(wss, state, { token: 'fixture' });
  attachExtensionServer(providers, state, { extensionToken: 'fixture' });
  const sockets = [], handshakes = [], logs = [];
  let failures = 0, brokerFailures = 0, stall = false;
  class FakeWebSocket extends EventEmitter {
    readyState = 0;
    constructor() {
      super(); sockets.push(this);
      queueMicrotask(() => {
        if (this.readyState === 3) return;
        if (failures > 0) { failures--; this.emit('error', new Error('offline')); return; }
        if (stall) return;
        this.server = new ServerSocket(); this.server.peer = this;
        wss.emit('connection', this.server, {});
        this.readyState = 1; this.emit('open');
      });
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === 'HELLO') handshakes.push(msg);
      this.server.receive(msg);
    }
    close(code = 1006, reason = '') {
      if (this.server) this.server.close(code, reason);
      else { this.readyState = 3; this.emit('close', code, reason); }
    }
  }
  const client = new BrokerClient({ transport: FakeWebSocket, random: () => 0,
    logger: msg => logs.push(msg), ensureBroker: async () => {
      if (brokerFailures > 0) { brokerFailures--; throw new Error('no broker'); }
      return { token: 'fixture', clientEndpoint: 'ws://fixture.invalid' };
    } });
  const extension = new ServerSocket();
  providers.emit('connection', extension, { headers: {}, socket: {} });
  extension.receive({ type: 'CLIENT_HELLO', pairingToken: 'fixture', clientId: 'test' });
  t.after(async () => { await client.close(); state.failAllPending('test done'); });
  return { client, state, sockets, handshakes, logs, extension,
    fail: n => { failures = n; }, failBroker: n => { brokerFailures = n; }, stall: value => { stall = value; } };
}

test('pending mutation survives reconnect, gets replayed once, restarts keepalive and exposes status', async t => {
  const { client, state, sockets, handshakes, logs, extension } = fixture(t);
  const publicWelcome = await client.connect(); const id = client.sessionId, token = client.resumeToken;
  assert.equal(publicWelcome.resumeToken, undefined);
  const pending = client.sendCommand('get_page_text', { tabId: 5 });
  const command = extension.sent.find(m => m.type === 'COMMAND'); assert.ok(command);
  sockets[0].close();
  assert.equal(client.pending.size, 1); assert.equal(client.sessionId, id);
  extension.receive({ type: 'RESULT', requestId: command.requestId, payload: { success: true, text: 'replayed', _pageContext: { tabId: 5 } } });
  await flush();
  assert.equal((await pending).text, 'replayed'); assert.equal(client.sessionId, id);
  assert.equal(handshakes[1].resumeSessionId, id); assert.equal(handshakes[1].resumeToken, token);
  assert.equal(client.reconnects, 1); assert.equal(client.lastResumeAt, Date.now());
  assert.deepEqual(client.lastResumeResult, { resumed: true });
  assert.equal(extension.sent.filter(m => m.type === 'COMMAND').length, 1);
  t.mock.timers.tick(15_000); await flush();
  assert.equal(state.getSession(id).lastHeartbeatAt, Date.now());
  const status = await client.fetchStatus(); assert.equal(status.reconnects, 1);
  assert.equal(JSON.stringify(status).includes(token), false);
  assert.equal(JSON.stringify(client.welcomePayload).includes(token), false);
  assert.equal(logs.join('').includes(token), false);
});

test('failed attempts use exponential jittered backoff, capped at 10s, then resume', async t => {
  const { client, sockets, fail } = fixture(t);
  await client.connect(); fail(8); sockets[0].close(); await flush();
  const expected = [125, 250, 500, 1_000, 2_000, 4_000, 5_000, 5_000];
  for (const delay of expected) {
    assert.equal(client.lastReconnectDelayMs, delay);
    const count = sockets.length; t.mock.timers.tick(delay - 1); await flush(); assert.equal(sockets.length, count);
    t.mock.timers.tick(1); await flush();
  }
  assert.equal(client.isConnected(), true); assert.equal(client.reconnects, 1);
});

test('resume failure rejects old requests without replay and attaches one-time sessionReset to the next tool result', async t => {
  const { client, state, sockets, extension } = fixture(t);
  await client.connect(); const old = client.sessionId;
  const pending = client.sendCommand('get_page_text', { tabId: 5 });
  const rejected = assert.rejects(pending, e => e.code === 'BROKER_SESSION_RESET');
  state.removeSession(old, 'simulated broker restart'); sockets[0].close(); await flush(); await rejected;
  assert.notEqual(client.sessionId, old); assert.equal(client.lastResumeResult.resumed, false);
  assert.equal(client.lastResumeResult.reason, 'SESSION_NOT_FOUND');
  // tools/list's internal status refresh does not consume the notice.
  await client.fetchStatus(); assert.ok(client.sessionReset);
  const result = client.decorateToolResult({ content: [{ type: 'text', text: 'result' }] });
  assert.equal(result.sessionReset.reason, 'SESSION_NOT_FOUND'); assert.match(result.sessionReset.note, /bindings/);
  assert.deepEqual(JSON.parse(result.content[0].text), { sessionReset: result.sessionReset });
  assert.equal(client.decorateToolResult({ content: [] }).sessionReset, undefined);
  assert.equal(extension.sent.filter(m => m.action === 'GET_TEXT').length, 1);
});

test('obsolete socket messages, errors and closes cannot mutate the resumed client', async t => {
  const { client, sockets } = fixture(t);
  await client.connect(); const old = sockets[0]; old.close(); await flush();
  const current = client.socket, id = client.sessionId, payload = client.welcomePayload;
  old.emit('message', Buffer.from(JSON.stringify({ type: 'WELCOME', sessionId: 'evil', resumeToken: 'evil' })));
  old.emit('message', Buffer.from(JSON.stringify({ type: 'STATUS', payload: { state: 'evil' } })));
  old.emit('error', new Error('obsolete')); old.emit('close', 4008, 'obsolete'); await flush();
  assert.equal(client.socket, current); assert.equal(client.sessionId, id); assert.equal(client.welcomePayload, payload);
  assert.equal(client.isConnected(), true); assert.equal(client.reconnects, 1);
});

test('requests queued during reconnect share the connection and respect their original deadlines', async t => {
  const { client, sockets, fail } = fixture(t);
  await client.connect(); fail(1); sockets[0].close(); await flush();
  const one = client._send({ type: 'LIST_SESSIONS' }, { timeoutMs: 500 });
  const two = client._send({ type: 'STATUS_REQUEST' }, { timeoutMs: 500 });
  const expired = client._send({ type: 'LIST_SESSIONS' }, { timeoutMs: 50 });
  const rejected = assert.rejects(expired, e => e.code === 'BROKER_DISCONNECTED');
  t.mock.timers.tick(50); await flush(); await rejected;
  assert.equal(sockets.length, 2); t.mock.timers.tick(75); await flush();
  assert.equal((await one).success, true); assert.equal((await two).success, true);
  assert.equal(sockets.length, 3); assert.equal(client.pending.size, 0);
});

test('sent requests expire as disconnected if resume does not arrive; closing stops retries', async t => {
  const { client, sockets, stall } = fixture(t);
  await client.connect();
  const pending = client._send({ type: 'COMMAND', action: 'list_tabs' }, { timeoutMs: 500 });
  const rejected = assert.rejects(pending, e => e.code === 'BROKER_DISCONNECTED');
  stall(true); sockets[0].close(); await flush(); t.mock.timers.tick(500); await flush(); await rejected;
  assert.equal(client.pending.size, 0); await client.close(); await flush();
  const count = sockets.length; t.mock.timers.tick(60_000); await flush(); assert.equal(sockets.length, count);
  assert.equal(client._keepalive, null);
});

test('broker discovery failures retry, while callers can bound the wait', async t => {
  const { client, failBroker } = fixture(t); failBroker(2);
  const timed = client.waitUntilConnected(100), rejected = assert.rejects(timed, e => e.code === 'BROKER_DISCONNECTED');
  await flush(); t.mock.timers.tick(100); await flush(); await rejected;
  t.mock.timers.tick(25); await flush(); assert.equal(client.lastReconnectDelayMs, 250);
  t.mock.timers.tick(250); await flush(); assert.equal(client.isConnected(), true);
});

const USER_ENDED_NOTE = 'The user ended this browser session. Its tab leases are gone. Later actions use a new session; select or create tabs again.';

test('an in-band SESSION_ENDED drops the resume token before the next handshake', async t => {
  const { client, sockets, handshakes } = fixture(t);
  await client.connect();
  const old = client.sessionId;
  const pending = client.sendCommand('get_page_text', { tabId: 5 });
  const rejected = assert.rejects(pending, error => error.code === 'BROKER_SESSION_RESET' && error.message === USER_ENDED_NOTE);
  sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'SESSION_ENDED', sessionId: old, reason: 'ended_by_user' })));
  await flush(); await rejected;
  assert.notEqual(client.sessionId, old);
  assert.equal(handshakes.at(-1).resumeSessionId, undefined);
  assert.equal(handshakes.at(-1).resumeToken, undefined);
  assert.equal(client.sessionReset.note, USER_ENDED_NOTE);
  await client.fetchStatus();
  const result = client.decorateToolResult({ content: [{ type: 'text', text: 'next' }] });
  assert.equal(result.sessionReset.note, USER_ENDED_NOTE);
  assert.equal(client.decorateToolResult({ content: [] }).sessionReset, undefined);
});

test('a user-ended resume failure starts a fresh session and does not reuse the dead token', async t => {
  const { client, state, sockets, handshakes } = fixture(t);
  await client.connect();
  const old = client.sessionId, token = client.resumeToken;
  const pending = client.sendCommand('get_page_text', { tabId: 5 });
  const rejected = assert.rejects(pending, error => error.code === 'BROKER_SESSION_RESET');
  state.endSessionByUser(old);
  await flush(); await rejected;
  assert.notEqual(client.sessionId, old);
  assert.equal(client.sessionReset.reason, 'SESSION_ENDED_BY_USER');
  assert.equal(client.sessionReset.note, USER_ENDED_NOTE);
  const reused = handshakes.filter(hello => hello.resumeSessionId === old);
  if (reused.length) assert.equal(client.lastResumeResult.reason, 'SESSION_ENDED_BY_USER');
  else assert.equal(handshakes.at(-1).resumeToken, undefined);
  const fresh = client.sessionId, freshToken = client.resumeToken;
  sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'SESSION_ENDED', sessionId: old, reason: 'ended_by_user' })));
  await flush();
  assert.equal(client.sessionId, fresh);
  assert.equal(client.resumeToken, freshToken);
  sockets.at(-1).close(); await flush();
  assert.equal(client.sessionId, fresh);
  assert.equal(handshakes.at(-1).resumeSessionId, fresh);
  assert.equal(handshakes.at(-1).resumeToken, freshToken);
  assert.equal(handshakes.filter(hello => hello.resumeToken === token && hello.resumeSessionId === old).length <= 1, true);
});
