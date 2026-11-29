// Offline only: in-memory BrokerState, no sockets, ports, browsers or live broker.
// get_bridge_status must not show one session another session's label, purpose,
// client info or config (they can name a customer or a task).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BrokerState } from '../src/state.js';

class Socket extends EventEmitter { readyState = 1; sent = []; send(raw) { this.sent.push(raw); } close() { this.readyState = 3; } }
const state = new BrokerState({ version: 'test' });
const mine = state.createSession({ clientInfo: { name: 'agent-a' }, config: { label: 'Import for Turquoise Rocket', purpose: 'read customer thread' }, socket: new Socket() });
const other = state.createSession({ clientInfo: { name: 'agent-b' }, config: { label: 'Refund for Jane Doe', purpose: 'customer billing', agentId: 'b' }, socket: new Socket() });
const status = state.getBridgeStatus(mine, 'real');
const self = status.sessions.find(s => s.sessionId === mine.sessionId);
const peer = status.sessions.find(s => s.sessionId === other.sessionId);
assert.equal(self.label, 'Import for Turquoise Rocket', 'own summary stays complete');
assert.ok(peer, 'other sessions stay visible so agents can avoid conflicts');
assert.equal(peer.otherSession, true);
for (const key of ['label', 'purpose', 'clientInfo', 'config', 'agentId']) assert.equal(peer[key], undefined, key + ' must not leak');
assert.equal(JSON.stringify(status).includes('Jane Doe'), false);
assert.equal(JSON.stringify(status).includes('customer billing'), false);
const operator = state.getBridgeStatus(null, 'real');
assert.equal(operator.sessions.find(s => s.sessionId === other.sessionId).label, 'Refund for Jane Doe', 'unscoped (operator) status unchanged');
state.failAllPending?.('test done');
console.log('PASS status privacy: other sessions are reduced to conflict-avoidance fields');
