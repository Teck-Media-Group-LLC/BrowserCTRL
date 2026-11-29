// Offline lifecycle/protocol tests. In-memory sockets and fake wall-clock/timers.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrokerState, CONSTANTS, clampResumeGrace } from '../src/state.js';
import { buildBrokerConfig } from '../src/config.js';
import { attachClientServer } from '../src/clientLink.js';
import { attachExtensionServer, handleSessionAdmin } from '../src/extensionLink.js';

class Socket extends EventEmitter {
  readyState = 1;
  sent = [];
  send(raw) { this.sent.push(JSON.parse(raw)); }
  receive(msg) { this.emit('message', Buffer.from(JSON.stringify(msg))); }
  close(code = 1006) { this.code = code; this.readyState = 3; this.emit('close', code); }
}
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  const state = new BrokerState({ version: 'test', sessionResumeGraceMs: 30_000 });
  const clients = new EventEmitter(), providers = new EventEmitter();
  attachClientServer(clients, state, { token: 'fixture' });
  attachExtensionServer(providers, state, { extensionToken: 'fixture' });
  const connect = (extra = {}) => {
    const socket = new Socket();
    clients.emit('connection', socket, {});
    socket.receive({ type: 'HELLO', token: 'fixture', ...extra });
    return socket;
  };
  const provider = (id = 'real') => {
    const socket = new Socket();
    providers.emit('connection', socket, { headers: {}, socket: {} });
    socket.receive({ type: 'CLIENT_HELLO', pairingToken: 'fixture', clientId: id,
      ...(id !== 'real' ? { provider: { providerType: 'playwright', executionMode: 'headless', providerId: id } } : {}) });
    return socket;
  };
  t.after(() => state.failAllPending('test done'));
  return { state, clients, connect, provider };
}
const welcome = socket => socket.sent.find(m => m.type === 'WELCOME');
const resume = (connect, w) => connect({ resumeSessionId: w.sessionId, resumeToken: w.resumeToken });

test('unexpected close and heartbeat detach retain ownership, binding, context and handles', t => {
  const { state, connect, provider } = fixture(t);
  provider('headless-test');
  const ws = connect({ sessionConfig: { browser: 'headless-test', label: 'retained' } }), w = welcome(ws);
  const s = state.getSession(w.sessionId);
  s.executionContextId = 'context'; s.knownTabIds.add(7); s.boundTabId = 7;
  state.leaseTab({ tabId: 7, sessionId: s.sessionId, ttlMs: 1_000 });
  const handle = state.tabHandle(s, 7), revision = s.bindingRevision;
  s.lastHeartbeatAt = Date.now() - 45_001;
  state.sweepStaleSessions(false);
  assert.equal(ws.code, 4001); assert.equal(s.state, 'detached');
  t.mock.timers.tick(2_000); state.sweepExpiredLeases();
  assert.equal(state.leasesFor(s.providerId).get(7).sessionId, s.sessionId);
  const next = resume(connect, w);
  assert.equal(welcome(next).resumed, true); assert.equal(state.getSession(w.sessionId), s);
  assert.equal(s.boundTabId, 7); assert.equal(s.executionContextId, 'context');
  assert.equal(s.bindingRevision, revision); assert.equal(s.config.label, 'retained');
  assert.equal(state.resolveTabHandle(s, handle), 7);
  next.close(); assert.equal(s.state, 'detached');
});

test('bad, malformed, unknown and expired tokens get fresh sessions and explicit failures', t => {
  const { state, connect } = fixture(t);
  const ws = connect(), w = welcome(ws); ws.close();
  for (const token of ['f'.repeat(64), 'bad', 7]) {
    const bad = connect({ resumeSessionId: w.sessionId, resumeToken: token });
    assert.notEqual(welcome(bad).sessionId, w.sessionId);
    assert.equal(welcome(bad).resumed, false);
    assert.equal(welcome(bad).resumeFailure.reason, 'INVALID_RESUME_TOKEN');
  }
  t.mock.timers.tick(30_000);
  const expired = resume(connect, w);
  assert.equal(welcome(expired).resumeFailure.reason, 'SESSION_EXPIRED');
  assert.equal(state.getSession(w.sessionId), null);
  assert.equal(welcome(resume(connect, w)).resumeFailure.reason, 'SESSION_NOT_FOUND');
});

test('provider RESULT while detached is replayed after WELCOME with the client requestId', async t => {
  const { state, connect, provider } = fixture(t);
  const ext = provider(), ws = connect(), w = welcome(ws), s = state.getSession(w.sessionId);
  ws.receive({ type: 'COMMAND', requestId: 'client-original', action: 'get_page_text', args: { tabId: 2 } });
  const command = ext.sent.find(m => m.type === 'COMMAND');
  assert.ok(command); ws.close();
  ext.receive({ type: 'RESULT', requestId: command.requestId, payload: { success: true, text: 'finished', _pageContext: { tabId: 2 } } });
  await flush();
  assert.equal(s.outbox.size, 1);
  const next = resume(connect, w);
  assert.equal(next.sent[0].type, 'WELCOME');
  assert.equal(next.sent[1].requestId, 'client-original');
  assert.equal(next.sent[1].payload.text, 'finished'); assert.equal(s.outbox.size, 0);
});

test('failed delivery retains replay order; obsolete broker sockets cannot detach a resumed session', t => {
  const { state, connect } = fixture(t);
  const ws = connect(), w = welcome(ws), s = state.getSession(w.sessionId);
  ws.send = () => { throw new Error('transport failure'); };
  state.sendSessionMessage(s, { type: 'RESULT', requestId: 'first', payload: { success: true } });
  assert.equal(s.state, 'detached'); assert.equal(ws.code, 4000);
  state.sendSessionMessage(s, { type: 'ERROR', requestId: 'second', code: 'fixture' });
  const next = resume(connect, w);
  assert.deepEqual(next.sent.filter(m => m.requestId).map(m => m.requestId), ['first', 'second']);
  ws.receive({ type: 'BYE' }); ws.emit('close', 1000);
  assert.equal(state.getSession(s.sessionId), s); assert.equal(s.state, 'attached'); assert.equal(s.socket, next);
  // Valid proof may take over an attached socket; its close callback is stale.
  const takeover = resume(connect, w);
  assert.equal(next.code, 4000); assert.equal(s.socket, takeover); assert.equal(s.state, 'attached');
});

test('outbox caps entries and UTF-8 bytes, drops oldest, and never leaks tokens in status', t => {
  const { state, connect } = fixture(t);
  const ws = connect(), w = welcome(ws), s = state.getSession(w.sessionId); ws.close();
  for (let i = 0; i < CONSTANTS.SESSION_OUTBOX_MAX_ENTRIES + 5; i++) {
    state.sendSessionMessage(s, { type: 'RESULT', requestId: String(i), payload: { i } });
  }
  assert.equal(s.outbox.size, CONSTANTS.SESSION_OUTBOX_MAX_ENTRIES);
  assert.equal(s.outbox.keys().next().value, '5'); assert.equal(s.outboxDropped, 5);
  state.sendSessionMessage(s, { type: 'RESULT', requestId: 'oversize', payload: 'é'.repeat(CONSTANTS.SESSION_OUTBOX_MAX_BYTES) });
  assert.equal(s.outbox.size, 0); assert.equal(s.outboxBytes, 0);
  const status = state.getBridgeStatus(s);
  assert.equal(status.session.state, 'detached'); assert.equal(status.session.detachedAt, Date.now());
  assert.equal(status.session.resumeDeadline, Date.now() + 30_000);
  assert.equal(status.session.outbox.dropped, CONSTANTS.SESSION_OUTBOX_MAX_ENTRIES + 6);
  assert.equal(JSON.stringify(status).includes(w.resumeToken), false);
});

test('grace expiry preserves real execution drain then clears emulation at its deadline', t => {
  const { state, connect, provider } = fixture(t);
  const ext = provider(), ws = connect(), s = state.getSession(welcome(ws).sessionId);
  state.leaseTab({ tabId: 3, sessionId: s.sessionId }); s.boundTabId = 3;
  state.markProviderHeartbeat('real', { viewportEmulations: [{ tabId: 3 }] }, 'test');
  state.executionDeadlines.set('inflight', { sessionId: s.sessionId, providerId: 'real', intendedTabId: 3, deadline: Date.now() + 40_000 });
  ws.close(); t.mock.timers.tick(30_000); state.sweepStaleSessions(false);
  assert.equal(state.getSession(s.sessionId), null);
  assert.equal(state.leases.get(3).draining, true);
  assert.equal(ext.sent.some(m => m.action === 'CLEAR_EMULATION'), false);
  t.mock.timers.tick(10_000); state.markProviderHeartbeat('real', {}, 'test');
  // Re-establish the extension's held-emulation snapshot after its heartbeat.
  state.markProviderHeartbeat('real', { viewportEmulations: [{ tabId: 3 }] }, 'test');
  state.sweepExpiredLeases();
  assert.equal(state.leases.has(3), false);
  assert.equal(ext.sent.find(m => m.action === 'CLEAR_EMULATION').args.tabId, 3);
});

test('grace expiry sends headless SESSION_CLOSE; clean BYE removes immediately', async t => {
  const { state, connect, provider } = fixture(t);
  const ext = provider('headless-test'), ws = connect({ sessionConfig: { browser: 'headless-test' } });
  const s = state.getSession(welcome(ws).sessionId); s.executionContextId = 'held-context';
  ws.close(); assert.equal(ext.sent.some(m => m.action === 'SESSION_CLOSE'), false);
  t.mock.timers.tick(30_000); state.sweepStaleSessions(false);
  const close = ext.sent.find(m => m.action === 'SESSION_CLOSE');
  assert.equal(close.brokerSession.executionContextId, 'held-context');
  ext.receive({ type: 'RESULT', requestId: close.requestId, payload: { success: true } }); await flush();
  const clean = connect(), id = welcome(clean).sessionId;
  clean.receive({ type: 'BYE' }); assert.equal(state.getSession(id), null); assert.equal(clean.code, 1000);
});

test('sleep gap skips heartbeat eviction and refreshes extension health for a full grace', t => {
  const { state, connect, provider } = fixture(t);
  provider(); const ws = connect(), s = state.getSession(welcome(ws).sessionId);
  t.mock.timers.tick(120_000);
  // A request can be serviced before the first sweeper callback on wake.
  assert.equal(state.isExtensionHeartbeatFresh(), true);
  state.sweepStaleSessions();
  assert.equal(s.state, 'attached'); assert.equal(s.lastHeartbeatAt, Date.now());
  assert.equal(state.isExtensionHeartbeatFresh(), true);
  t.mock.timers.tick(2_000); state.sweepStaleSessions(); assert.equal(s.state, 'attached');
});

test('command admission waits for the same extension and succeeds within 10s', async t => {
  const { state, connect, provider } = fixture(t);
  const old = provider(), ws = connect(); old.close();
  ws.receive({ type: 'COMMAND', requestId: 'waiting', action: 'list_tabs' });
  assert.equal(state.providerWaiters.size, 1); t.mock.timers.tick(9_999);
  const other = provider('other'); await flush(); assert.equal(other.sent.some(m => m.type === 'COMMAND'), false);
  const next = provider(); await flush();
  const cmd = next.sent.find(m => m.type === 'COMMAND'); assert.ok(cmd);
  next.receive({ type: 'RESULT', requestId: cmd.requestId, payload: { success: true, tabs: [] } }); await flush();
  assert.equal(ws.sent.find(m => m.requestId === 'waiting').payload.success, true);
  assert.equal(state.providerWaiters.size, 0);
});

test('extension reconnect grace fails at 10s and cancels when the session is removed', async t => {
  const { state, connect, provider } = fixture(t);
  const ext = provider(), ws = connect(), s = state.getSession(welcome(ws).sessionId); ext.close();
  ws.receive({ type: 'COMMAND', requestId: 'deadline', action: 'list_tabs' });
  t.mock.timers.tick(9_999); await flush(); assert.equal(ws.sent.some(m => m.requestId === 'deadline'), false);
  t.mock.timers.tick(1); await flush(); assert.equal(ws.sent.find(m => m.requestId === 'deadline').payload.code, 'PROVIDER_UNAVAILABLE');
  const waiting = state.waitForProvider(s); state.removeSession(s.sessionId);
  assert.equal(await waiting, false); assert.equal(state.providerWaiters.size, 0);
});

test('stale extension admission waits for heartbeat, honors a shorter timeout, and does not wait for old health', async t => {
  const { state, connect, provider } = fixture(t);
  const ext = provider(), ws = connect();
  state.providers.get('real').lastHeartbeatAt = Date.now() - 36_000;
  ws.receive({ type: 'COMMAND', requestId: 'stale', action: 'list_tabs' });
  assert.equal(state.providerWaiters.size, 1);
  t.mock.timers.tick(1_000); ext.receive({ type: 'EXTENSION_STATUS', status: { state: 'ONLINE' } }); await flush();
  const command = ext.sent.find(m => m.type === 'COMMAND');
  ext.receive({ type: 'RESULT', requestId: command.requestId, payload: { success: true } }); await flush();
  assert.equal(ws.sent.find(m => m.requestId === 'stale').payload.success, true);
  ext.close(); ws.receive({ type: 'COMMAND', requestId: 'short', action: 'list_tabs', timeoutMs: 250 });
  t.mock.timers.tick(250); await flush();
  assert.equal(ws.sent.find(m => m.requestId === 'short').payload.code, 'PROVIDER_UNAVAILABLE');
  state.providers.get('real').lastHealthyAt = Date.now() - 60_001;
  ws.receive({ type: 'COMMAND', requestId: 'old', action: 'list_tabs' }); await flush();
  assert.equal(state.providerWaiters.size, 0);
  assert.equal(ws.sent.find(m => m.requestId === 'old').payload.code, 'PROVIDER_UNAVAILABLE');
});

test('bound tabs and contexts use 60m idle retirement; unbound uses 10m; all detach', t => {
  const { state, connect } = fixture(t);
  const freeWs = connect(), boundWs = connect(), contextWs = connect();
  const free = state.getSession(welcome(freeWs).sessionId), bound = state.getSession(welcome(boundWs).sessionId), ctx = state.getSession(welcome(contextWs).sessionId);
  bound.boundTabId = 44; ctx.executionContextId = 'context';
  t.mock.timers.tick(600_001); state.sweepIdleSessions();
  assert.equal(free.state, 'detached'); assert.equal(freeWs.code, 4008);
  assert.equal(bound.state, 'attached'); assert.equal(ctx.state, 'attached');
  t.mock.timers.tick(3_000_000); state.sweepIdleSessions();
  assert.equal(bound.state, 'detached'); assert.equal(ctx.state, 'detached');
});

test('detached leased tabs exclude another session even after the original short TTL', t => {
  const { state, connect } = fixture(t);
  const a = connect(), b = connect(), owner = state.getSession(welcome(a).sessionId), other = welcome(b).sessionId;
  state.leaseTab({ tabId: 4, sessionId: owner.sessionId, ttlMs: 1_000 }); owner.boundTabId = 4;
  a.close(); t.mock.timers.tick(2_000); state.sweepExpiredLeases();
  assert.equal(state.leaseTab({ tabId: 4, sessionId: other }).code, 'TAB_LEASED_TO_OTHER_SESSION');
  assert.equal(owner.boundTabId, 4);
});

test('resume grace config defaults, environment overrides and clamps', () => {
  assert.equal(clampResumeGrace(NaN), 300_000); assert.equal(clampResumeGrace(1), 30_000);
  assert.equal(clampResumeGrace(2_000_000), 1_800_000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-resume-config-'));
  const file = path.join(dir, 'config.json'); fs.writeFileSync(file, JSON.stringify({ sessionResumeGraceMs: 60_000 }));
  const old = process.env.BROWSERCTRL_SESSION_RESUME_GRACE_MS;
  try {
    delete process.env.BROWSERCTRL_SESSION_RESUME_GRACE_MS;
    assert.equal(buildBrokerConfig(['--config', file]).sessionResumeGraceMs, 60_000);
    process.env.BROWSERCTRL_SESSION_RESUME_GRACE_MS = '90000';
    assert.equal(buildBrokerConfig(['--config', file]).sessionResumeGraceMs, 90_000);
  } finally {
    if (old === undefined) delete process.env.BROWSERCTRL_SESSION_RESUME_GRACE_MS; else process.env.BROWSERCTRL_SESSION_RESUME_GRACE_MS = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const admin = async (state, socket, msg) => {
  await handleSessionAdmin(state, socket, { requestId: 'admin', ...msg });
  return socket.sent.at(-1).payload;
};

test('session admin is the real extension only and lists a detached session with its resume deadline', async t => {
  const { state, connect, provider } = fixture(t);
  const ext = provider(), head = provider('headless-a');
  const ws = connect({ clientInfo: { name: 'agent <b>' }, sessionConfig: { label: 'kept' } });
  const w = welcome(ws);
  state.leaseTab({ tabId: 9, sessionId: w.sessionId });
  state.noteLeasePage('real', 9, { title: 'Inbox <script>', url: 'https://example.com/path?token=secret' });
  const mcp = connect();
  mcp.receive({ type: 'SESSION_ADMIN', op: 'end', sessionId: w.sessionId, requestId: 'mcp' });
  assert.equal(mcp.sent.find(m => m.requestId === 'mcp').code, 'FORBIDDEN');
  ws.close();
  const lines = [];
  const orig = console.error;
  console.error = (...args) => lines.push(args.map(String).join(' '));
  try {
    const listed = await admin(state, ext, { op: 'list' });
    const row = listed.sessions.find(s => s.sessionId === w.sessionId);
    assert.equal(row.state, 'detached');
    assert.equal(row.resumeExpiresAt, Date.now() + 30_000);
    assert.equal(row.label, 'kept');
    assert.equal(row.clientInfo.name, 'agent <b>');
    assert.equal(row.lastActivityAt, state.getSession(w.sessionId).lastActivityAt);
    assert.equal(row.tabs[0].title, 'Inbox <script>');
    assert.equal(row.tabs[0].origin, 'https://example.com');
    assert.equal(row.inFlight, false);
    assert.equal(JSON.stringify(listed).includes(w.resumeToken), false);
    assert.equal(JSON.stringify(listed).includes('token=secret'), false);
    assert.equal((await admin(state, head, { op: 'list' })).code, 'FORBIDDEN');
    const forged = new Socket();
    forged._wcAuthed = true; forged._providerId = 'real'; forged._connectionGeneration = ext._connectionGeneration;
    assert.equal((await admin(state, forged, { op: 'end', sessionId: w.sessionId })).code, 'FORBIDDEN');
    assert.equal((await admin(state, ext, { op: 'approve' })).code, 'FORBIDDEN');
    assert(lines.some(line => line.includes('[browserctrl-broker:session-admin] op=list')));
    assert.equal(lines.join('\n').includes(w.resumeToken), false);
  } finally { console.error = orig; }
});

test('user release frees a draining lease so another session can take the tab immediately', async t => {
  const { state, connect, provider } = fixture(t);
  const ext = provider(), ownerWs = connect(), otherWs = connect();
  const owner = welcome(ownerWs).sessionId, other = welcome(otherWs).sessionId;
  state.leaseTab({ tabId: 11, sessionId: owner });
  state.executionDeadlines.set('hold', { providerId: 'real', intendedTabId: 11, deadline: Date.now() + 60_000 });
  assert.equal(state.releaseTab({ tabId: 11, sessionId: owner }).draining, true);
  assert.equal(state.leases.get(11).sessionId, owner);
  const released = await admin(state, ext, { op: 'release_tabs', sessionId: owner });
  assert.equal(released.success, true);
  assert.equal(state.leases.get(11), undefined);
  assert.equal(state.getSession(owner).state, 'attached');
  assert.equal(state.leaseTab({ tabId: 11, sessionId: other, explicit: true }).ok, true);
  const victim = welcome(connect()).sessionId;
  state.leaseTab({ tabId: 12, sessionId: victim });
  assert.equal((await admin(state, ext, { op: 'release_tab', sessionId: owner, tabId: 12, providerId: 'real' })).code, 'NOT_LEASE_HOLDER');
  assert.equal(state.leases.get(12).sessionId, victim);
});

test('ending a session invalidates its resume token and a wrong token stays unknown', async t => {
  const { state, connect, provider } = fixture(t);
  const ext = provider(), ws = connect(), w = welcome(ws);
  state.leaseTab({ tabId: 8, sessionId: w.sessionId });
  assert.equal((await admin(state, ext, { op: 'end', sessionId: w.sessionId })).success, true);
  assert.equal(state.getSession(w.sessionId), null);
  assert.equal(state.leases.get(8), undefined);
  assert.equal(ws.sent.find(m => m.type === 'SESSION_ENDED').reason, 'ended_by_user');
  const again = resume(connect, w);
  assert.equal(welcome(again).resumed, false);
  assert.equal(welcome(again).resumeFailure.reason, 'SESSION_ENDED_BY_USER');
  assert.notEqual(welcome(again).sessionId, w.sessionId);
  const wrong = connect({ resumeSessionId: w.sessionId, resumeToken: 'ab'.repeat(32) });
  assert.equal(welcome(wrong).resumeFailure.reason, 'SESSION_NOT_FOUND');
  assert.equal((await admin(state, ext, { op: 'end', sessionId: 'missing' })).code, 'SESSION_NOT_FOUND');
});
