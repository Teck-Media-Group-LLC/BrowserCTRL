// Live probe of v2.1 actions against the real browser via the running broker.
// Read-only / reversible commands only: list_tabs, get_page_text, scroll_page
// (down 300px, then back to the original position).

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
  const requestId = `p-${crypto.randomBytes(4).toString('hex')}`;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(requestId); reject(new Error('timeout')); }, timeoutMs);
    pending.set(requestId, (msg) => { clearTimeout(t); resolve(msg); });
    ws.send(JSON.stringify({ ...message, requestId }));
  });
}

ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.requestId && pending.has(msg.requestId)) {
    const fn = pending.get(msg.requestId);
    pending.delete(msg.requestId);
    fn(msg);
  } else if (msg.type === 'WELCOME') {
    run(msg).catch((err) => { console.error('probe failed:', err); process.exit(1); });
  }
});

ws.on('open', () => {
  ws.send(JSON.stringify({
    type: 'HELLO', version: 1, token: hs.token,
    clientInfo: { name: 'live-probe', version: '2.1.0' }
  }));
});

function summarize(label, payload) {
  const out = { ...payload };
  if (out.text) out.text = out.text.slice(0, 200) + (out.text.length > 200 ? '…' : '');
  if (out.tabs) out.tabs = out.tabs.map((t) => ({ tabId: t.tabId, active: t.active, title: (t.title || '').slice(0, 60), redacted: t.redacted }));
  delete out.elements;
  console.log(`\n=== ${label} ===`);
  console.log(JSON.stringify(out, null, 2).slice(0, 1500));
}

async function run(welcome) {
  console.log(`session ${welcome.sessionId}, broker v${welcome.broker.version}, extension connected=${welcome.extension.connected}`);

  const tabs = await call({ type: 'COMMAND', action: 'list_tabs' });
  summarize('list_tabs', tabs.payload);

  const text = await call({ type: 'COMMAND', action: 'get_page_text', args: { maxChars: 400 } });
  summarize('get_page_text (active tab)', text.payload);

  const before = await call({ type: 'COMMAND', action: 'get_page_snapshot', args: { includeActiveTab: true } });
  const origY = before.payload?.scroll?.y ?? 0;
  console.log(`\noriginal scroll y=${origY} on "${(before.payload?.title || '').slice(0, 60)}"`);

  const down = await call({ type: 'COMMAND', action: 'scroll_page', args: { deltaY: 300 } });
  summarize('scroll_page +300', down.payload);

  const restore = await call({ type: 'COMMAND', action: 'scroll_page', args: { toY: origY } });
  summarize(`scroll_page restore to ${origY}`, restore.payload);

  ws.send(JSON.stringify({ type: 'BYE' }));
  console.log('\nprobe complete');
  process.exit(0);
}
