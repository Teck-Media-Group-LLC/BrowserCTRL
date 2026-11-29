import assert from 'node:assert/strict';
import test from 'node:test';
import { BrokerState } from '../src/state.js';

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const state = new BrokerState({ version: 'test' });
  const socket = { readyState: 1, close(code) { this.code = code; this.readyState = 3; } };
  const session = state.createSession({ socket });
  return { state, session, socket };
}

test('heartbeats do not count as activity; unbound idle sessions detach before removal', t => {
  const { state, session, socket } = fixture(t);
  t.mock.timers.tick(600_001); state.markSessionHeartbeat(session.sessionId); state.sweepIdleSessions();
  assert.equal(state.sessions.size, 1); assert.equal(session.state, 'detached'); assert.equal(socket.code, 4008);
  t.mock.timers.tick(300_000); state.sweepStaleSessions(false); assert.equal(state.sessions.size, 0);
});

test('activity restarts the idle window', t => {
  const { state, session } = fixture(t);
  t.mock.timers.tick(599_999); state.sweepIdleSessions(); assert.equal(session.state, 'attached');
  t.mock.timers.tick(2); state.markSessionActivity(session.sessionId); state.sweepIdleSessions();
  assert.equal(session.state, 'attached');
});

test('unexpired leases prevent idle detach; after lease expiry retirement is resumable', t => {
  const { state, session } = fixture(t);
  state.leaseTab({ tabId: 1, sessionId: session.sessionId, ttlMs: 3_600_000 });
  t.mock.timers.tick(600_001); state.sweepIdleSessions(); assert.equal(session.state, 'attached');
  t.mock.timers.tick(3_600_000); state.sweepExpiredLeases(); state.sweepIdleSessions();
  assert.equal(session.state, 'detached');
});

test('pending requests, provider admission waits and configuration prevent idle detach', t => {
  const { state, session } = fixture(t);
  t.mock.timers.tick(600_001);
  state.pendingRequests.set('pending', { sessionId: session.sessionId });
  state.sweepIdleSessions(); assert.equal(session.state, 'attached'); state.pendingRequests.clear();
  session.activeCommands = 1; state.sweepIdleSessions(); assert.equal(session.state, 'attached'); session.activeCommands = 0;
  session.configurationToken = Symbol(); state.sweepIdleSessions(); assert.equal(session.state, 'attached'); session.configurationToken = null;
  session.sequenceActive = true; state.sweepIdleSessions(); assert.equal(session.state, 'attached'); session.sequenceActive = false;
  state.sweepIdleSessions(); assert.equal(session.state, 'detached');
});

test('broker-owned automation lifecycle is exempt from client idle and heartbeat policy', t => {
  const { state } = fixture(t);
  const session = state.createSession({ socket: null });
  t.mock.timers.tick(600_001); state.sweepStaleSessions(false); state.sweepIdleSessions();
  assert.equal(state.getSession(session.sessionId), session); assert.equal(session.state, 'attached');
});
