import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BrokerClient } from '../src/brokerClient.js';

class Socket extends EventEmitter {
  static instances = [];
  readyState = 0;
  constructor() { super(); Socket.instances.push(this); }
  send(raw) { this.sent = JSON.parse(raw); }
  open() { this.readyState = 1; this.emit('open'); }
  close() { this.readyState = 3; this.emit('close', 1000); }
  welcome(id) { this.emit('message', JSON.stringify({ type: 'WELCOME', sessionId: id, broker: { version: '2.test' } })); }
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const fixture = () => new BrokerClient({ transport: Socket, ensureBroker: async () => ({ clientEndpoint: 'ws://fake.invalid', token: 'fixture' }) });

test('real _connect accepts cold startup after five seconds and isolates obsolete sockets', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const client = fixture();
  try {
    const connecting = client._connect(); await flush();
    const first = Socket.instances.at(-1); first.open(); await flush();
    t.mock.timers.tick(6000); await flush(); first.welcome('first');
    await connecting;
    assert.equal(client.sessionId, 'first');
    assert.ok(client._keepalive);
    assert.equal(client._helloResolve, null); assert.equal(client._helloReject, null);
    first.close();
    const reconnect = client.connect(); await flush();
    const second = Socket.instances.at(-1); second.open(); await flush(); second.welcome('second'); await reconnect;
    first.welcome('obsolete'); first.emit('message', JSON.stringify({ type: 'STATUS', payload: { providerId: 'obsolete' } })); first.emit('close', 4008);
    assert.equal(client.socket, second); assert.equal(client.sessionId, 'second');
    assert.notEqual(client.welcomePayload.providerId, 'obsolete'); assert.equal(client.idleExpired, false);
  } finally { await client.close(); }
});

for (const failure of ['deadline', 'auth', 'error', 'close', 'send']) {
  test(`real _connect cleans up ${failure} failure`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const client = fixture();
    const connecting = client._connect();
    const rejected = assert.rejects(connecting);
    await flush(); const ws = Socket.instances.at(-1);
    if (failure === 'send') ws.send = () => { throw new Error('send failed'); };
    ws.open(); await flush();
    if (failure === 'deadline') t.mock.timers.tick(35_000);
    if (failure === 'auth') ws.emit('message', JSON.stringify({ type: 'AUTH_ERROR', code: 'DENIED', message: 'fixture' }));
    if (failure === 'error') ws.emit('error', new Error('fixture'));
    if (failure === 'close') ws.close();
    await rejected;
    assert.equal(ws.readyState, 3); assert.equal(client.socket, null);
    assert.equal(client._helloResolve, null); assert.equal(client._helloReject, null);
    ws.welcome('late'); assert.equal(client.sessionId, null); assert.equal(client._keepalive, undefined);
    await client.close();
  });
}
