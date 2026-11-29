// Close specific agent-created tabs by id: node close-tabs.mjs <tabId...>
import { WebSocket } from 'ws';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { handshakePath } from '../src/handshake.js';

const ids = process.argv.slice(2).map(Number).filter((n) => Number.isInteger(n) && n > 0);
if (!ids.length) { console.error('usage: close-tabs.mjs <tabId...>'); process.exit(1); }

const hs = JSON.parse(fs.readFileSync(handshakePath(), 'utf8'));
const ws = new WebSocket(hs.clientEndpoint);
const pending = new Map();
function call(message) {
  const requestId = `x-${crypto.randomBytes(4).toString('hex')}`;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(requestId); reject(new Error('timeout')); }, 10000);
    pending.set(requestId, (m) => { clearTimeout(t); resolve(m.payload); });
    ws.send(JSON.stringify({ ...message, requestId }));
  });
}
ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.requestId && pending.has(msg.requestId)) { const fn = pending.get(msg.requestId); pending.delete(msg.requestId); fn(msg); }
  else if (msg.type === 'WELCOME') {
    (async () => {
      for (const id of ids) {
        try {
          const r = await call({ type: 'COMMAND', action: 'close_tab', args: { tabId: id } });
          console.log(`tab ${id}: ${r.success ? 'closed' : `refused (${r.code})`}`);
        } catch (e) { console.log(`tab ${id}: ${e.message}`); }
      }
      process.exit(0);
    })();
  }
});
ws.on('open', () => ws.send(JSON.stringify({ type: 'HELLO', version: 1, token: hs.token, clientInfo: { name: 'close-tabs' } })));
