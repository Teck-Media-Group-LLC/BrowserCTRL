// In-memory protocol coverage: no ports, browser processes, or user data.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrokerState } from '../src/state.js';
import { attachExtensionServer, sendServerStatus } from '../src/extensionLink.js';
import { attachClientServer, executeAutomationCommand } from '../src/clientLink.js';
import { openAutomationSession } from '../index.js';
import { HeadlessExecutor } from '../../headless-provider/src/executor.js';
import { AutomationRunner } from '../src/automation.js';
import { setSecret } from '../src/secrets.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-multi-provider-'));
const previousHome = process.env.BROWSERCTRL_HOME;
process.env.BROWSERCTRL_HOME = home;
const state = new BrokerState({ version: 'test', startedAt: Date.now(), host: 'fixture', extensionPort: 0, clientPort: 0 });
class Socket extends EventEmitter {
  readyState = 1;
  sent = [];
  send(raw) { this.sent.push(JSON.parse(raw)); }
  receive(message) { this.emit('message', Buffer.from(JSON.stringify(message))); }
  close(code = 1000, reason = 'test') { this.readyState = 3; this.emit('close', code, reason); }
  commands() { return this.sent.filter(m => m.type === 'COMMAND'); }
}
const providers = new EventEmitter();
const clients = new EventEmitter();
attachExtensionServer(providers, state, { extensionToken: 'fixture' });
attachClientServer(clients, state, { token: 'fixture' });
const connect = (id, profile = {}) => {
  const ws = new Socket();
  providers.emit('connection', ws, { headers: {}, socket: { remoteAddress: 'fixture', remotePort: 0 } });
  ws.receive({ type: 'CLIENT_HELLO', pairingToken: 'fixture', clientId: id, ...(id === 'real' ? {} : { provider: { providerType: 'playwright', executionMode: 'headless', protocolVersion: 2, providerId: id, ...profile } }) });
  return ws;
};
const session = browser => state.createSession({ config: browser ? { browser } : {}, socket: null });
const tick = () => new Promise(resolve => setImmediate(resolve));
const pending = (s, tool = 'list_tabs') => {
  const outcomes = [];
  const id = state.registerPending({ sessionId: s.sessionId, tool, timeoutMs: 5000, resolve: value => outcomes.push(value), reject: error => outcomes.push(error) });
  return { id, outcomes };
};
const result = (ws, id, payload = { success: true }) => ws.receive({ type: 'RESULT', requestId: id, payload });
try {
  // Reconnection and automation cannot bypass a held preparation transaction.
  {
    connect('real');
    const target = connect('transaction', { features: { sessionLifecycle: true } });
    const client = new Socket();
    clients.emit('connection', client, {});
    client.receive({ type: 'HELLO', token: 'fixture' });
    const owner = state.getSession(client.sent.find(m => m.type === 'WELCOME').sessionId);
    const switching = state.updateSession(owner.sessionId, { config: { browser: 'transaction' } });
    const opening = target.commands().at(-1);
    connect('real');
    assert.equal((await executeAutomationCommand(state, owner, 'click_element', { tabId: 1 })).code, 'SESSION_BUSY');
    let executions = 0;
    state.flowStore = {};
    state.automation = { async op() { executions++; return { success: true }; } };
    client.receive({ type: 'FLOW_OP', requestId: 'locked-auto', op: 'automation', operation: 'start' });
    await tick();
    assert.equal(client.sent.find(m => m.requestId === 'locked-auto').payload.code, 'SESSION_BUSY');
    assert.equal(executions, 0);
    result(target, opening.requestId, { success: true, executionContextId: opening.brokerSession.executionContextId });
    assert.equal((await switching).ok, true);
    assert.equal(owner.activeCommands, 0);
    await state.updateSession(owner.sessionId, { config: { browser: 'real', resetContext: true } });
    for (const interfere of ['activeCommands', 'configurationToken']) {
      const attempt = state.updateSession(owner.sessionId, { config: { browser: 'transaction' } });
      const command = target.commands().at(-1);
      owner[interfere] = interfere === 'activeCommands' ? 1 : Symbol('superseded');
      result(target, command.requestId, { success: true, executionContextId: command.brokerSession.executionContextId });
      assert.equal((await attempt).code, 'SESSION_BUSY');
      assert.equal(owner.providerId, 'real');
      owner.activeCommands = 0; owner.configurationToken = null;
    }
    state.shuttingDown = true;
    client.receive({ type: 'FLOW_OP', requestId: 'shutdown-auto', op: 'automation', operation: 'start' });
    await tick();
    assert.equal(client.sent.find(m => m.requestId === 'shutdown-auto').payload.code, 'BROKER_SHUTDOWN');
    assert.equal(executions, 0);
    state.shuttingDown = false;
    client.close();
    for (const cmd of target.commands().filter(c => c.action === 'SESSION_CLOSE')) result(target, cmd.requestId);
    target.close();
    state.providers.delete('transaction');
    state.providers.get('real').socket.close();
  }
  // Lifecycle provider: preparation, rollback, opaque client IDs and teardown.
  {
  const lifecycle = connect('lifecycle', { features: { sessionLifecycle: true }, supportedTools: ['create_tab', 'list_tabs', 'get_page_text', 'click_coordinates'] });
  const owner = session();
  const open = state.updateSession(owner.sessionId, { config: { browser: 'lifecycle', label: 'accepted' } });
  const opening = lifecycle.commands().at(-1);
  assert.equal(opening.action, 'SESSION_OPEN');
  assert.equal(owner.providerId, 'real');
  assert.equal(owner.lifecycle, 'configuring');
  assert.equal((await executeAutomationCommand(state, owner, 'list_tabs', {})).code, 'SESSION_BUSY');
  result(lifecycle, opening.requestId, { success: true, executionContextId: opening.brokerSession.executionContextId,
    capabilities: { supportedTools: ['create_tab', 'list_tabs', 'click_coordinates'] } });
  assert.equal((await open).ok, true);
  assert.equal(owner.providerId, 'lifecycle');
  assert.equal((await executeAutomationCommand(state, owner, 'get_page_text', {})).code, 'UNSUPPORTED_TOOL');
  const create = executeAutomationCommand(state, owner, 'create_tab', {});
  const creating = lifecycle.commands().at(-1);
  result(lifecycle, creating.requestId, { success: true, tabId: 7, _pageContext: { tabId: 7 },
    after: { tabId: 7, _pageContext: { tabId: 7 } }, boundTabId: 7, requestedTabId: 7, tabs: [{ id: 7, tabId: 7 }], data: { tabId: 7, tabs: [{ id: 7 }] } });
  const created = await create;
  assert.match(created.tabId, /^h:/);
  const page = { url: () => 'https://fixture.example', title: async () => 'fixture', evaluate: async () => null, mouse: { click: async () => {} } };
  const executor = new HeadlessExecutor({ resolvePage: () => ({ tabId: 7, page }) });
  const clicking = executeAutomationCommand(state, owner, 'click_coordinates', { tabId: created.tabId, x: 1, y: 2 });
  const clickCommand = lifecycle.commands().at(-1);
  assert.equal(clickCommand.action, 'CLICK_AT');
  result(lifecycle, clickCommand.requestId, await executor.execute(clickCommand));
  const clicked = await clicking;
  assert.equal(clicked.success, true);
  assert.equal(clicked.after.tabId, created.tabId);
  assert.equal(clicked._pageContext.tabId, created.tabId);
  owner.knownTabIds.add(8);
  const requestedHandle = state.tabHandle(owner, 8);
  const conflict = await executeAutomationCommand(state, owner, 'click_coordinates', { tabId: requestedHandle, x: 1, y: 2 });
  assert.equal(conflict.success, false);
  assert.equal(conflict.leaseConflict.boundTabId, created.tabId);
  assert.equal(conflict.leaseConflict.requestedTabId, requestedHandle);
  assert.equal(created.after.tabId, created.tabId);
  assert.equal(created.after._pageContext.tabId, created.tabId);
  assert.equal(created.boundTabId, created.tabId);
  assert.equal(created.requestedTabId, created.tabId);
  assert.equal(created._pageContext.tabId, created.tabId);
  assert.deepEqual(created.tabs, [{ id: created.tabId, tabId: created.tabId }]);
  assert.deepEqual(created.data, { tabId: 7, tabs: [{ id: 7 }] });
  assert.equal(state.resolveTabHandle(owner, created.tabId), 7);
  const using = executeAutomationCommand(state, owner, 'list_tabs', { tabId: created.tabId });
  const native = lifecycle.commands().at(-1);
  assert.equal(native.args.tabId, 7);
  assert.equal(native.brokerSession.executionContextId, owner.executionContextId);
  assert.equal(state.pendingRequests.get(native.requestId).executionContextId, owner.executionContextId);
  result(lifecycle, native.requestId, { success: true, closedTabId: 7 });
  assert.equal((await using).closedTabId, created.tabId);
  assert.equal(state.getBridgeStatus(owner).leases[0].tabId, created.tabId);
  const stranger = session('lifecycle');
  assert.throws(() => state.resolveTabHandle(stranger, created.tabId), e => e.code === 'INVALID_TAB_HANDLE');
  const count = lifecycle.commands().length;
  assert.equal((await executeAutomationCommand(state, stranger, 'list_tabs', { tabId: created.tabId })).code, 'INVALID_TAB_HANDLE');
  assert.equal((await executeAutomationCommand(state, owner, 'list_tabs', { tabId: 7 })).code, 'INVALID_TAB_HANDLE');
  assert.equal(lifecycle.commands().length, count);
  assert.equal(state.updateSession(owner.sessionId, { config: { browser: 'real' } }).code, 'RESET_CONTEXT_REQUIRED');
  const oldContext = owner.executionContextId;
  const revision = owner.bindingRevision;
  const failed = state.updateSession(owner.sessionId, { config: { resetContext: true, label: 'rejected' } });
  const failing = lifecycle.commands().at(-1);
  result(lifecycle, failing.requestId, { success: false, code: 'FIXTURE_FAILURE', error: 'cannot prepare' });
  assert.equal((await failed).code, 'FIXTURE_FAILURE');
  assert.equal(owner.config.label, 'accepted');
  assert.equal(owner.executionContextId, oldContext);
  assert.equal(owner.bindingRevision, revision);
  assert.equal(state.resolveTabHandle(owner, created.tabId), 7);
  const failedClose = lifecycle.commands().at(-1);
  assert.equal(failedClose.action, 'SESSION_CLOSE');
  assert.equal(failedClose.brokerSession.executionContextId, failing.brokerSession.executionContextId);
  result(lifecycle, failedClose.requestId);
  const reset = state.updateSession(owner.sessionId, { config: { resetContext: true } });
  const reopening = lifecycle.commands().at(-1);
  assert.equal(reopening.action, 'SESSION_OPEN');
  assert.equal(owner.executionContextId, oldContext);
  result(lifecycle, reopening.requestId, { success: true, executionContextId: reopening.brokerSession.executionContextId });
  assert.equal((await reset).ok, true);
  const closed = lifecycle.commands().at(-1);
  assert.equal(closed.action, 'SESSION_CLOSE');
  assert.equal(closed.brokerSession.executionContextId, oldContext);
  result(lifecycle, closed.requestId);
  assert.throws(() => state.resolveTabHandle(owner, created.tabId), e => e.code === 'INVALID_TAB_HANDLE');
  const resetContext = owner.executionContextId;
  state.markProviderHeartbeat('lifecycle', { lostContexts: [resetContext] }, 'test');
  assert.equal(owner.lifecycle, 'provider_lost');
  assert.equal(state.updateSession(owner.sessionId, { config: { browser: 'lifecycle' } }).code, 'RESET_CONTEXT_REQUIRED');
  assert.equal((await state.updateSession(owner.sessionId, { config: { browser: 'real', resetContext: true } })).ok, true);
  assert.equal(lifecycle.commands().at(-1).brokerSession.executionContextId, resetContext);
  result(lifecycle, lifecycle.commands().at(-1).requestId);
  state.removeSession(owner.sessionId);
  state.removeSession(stranger.sessionId);
  // HELLO waits for the tracked OPEN; session/idle cleanup closes explicitly.
  for (const cleanup of ['disconnect', 'idle']) {
    const client = new Socket();
    clients.emit('connection', client, {});
    client.receive({ type: 'HELLO', token: 'fixture', sessionConfig: { browser: 'lifecycle' } });
    assert.equal(client.sent.some(m => m.type === 'WELCOME'), false);
    const opening = lifecycle.commands().at(-1);
    result(lifecycle, opening.requestId, { success: true, executionContextId: opening.brokerSession.executionContextId });
    await tick();
    const welcome = client.sent.find(m => m.type === 'WELCOME');
    assert.equal(welcome.session.executionContextId, opening.brokerSession.executionContextId);
    client.receive({ type: 'BEGIN_SEQUENCE', requestId: 'begin' });
    client.receive({ type: 'UPDATE_SESSION', requestId: 'blocked', config: { browser: 'real', resetContext: true } });
    await tick();
    assert.equal(client.sent.find(m => m.requestId === 'blocked').payload.code, 'SESSION_BUSY');
    client.receive({ type: 'END_SEQUENCE', requestId: 'end' });
    if (cleanup === 'disconnect') {
      client.close();
      assert.equal(state.getSession(welcome.sessionId).state, 'detached');
      state.getSession(welcome.sessionId).resumeDeadline = Date.now();
      state.sweepStaleSessions(false);
    }
    else {
      state.getSession(welcome.sessionId).lastActivityAt = 0;
      state.sweepIdleSessions();
      assert.equal(state.getSession(welcome.sessionId).state, 'detached');
      state.getSession(welcome.sessionId).resumeDeadline = Date.now();
      state.sweepStaleSessions(false);
    }
    const closing = lifecycle.commands().at(-1);
    assert.equal(closing.action, 'SESSION_CLOSE');
    assert.equal(closing.brokerSession.executionContextId, opening.brokerSession.executionContextId);
    result(lifecycle, closing.requestId);
  }
  const disconnected = session('lifecycle');
  disconnected.knownTabIds.add(77);
  const stale = state.tabHandle(disconnected, 77);
  lifecycle.close();
  assert.equal((await executeAutomationCommand(state, disconnected, 'list_tabs', { tabId: stale })).code, 'INVALID_TAB_HANDLE');
  state.removeSession(disconnected.sessionId);
  state.providers.delete('lifecycle');
  state.ownership.delete('lifecycle');
  }
  // Sole-session active-tab dispatch retains exclusion across reconnects.
  for (const loseGeneration of [true, false]) {
    const isolated = new BrokerState({ version: 'test' });
    const server = new EventEmitter();
    attachExtensionServer(server, isolated, { extensionToken: 'fixture' });
    const attachReal = () => {
      const ws = new Socket();
      server.emit('connection', ws, { headers: {}, socket: { remoteAddress: 'fixture', remotePort: 0 } });
      ws.receive({ type: 'CLIENT_HELLO', pairingToken: 'fixture', clientId: 'real' });
      return ws;
    };
    try {
      const g1 = attachReal();
      let g2 = null;
      const owner = isolated.createSession({ socket: null });
      const missingSecret = await executeAutomationCommand(isolated, owner, 'type_text', { text: '{{secret:missing}}' });
      assert.equal(missingSecret.code, 'SECRET_NOT_FOUND');
      assert.equal(isolated.executionDeadlines.size, 0);
      const send = g1.send;
      g1.send = () => { throw new Error('fixture pre-send failure'); };
      try {
        assert.equal((await executeAutomationCommand(isolated, owner, 'click_element', { id: 'h1' })).code, 'EXTENSION_SEND_FAILED');
        assert.equal(isolated.executionDeadlines.size, 0);
      } finally { g1.send = send; }
      const work = executeAutomationCommand(isolated, owner, 'click_element', { id: 'h1' });
      const command = g1.commands().at(-1);
      assert.equal(command.action, 'CLICK');
      assert.equal(isolated.pendingRequests.get(command.requestId).intendedTabId, null);
      const deadline = isolated.pendingRequests.get(command.requestId).deadline;
      if (loseGeneration) {
        g1.close();
        assert.equal((await work).code, 'PROVIDER_UNAVAILABLE');
        assert.equal(isolated.leaseTab({ tabId: 8, sessionId: owner.sessionId }).ok, true);
        isolated.removeSession(owner.sessionId);
        g2 = attachReal();
      }
      const challenger = isolated.createSession({ socket: null });
      const lease = isolated.leaseTab({ tabId: 7, sessionId: challenger.sessionId });
      if (loseGeneration) {
        assert.equal(lease.code, 'REAL_EXECUTION_DRAINING');
        assert.ok(lease.retryAfterMs > 0 && lease.retryAfterMs <= deadline - Date.now() + 100);
        assert.ok(lease.recoveryHint);
        for (const args of [{ tabId: 7, id: 'h1' }, { id: 'h1' }]) {
          const denied = await executeAutomationCommand(isolated, challenger, 'click_element', args);
          assert.equal(denied.code, 'REAL_EXECUTION_DRAINING');
          assert.ok(denied.retryAfterMs > 0);
          assert.ok(denied.recoveryHint);
        }
        // CREATE_TAB is refused before forwarding, so no orphan tab is created.
        const sentBefore = g2.commands().length;
        const created = await executeAutomationCommand(isolated, challenger, 'create_tab', { url: 'https://example.com' });
        assert.equal(created.code, 'REAL_EXECUTION_DRAINING');
        assert.ok(created.retryAfterMs > 0);
        assert.equal(g2.commands().length, sentBefore);
        const now = Date.now;
        try {
          Date.now = () => deadline + 1;
          assert.equal(isolated.leaseTab({ tabId: 7, sessionId: challenger.sessionId }).ok, true);
        } finally { Date.now = now; }
      } else {
        assert.equal(lease.ok, true);
        result(g1, command.requestId, { success: true, _pageContext: { tabId: 8 } });
        assert.equal((await work).success, true);
        assert.equal(isolated.executionDeadlines.has(command.requestId), false);
      }
    } finally { isolated.failAllPending('fixture ended'); }
  }
  // A targetless real command (LIST_TABS) lost with its generation acts on no
  // tab, so it must not start a drain for other sessions.
  {
    const isolated = new BrokerState({ version: 'test' });
    const server = new EventEmitter();
    attachExtensionServer(server, isolated, { extensionToken: 'fixture' });
    const attachReal = () => {
      const ws = new Socket();
      server.emit('connection', ws, { headers: {}, socket: { remoteAddress: 'fixture', remotePort: 0 } });
      ws.receive({ type: 'CLIENT_HELLO', pairingToken: 'fixture', clientId: 'real' });
      return ws;
    };
    try {
      const g1 = attachReal();
      const owner = isolated.createSession({ socket: null });
      const work = executeAutomationCommand(isolated, owner, 'list_tabs', {});
      assert.equal(g1.commands().at(-1).action, 'LIST_TABS');
      g1.close();
      assert.equal((await work).code, 'PROVIDER_UNAVAILABLE');
      isolated.removeSession(owner.sessionId);
      attachReal();
      const challenger = isolated.createSession({ socket: null });
      assert.equal(isolated.leaseTab({ tabId: 7, sessionId: challenger.sessionId }).ok, true);
    } finally { isolated.failAllPending('fixture ended'); }
  }
  // Default remains real even with only headless online. Deterministic selection pins once.
  const h1 = connect('headless-a');
  const h2 = connect('headless-b');
  const realSession = session();
  assert.equal(realSession.providerId, 'real');
  assert.equal((await executeAutomationCommand(state, realSession, 'list_tabs', {})).code, 'PROVIDER_UNAVAILABLE');
  const real = connect('real');
  assert.equal(state.providers.size, 3);
  assert.equal(state.extensionSocket, real);
  assert.ok(h1.sent.some(m => m.type === 'PROVIDER_REGISTERED' && m.providerId === 'headless-a'));
  const a = session('headless');
  const b = session('headless');
  assert.equal(a.providerId, 'headless-a');
  assert.equal(b.providerId, 'headless-b');
  const explicit = session('headless-a');
  state.preferredHeadlessProvider = 'headless-b';
  const preferred = session('headless');
  assert.equal(preferred.providerId, 'headless-b');
  assert.equal(a.providerId, 'headless-a');
  state.removeSession(preferred.sessionId);
  state.preferredHeadlessProvider = undefined;
  assert.equal(connect('headless-a').sent.at(-1).code, 'PROVIDER_ID_IN_USE');
  assert.equal(state.providers.get('headless-a').socket, h1);
  const reserved = connect('imposter', { providerId: 'real' });
  assert.equal(reserved.sent.at(-1).code, 'INVALID_PROVIDER_ID');
  assert.equal(state.extensionSocket, real);
  assert.equal(connect('../bad').sent.at(-1).code, 'INVALID_PROVIDER_ID');
  h1.receive({ type: 'CLIENT_HELLO', provider: { providerId: 'headless-b' } });
  assert.equal(h1.sent.at(-1).code, 'PROVIDER_ID_IMMUTABLE');

  // Commands and authenticated results establish native ownership independently.
  for (const [s, ws] of [[realSession, real], [a, h1], [b, h2]]) {
    const work = executeAutomationCommand(state, s, 'create_tab', {});
    const command = ws.commands().at(-1);
    assert.equal(command.brokerSession.providerId, s.providerId);
    assert.equal(command.brokerSession.bindingRevision, s.bindingRevision);
    const parked = state.pendingRequests.get(command.requestId);
    assert.equal(parked.connectionGeneration, ws._connectionGeneration);
    result(ws, command.requestId, { success: true, tabId: 1 });
    assert.equal((await work).tabId, s.providerId === 'real' ? 1 : state.tabHandle(s, 1));
  }
  assert.equal(state.leases.get(1).sessionId, realSession.sessionId);
  assert.equal(state.leasesFor('headless-a').get(1).sessionId, a.sessionId);
  assert.equal(state.leasesFor('headless-b').get(1).sessionId, b.sessionId);
  assert.equal(state.leaseTab({ tabId: 1, sessionId: explicit.sessionId }).code, 'TAB_NOT_OWNED');
  assert.equal((await executeAutomationCommand(state, explicit, 'click_element', { tabId: 1 })).code, 'INVALID_TAB_HANDLE');

  const wrong = pending(a);
  result(h2, wrong.id, { success: true, secret: 'foreign' });
  assert.equal(wrong.outcomes.length, 0);
  const generation = h1._connectionGeneration;
  h1._connectionGeneration = 'stale';
  result(h1, wrong.id);
  assert.equal(wrong.outcomes.length, 0);
  h1._connectionGeneration = generation;
  result(h1, wrong.id);
  result(h1, wrong.id);
  assert.equal(wrong.outcomes.length, 1);

  const busy = pending(realSession);
  assert.equal(state.updateSession(realSession.sessionId, { config: { browser: 'headless-b' } }).code, 'SESSION_BUSY');
  result(real, busy.id);
  assert.equal(realSession.providerId, 'real');
  for (const key of ['profile', 'storageState']) {
    assert.equal(state.updateSession(realSession.sessionId, { config: { [key]: null } }).code, 'INVALID_ARGS');
  }
  assert.equal(state.updateSession(a.sessionId, { config: { browser: 'real' } }).code, 'RESET_CONTEXT_REQUIRED');

  // Recording authority and tab-bearing status never cross providers.
  state.markProviderHeartbeat('real', { viewportEmulations: [{ tabId: 1, url: 'real-private' }], recordingReservation: { includedTabIds: [9] } }, 'test');
  state.markProviderHeartbeat('headless-a', { viewportEmulations: [{ tabId: 1, url: 'a-private' }] }, 'test');
  state.markProviderHeartbeat('headless-b', { viewportEmulations: [{ tabId: 1, url: 'b-private' }] }, 'test');
  const revision = state.recordingIsolationRevision;
  const create = pending(b, 'create_tab');
  assert.equal(state.recordingIsolationRevision, revision);
  const isolation = state.getRecordingIsolationSnapshot();
  assert.equal(isolation.pendingAgentCreates, undefined);
  assert.deepEqual(isolation.leasedTabs.map(l => l.sessionId), [realSession.sessionId]);
  result(h2, create.id);
  const projection = state.getBridgeStatus(a);
  assert.deepEqual(projection.sessions.map(s => s.sessionId), [a.sessionId]);
  assert.deepEqual(projection.leases.map(l => l.sessionId), [a.sessionId]);
  assert.equal(projection.providers.length, 3);
  assert.ok(!JSON.stringify(projection).includes('real-private'));
  assert.ok(!JSON.stringify(projection).includes('b-private'));
  assert.equal(state.getBridgeStatus(explicit).viewportEmulations.length, 0);
  sendServerStatus(state);
  for (const [ws, id] of [[real, 'real'], [h1, 'headless-a'], [h2, 'headless-b']]) {
    const status = ws.sent.filter(m => m.type === 'STATUS').at(-1).payload;
    assert.ok(status.sessions.every(s => s.providerId === id));
    assert.ok(status.leases.every(l => state.getSession(l.sessionId).providerId === id));
  }

  // Headless commands ignore real recording reservations; secrets still use
  // the private provider path and are masked on authenticated results.
  state.markProviderHeartbeat('real', { recordingReservation: { includedTabIds: [1] }, viewportEmulations: [{ tabId: 1 }] }, 'test');
  setSecret('fixture-secret', 'password', 'private-fixture-value', ['*']);
  const typing = executeAutomationCommand(state, b, 'type_text', { tabId: state.tabHandle(b, 1), text: '{{secret:fixture-secret}}' });
  const typed = h2.commands().at(-1);
  assert.equal(typed.action, 'TYPE');
  assert.equal(typed.args.text, 'private-fixture-value');
  assert.equal(typed.recordingIsolation, undefined);
  result(h2, typed.requestId, { success: true, text: 'private-fixture-value' });
  assert.ok(!JSON.stringify(await typing).includes('private-fixture-value'));
  state.markProviderHeartbeat('real', { viewportEmulations: [{ tabId: 1 }] }, 'test');

  // Async upload preparation holds admission and rechecks the generation.
  const uploadPath = path.join(home, 'fixture-upload');
  fs.writeFileSync(uploadPath, 'fixture');
  const uploading = executeAutomationCommand(state, b, 'upload_file', { tabId: state.tabHandle(b, 1), paths: [uploadPath] });
  assert.equal(state.updateSession(b.sessionId, { config: { browser: 'real' } }).code, 'SESSION_BUSY');
  for (let i = 0; i < 100 && h2.commands().at(-1).action !== 'UPLOAD_FILE'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const uploaded = h2.commands().at(-1);
  assert.equal(uploaded.action, 'UPLOAD_FILE');
  assert.deepEqual(uploaded.args.paths, [uploadPath]);
  result(h2, uploaded.requestId);
  assert.equal((await uploading).success, true);

  // Every release path uses the original provider generation and session ID.
  const checkCleanup = (ws, s, trigger) => {
    const count = ws.commands().length;
    trigger();
    const command = ws.commands().at(-1);
    assert.equal(ws.commands().length, count + 1);
    assert.equal(command.action, 'CLEAR_EMULATION');
    assert.equal(command.brokerSession.sessionId, s.sessionId);
    assert.equal(command.brokerSession.providerId, s.providerId);
    result(ws, command.requestId);
  };
  checkCleanup(h1, a, () => state.releaseTab({ tabId: 1, sessionId: a.sessionId }));
  state.leaseTab({ tabId: 1, sessionId: a.sessionId });
  checkCleanup(h1, a, () => { state.leasesFor(a.providerId).get(1).expiresAt = 0; state.sweepExpiredLeases(); });
  assert.equal(a.boundTabId, null);
  state.leaseTab({ tabId: 1, sessionId: a.sessionId });
  checkCleanup(h1, a, () => state.removeSession(a.sessionId));
  const draining = session('headless-b');
  draining.knownTabIds.add(2);
  state.leaseTab({ tabId: 2, sessionId: draining.sessionId });
  state.markProviderHeartbeat('headless-b', { viewportEmulations: [{ tabId: 1 }, { tabId: 2 }] }, 'test');
  const inFlight = state.registerPending({ sessionId: draining.sessionId, intendedTabId: 2, tool: 'click_element', timeoutMs: 5000, resolve: () => {}, reject: () => {} });
  const beforeDrain = h2.commands().length;
  assert.equal(state.releaseTab({ tabId: 2, sessionId: draining.sessionId }).draining, true);
  state.removeSession(draining.sessionId);
  assert.equal(h2.commands().length, beforeDrain);
  assert.equal(state.leasesFor('headless-b').get(2).draining, true);
  assert.equal(state.pendingRequests.has(inFlight), false);
  state.leasesFor('headless-b').get(2).expiresAt = 0;
  checkCleanup(h2, draining, () => state.sweepExpiredLeases());

  const idle = session('headless-b');
  idle.socket = new Socket();
  idle.lastActivityAt = 0;
  idle.knownTabIds.add(2);
  state.leaseTab({ tabId: 2, sessionId: idle.sessionId });
  state.leasesFor('headless-b').get(2).expiresAt = 0;
  state.sweepIdleSessions();
  assert.equal(state.getSession(idle.sessionId).state, 'detached');
  idle.resumeDeadline = Date.now();
  checkCleanup(h2, idle, () => state.sweepStaleSessions(false));
  assert.equal(state.getSession(idle.sessionId), null);

  const realCount = real.commands().length;
  assert.equal((await state.updateSession(realSession.sessionId, { config: { browser: 'headless-b' } })).ok, true);
  const cleanup = real.commands().at(-1);
  assert.equal(real.commands().length, realCount + 1);
  assert.equal(cleanup.brokerSession.providerId, 'real');
  assert.equal(cleanup.brokerSession.sessionId, realSession.sessionId);
  result(real, cleanup.requestId);
  assert.equal(realSession.bindingRevision, 2);

  const auto = openAutomationSession(state, { flow: { name: 'fixture' }, bindings: { page: { tabId: 11 } } });
  assert.equal(auto.providerId, 'real');
  assert.equal(auto.config.browser, 'real');
  assert.equal(state.leases.get(11).sessionId, auto.sessionId);
  const realPending = pending(auto);
  // Leave native tab 1 owned across a restart; replacement IDs collide.
  const oldCreate = executeAutomationCommand(state, explicit, 'create_tab', {});
  result(h1, h1.commands().at(-1).requestId, { success: true, tabId: 1 });
  assert.equal((await oldCreate).success, true);
  const aPending = pending(explicit);
  const bPending = pending(b);
  h1.close();
  assert.equal(aPending.outcomes[0].code, 'PROVIDER_UNAVAILABLE');
  assert.equal(realPending.outcomes.length, 0);
  assert.equal(bPending.outcomes.length, 0);
  assert.equal((await executeAutomationCommand(state, explicit, 'list_tabs', {})).code, 'PROVIDER_UNAVAILABLE');
  result(real, realPending.id);
  result(h2, bPending.id);
  const replacement = connect('headless-a');
  assert.notEqual(replacement._connectionGeneration, generation);
  assert.equal((await executeAutomationCommand(state, explicit, 'list_tabs', {})).code, 'PROVIDER_UNAVAILABLE');
  const fresh = session('headless-a');
  const freshCreate = executeAutomationCommand(state, fresh, 'create_tab', {});
  result(replacement, replacement.commands().at(-1).requestId, { success: true, tabId: 1 });
  assert.equal((await freshCreate).success, true);
  const freshUse = executeAutomationCommand(state, fresh, 'get_page_text', { tabId: state.tabHandle(fresh, 1) });
  result(replacement, replacement.commands().at(-1).requestId, { success: true, text: 'fresh' });
  assert.equal((await freshUse).text, 'fresh');
  state.markProviderHeartbeat('headless-a', { viewportEmulations: [{ tabId: 1, url: 'replacement-private' }] }, 'test');
  assert.equal(explicit.lifecycle, 'provider_lost');
  assert.equal(explicit.boundTabId, null);
  assert.deepEqual(state.getBridgeStatus(explicit).leases, []);
  assert.ok(!JSON.stringify(state.getBridgeStatus(explicit)).includes('replacement-private'));
  const conflicting = session('headless-a');
  const conflictCreate = executeAutomationCommand(state, conflicting, 'create_tab', {});
  result(replacement, replacement.commands().at(-1).requestId, { success: true, tabId: 1 });
  assert.equal((await conflictCreate).code, 'TAB_LEASED_TO_OTHER_SESSION');
  assert.equal(conflicting.boundTabId, null);
  const freshPending = pending(fresh);
  result(h1, freshPending.id);
  assert.equal(freshPending.outcomes.length, 0);
  result(replacement, freshPending.id);
  assert.equal(freshPending.outcomes.length, 1);

  // Legacy headless IDs are derived consistently; real replacement does not
  // affect independent providers. Heartbeat expiry gates only its provider.
  const legacy = connect('legacy', { providerId: undefined, protocolVersion: 1 });
  assert.match(legacy._providerId, /^headless-[a-z0-9_-]+$/);
  const limited = connect('limited', { supportedTools: ['list_tabs'] });
  const limitedSession = session('limited');
  assert.equal((await executeAutomationCommand(state, limitedSession, 'create_tab', {})).code, 'UNSUPPORTED_TOOL');
  assert.equal(limited.commands().length, 0);
  const unaffected = pending(b);
  const replacedPending = pending(auto);
  const newerReal = connect('real');
  assert.equal(state.extensionSocket, newerReal);
  assert.equal(replacedPending.outcomes[0].code, 'PROVIDER_UNAVAILABLE');
  assert.equal(unaffected.outcomes.length, 0);
  result(h2, unaffected.id);
  state.providers.get('headless-b').lastHeartbeatAt = Date.now() - 36000;
  assert.equal((await executeAutomationCommand(state, b, 'list_tabs', {})).code, 'PROVIDER_UNAVAILABLE');
  assert.equal(state.isProviderHealthy('real'), true);
  state.markProviderHeartbeat('headless-b', {}, 'test');

  // Exercise UPDATE_SESSION and recipient-specific STATUS through client protocol.
  const client = new Socket();
  clients.emit('connection', client, {});
  client.receive({ type: 'HELLO', token: 'fixture' });
  const welcome = client.sent.find(m => m.type === 'WELCOME');
  assert.equal(welcome.session.providerId, 'real');
  client.receive({ type: 'UPDATE_SESSION', requestId: 'switch', config: { browser: 'headless-a' } });
  await tick();
  assert.equal(client.sent.at(-1).payload.session.providerId, 'headless-a');
  client.receive({ type: 'STATUS_REQUEST', requestId: 'status' });
  assert.equal(client.sent.at(-1).payload.providerId, 'headless-a');
  assert.ok(client.sent.at(-1).payload.sessions.every(s => s.sessionId === welcome.sessionId));
  // Production runtime admission; portable definitions remain broker-local.
  const flow = { flowFormat: 1, executionMode: 'automation-v1', name: 'fixture-flow', bindings: { entry: { url: 'https://example.com' } }, guards: [{ tool: 'get_page_text', target: 'entry', args: {}, path: 'text', op: 'equals', value: 'ready' }], steps: [{ key: 'save', label: 'Save', tool: 'click_element', target: 'entry', args: { query: 'Save' }, after: [{ tool: 'get_page_text', target: 'entry', args: {}, path: 'text', op: 'equals', value: 'saved' }] }] };
  state.flowStore = { get: async () => ({ flow }), list: async () => ({ flows: [flow] }) };
  state.automation = new AutomationRunner({ dir: path.join(home, 'runs'), store: state.flowStore,
    openSession: run => openAutomationSession(state, run), closeSession: s => state.removeSession(s.sessionId),
    execute: (s, tool, args) => executeAutomationCommand(state, s, tool, args) });
  const run = (await state.automation.op('preview', { name: flow.name, tabs: { entry: 12 } })).run;
  const beforeAutomation = newerReal.commands().length;
  for (const operation of ['preview', 'start', 'resume', 'runs', 'status', 'pause', 'cancel', 'recover']) {
    client.receive({ type: 'FLOW_OP', requestId: 'auto-' + operation, op: 'automation', operation, name: flow.name, tabs: { entry: 12 }, runId: run.runId, digest: run.digest, authorize: true });
    await tick();
    assert.equal(client.sent.find(m => m.requestId === 'auto-' + operation)?.payload.code, 'AUTOMATION_REAL_BROWSER_ONLY');
    assert.equal(newerReal.commands().length, beforeAutomation);
  }
  client.receive({ type: 'FLOW_OP', requestId: 'definitions', op: 'list' });
  await tick();
  assert.equal(client.sent.find(m => m.requestId === 'definitions').payload.success, true);
  // Finish the earlier synthetic tabless disconnect windows before testing
  // independent known-tab draining scenarios below.
  state.executionDeadlines.get(replacedPending.id).deadline = 0;
  state.sweepExpiredLeases();
  for (const replace of [false, true]) {
    const owner = session();
    state.leaseTab({ tabId: 7, sessionId: owner.sessionId });
    owner.boundTabId = 7;
    const request = state.registerPending({ sessionId: owner.sessionId, intendedTabId: 7, tool: 'click_element', timeoutMs: 180000, resolve() {}, reject() {} });
    const deadline = state.pendingRequests.get(request).deadline;
    if (replace) connect('real');
    else state.providers.get('real').socket.close();
    assert.equal(state.leases.get(7).draining, true);
    assert.equal(state.resolveExplicitTabId(owner, null).error.code, 'TAB_LEASE_DRAINING');
    state.removeSession(owner.sessionId);
    const challenger = session();
    assert.equal(state.leaseTab({ tabId: 7, sessionId: challenger.sessionId }).code, 'TAB_LEASED_TO_OTHER_SESSION');
    state.leases.get(7).expiresAt = 0;
    state.sweepExpiredLeases();
    assert.equal(state.leases.get(7).expiresAt, deadline);
    assert.equal(state.leaseTab({ tabId: 7, sessionId: challenger.sessionId }).ok, false);
    state.executionDeadlines.get(request).deadline = 0;
    state.leases.get(7).expiresAt = 0;
    state.sweepExpiredLeases();
    assert.equal(state.leaseTab({ tabId: 7, sessionId: challenger.sessionId }).ok, true);
    state.removeSession(challenger.sessionId);
    if (!replace) connect('real');
  }
  // A retained implicit binding keeps its G1 lease while dispatch runs on G2.
  const resumedOwner = session();
  state.leaseTab({ tabId: 7, sessionId: resumedOwner.sessionId });
  resumedOwner.boundTabId = 7;
  const leaseGeneration = state.leases.get(7).connectionGeneration;
  const resumedReal = connect('real');
  const resumed = executeAutomationCommand(state, resumedOwner, 'click_element', { id: 'h1' });
  const resumedCommand = resumedReal.commands().at(-1);
  assert.equal(resumedCommand.action, 'CLICK');
  assert.equal(resumedCommand.args.tabId, 7);
  assert.equal(state.leases.get(7).connectionGeneration, leaseGeneration);
  assert.notEqual(state.pendingRequests.get(resumedCommand.requestId).connectionGeneration, leaseGeneration);
  resumedReal.close();
  assert.equal((await resumed).code, 'PROVIDER_UNAVAILABLE');
  assert.equal(state.leases.get(7).draining, true);
  state.removeSession(resumedOwner.sessionId);
  const resumedChallenger = session();
  assert.equal(state.leaseTab({ tabId: 7, sessionId: resumedChallenger.sessionId }).ok, false);
  state.leases.get(7).expiresAt = 0;
  state.sweepExpiredLeases();
  assert.equal(state.leaseTab({ tabId: 7, sessionId: resumedChallenger.sessionId }).ok, false);
  state.executionDeadlines.get(resumedCommand.requestId).deadline = 0;
  state.leases.get(7).expiresAt = 0;
  state.sweepExpiredLeases();
  assert.equal(state.leaseTab({ tabId: 7, sessionId: resumedChallenger.sessionId }).ok, true);
  state.removeSession(resumedChallenger.sessionId);

  const dispatchReal = connect('real');
  const rejectedOwner = session();
  const rejectedChallenger = session();
  const beforeRejected = dispatchReal.commands().length;
  const rejected = await executeAutomationCommand(state, rejectedOwner, 'type_text', { tabId: 8, text: '{{secret:missing}}' });
  assert.equal(rejected.code, 'SECRET_NOT_FOUND');
  assert.equal(dispatchReal.commands().length, beforeRejected);
  assert.equal(state.releaseTab({ tabId: 8, sessionId: rejectedOwner.sessionId }).released, true);
  assert.equal(state.leaseTab({ tabId: 8, sessionId: rejectedChallenger.sessionId }).ok, true);
  for (const [tool, args, code, failSend] of [
    ['upload_file', { paths: [path.join(home, 'missing-upload')] }, 'UPLOAD_PATH_INVALID', false],
    ['click_element', { id: 'h1' }, 'EXTENSION_SEND_FAILED', true],
  ]) {
    const owner = session();
    const challenger = session();
    const send = dispatchReal.send;
    if (failSend) dispatchReal.send = () => { throw new Error('fixture send failure'); };
    let rejected;
    try { rejected = await executeAutomationCommand(state, owner, tool, { tabId: 9, ...args }); }
    finally { dispatchReal.send = send; }
    assert.equal(rejected.code, code);
    assert.equal(state.releaseTab({ tabId: 9, sessionId: owner.sessionId }).released, true);
    assert.equal(state.leaseTab({ tabId: 9, sessionId: challenger.sessionId }).ok, true);
    state.removeSession(challenger.sessionId);
  }

  // Keep all outstanding generations, even if a newer request settles first.
  const generationsOwner = session();
  state.leaseTab({ tabId: 10, sessionId: generationsOwner.sessionId });
  const oldRequest = state.registerPending({ sessionId: generationsOwner.sessionId, intendedTabId: 10,
    tool: 'click_element', timeoutMs: 180000, resolve() {}, reject() {} });
  const oldDeadline = state.executionDeadlines.get(oldRequest).deadline;
  connect('real');
  const newRequest = state.registerPending({ sessionId: generationsOwner.sessionId, intendedTabId: 10,
    tool: 'click_element', timeoutMs: 5000, resolve() {}, reject() {} });
  state.resolvePending(newRequest, { success: true });
  state.removeSession(generationsOwner.sessionId);
  state.leases.get(10).expiresAt = 0;
  state.sweepExpiredLeases();
  assert.equal(state.leases.get(10).expiresAt, oldDeadline);
  assert.equal(state.executionDeadlines.has(oldRequest), true);
  client.close();
  await tick();
  console.log('multi-provider: PASS (fake sockets only; identity, binding, routing, ownership, status, recording, cleanup, disconnect, automation)');
} finally {
  state.failAllPending('test ended');
  if (previousHome === undefined) delete process.env.BROWSERCTRL_HOME;
  else process.env.BROWSERCTRL_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
}
