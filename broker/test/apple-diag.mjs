// Diagnostic: click the search control, then dump every scanned element and
// probe the DOM state of the search input directly via wait/read.

import { WebSocket } from 'ws';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { handshakePath } from '../src/handshake.js';

const hs = JSON.parse(fs.readFileSync(handshakePath(), 'utf8'));
const ws = new WebSocket(hs.clientEndpoint);
const pending = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function call(message, timeoutMs = 25000) {
  const requestId = `d-${crypto.randomBytes(4).toString('hex')}`;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(requestId); reject(new Error('timeout')); }, timeoutMs);
    pending.set(requestId, (msg) => { clearTimeout(t); resolve(msg.payload); });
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
    run().catch((err) => { console.error('FAILED:', err.message); process.exit(1); });
  }
});

ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'HELLO', version: 1, token: hs.token, clientInfo: { name: 'apple-diag' } }));
});

async function run() {
  const tabsRes = await call({ type: 'COMMAND', action: 'list_tabs' });
  const apple = (tabsRes.tabs || []).find((t) => (t.url || '').includes('apple.com'));
  if (!apple) { console.error('no apple tab'); process.exit(1); }
  const tabId = apple.tabId;
  console.log(`tab ${tabId}: ${apple.url}`);

  const scan = await call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId } });
  const searchBtn = scan.elements.find((e) => /search/i.test(e.label));
  console.log(`search control: ${searchBtn?.id} "${searchBtn?.label}" tag=${searchBtn?.tag}`);

  const click = await call({ type: 'COMMAND', action: 'click_element', args: { tabId, id: searchBtn.id } });
  console.log(`click success=${click.success}`);
  await sleep(1500);

  const scan2 = await call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId } });
  console.log(`\nelements after click (${scan2.elementCount}):`);
  for (const e of scan2.elements) {
    console.log(`  ${e.tag}${e.type ? `[${e.type}]` : ''} "${(e.label || '').slice(0, 50)}" geo=${JSON.stringify(e.geometry)}`);
  }

  // Direct DOM probe of the known input id, regardless of visibility.
  const wait = await call({ type: 'COMMAND', action: 'wait_for_selector', args: { tabId, selector: '#globalnav-searchfield-input', timeoutMs: 1500 } });
  console.log(`\n#globalnav-searchfield-input in DOM: ${wait.found}`);

  const text = await call({ type: 'COMMAND', action: 'get_page_text', args: { tabId, selector: '#globalnav', maxChars: 600 } });
  console.log(`\n#globalnav text: ${JSON.stringify((text.text || text.error || '').slice(0, 400))}`);

  ws.send(JSON.stringify({ type: 'BYE' }));
  process.exit(0);
}
