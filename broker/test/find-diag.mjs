// Diagnose find_elements against the leftover example.com tab.
import { WebSocket } from 'ws';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { handshakePath } from '../src/handshake.js';

const hs = JSON.parse(fs.readFileSync(handshakePath(), 'utf8'));
const ws = new WebSocket(hs.clientEndpoint);
const pending = new Map();
function call(message, timeoutMs = 20000) {
  const requestId = `f-${crypto.randomBytes(4).toString('hex')}`;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(requestId); reject(new Error('timeout')); }, timeoutMs);
    pending.set(requestId, (m) => { clearTimeout(t); resolve(m.payload); });
    ws.send(JSON.stringify({ ...message, requestId }));
  });
}
ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.requestId && pending.has(msg.requestId)) { const fn = pending.get(msg.requestId); pending.delete(msg.requestId); fn(msg); }
  else if (msg.type === 'WELCOME') run().catch((e) => { console.error('fail', e); process.exit(1); });
});
ws.on('open', () => ws.send(JSON.stringify({ type: 'HELLO', version: 1, token: hs.token, clientInfo: { name: 'find-diag' } })));

async function run() {
  const tabs = await call({ type: 'COMMAND', action: 'list_tabs' });
  const ex = (tabs.tabs || []).find((t) => (t.url || '').includes('example.com'));
  if (!ex) { console.log('no example.com tab; tabs:', tabs.tabs?.map((t) => t.url)); process.exit(1); }
  console.log('tab', ex.tabId, ex.url);

  const scan = await call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId: ex.tabId } });
  console.log('SCAN:', JSON.stringify({ success: scan.success, count: scan.elementCount, elements: scan.elements }, null, 2).slice(0, 800));

  for (const q of ['information', 'more information', 'More']) {
    const f = await call({ type: 'COMMAND', action: 'find_elements', args: { tabId: ex.tabId, query: q } });
    console.log(`FIND "${q}":`, JSON.stringify(f).slice(0, 500));
  }
  ws.send(JSON.stringify({ type: 'BYE' }));
  process.exit(0);
}
