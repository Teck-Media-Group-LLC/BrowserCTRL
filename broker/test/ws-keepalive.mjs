// Offline keepalive test: in-memory authenticated extension endpoint, no ports.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { attachExtensionServer } from '../src/extensionLink.js';
import { BrokerState } from '../src/state.js';
const state = new BrokerState({ version: 'test', startedAt: Date.now(), host: '127.0.0.1', extensionPort: 0, clientPort: 0 });
const wss = new EventEmitter();
const ws = new EventEmitter();
const sent = [];
ws.readyState = 1;
ws.send = raw => sent.push(JSON.parse(raw));
ws.close = () => ws.emit('close', 1000, 'test completed');
attachExtensionServer(wss, state, { extensionToken: 'fixture-token' });
wss.emit('connection', ws, { headers: {}, socket: { remoteAddress: 'fixture', remotePort: 0 } });
const receive = message => ws.emit('message', Buffer.from(JSON.stringify(message)));
receive({ type: 'CLIENT_HELLO', pairingToken: 'fixture-token', clientId: 'offline-keepalive' });
assert.equal(state.extensionSocket, ws);
for (let i = 0; i < 3; i++) {
  receive({ type: 'PING', ts: i });
  assert.equal(sent.at(-1).type, 'PONG');
  assert.ok(Number.isFinite(sent.at(-1).ts));
  receive({ type: 'EXTENSION_STATUS', status: { state: 'ONLINE', reason: 'heartbeat', ts: Date.now() } });
  assert.equal(state.isExtensionHeartbeatFresh(), true);
}
ws.close();
assert.equal(state.extensionSocket, null);
console.log('ws-keepalive: PASS (offline, no listening or live ports)');
