// Live capability exercise against the apple.com tab, via the broker.
// Sequence: scan → hover nav → open search overlay → type → read back →
// Escape (with close-button fallback) → scroll down/up → final snapshot.
// Everything is reversible; nothing is submitted.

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
  const requestId = `a-${crypto.randomBytes(4).toString('hex')}`;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(requestId); reject(new Error(`timeout on ${message.action || message.type}`)); }, timeoutMs);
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
  ws.send(JSON.stringify({ type: 'HELLO', version: 1, token: hs.token, clientInfo: { name: 'apple-drive' } }));
});

function step(name, detail) {
  console.log(`\n▸ ${name}${detail ? ` — ${detail}` : ''}`);
}

async function run() {
  // Locate the apple.com tab explicitly so tab focus doesn't matter.
  const tabsRes = await call({ type: 'COMMAND', action: 'list_tabs' });
  const apple = (tabsRes.tabs || []).find((t) => (t.url || '').includes('apple.com'));
  if (!apple) {
    console.error('No apple.com tab found. Open apple.com and rerun.');
    process.exit(1);
  }
  const tabId = apple.tabId;
  console.log(`target tab ${tabId}: ${apple.url}`);

  step('SCAN', 'shadow-DOM-aware element scan');
  const scan = await call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId } });
  if (!scan.success) throw new Error(`scan failed: ${scan.error}`);
  console.log(`  ${scan.elementCount} interactive elements, actionability=${scan.actionability?.domActionability}, shadowRoots=${scan.actionability?.shadowRootCount}`);

  const findEl = (els, re) => els.find((e) => re.test(`${e.label} ${e.name || ''} ${e.id}`));
  const macLink = findEl(scan.elements, /^mac$/i) || scan.elements.find((e) => /\bmac\b/i.test(e.label) && e.tag === 'a');
  const searchBtn = scan.elements.find((e) => /search/i.test(e.label) && e.tag === 'a');

  // The search overlay toggles on click. Only click if no search input is
  // already visible (a previous run may have left the overlay open).
  const inputAlreadyOpen = scan.elements.find((e) => e.tag === 'input' && /search/i.test(e.label));
  if (inputAlreadyOpen) {
    step('CLICK', 'skipped — search overlay already open');
  } else {
    if (!searchBtn) throw new Error('No search control found in scan');
    step('CLICK', `search control "${searchBtn.label}" (${searchBtn.id})`);
    const click = await call({ type: 'COMMAND', action: 'click_element', args: { tabId, id: searchBtn.id } });
    console.log(`  success=${click.success} label="${click.label}"`);
    await sleep(900); // let the overlay's open animation finish so the input passes visibility checks
  }

  step('RESCAN', 'find the search input');
  let input = null;
  for (let attempt = 0; attempt < 3 && !input; attempt += 1) {
    const scan2 = await call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId } });
    input = scan2.elements.find((e) => e.tag === 'input' && (/search/i.test(e.label) || e.type === 'search' || e.type === 'text'));
    if (!input) await sleep(700);
  }
  if (!input) throw new Error('search input not found after opening overlay');
  console.log(`  input id=${input.id} label="${input.label}"`);

  step('TYPE', '"MacBook Air" into the search field');
  const typed = await call({ type: 'COMMAND', action: 'type_text', args: { tabId, id: input.id, text: 'MacBook Air' } });
  console.log(`  success=${typed.success} value="${typed.value}"`);
  await sleep(900);

  step('READ_VALUE', 'read it back');
  const readback = await call({ type: 'COMMAND', action: 'read_field_value', args: { tabId, id: input.id } });
  console.log(`  value="${readback.value}"`);

  step('KEY', 'Escape to close the overlay (synthetic — may be ignored)');
  const esc = await call({ type: 'COMMAND', action: 'press_key', args: { tabId, key: 'Escape' } });
  console.log(`  dispatched to <${esc.target}>`);
  await sleep(700);

  // Fallback: if the overlay is still open, click its Close button.
  const scan3 = await call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId } });
  const stillOpen = scan3.elements.some((e) => e.tag === 'input' && /search/i.test(`${e.label} ${e.type}`));
  if (stillOpen) {
    const closeBtn = scan3.elements.find((e) => /close/i.test(e.label));
    if (closeBtn) {
      step('CLICK', `fallback close button "${closeBtn.label}"`);
      const c = await call({ type: 'COMMAND', action: 'click_element', args: { tabId, id: closeBtn.id } });
      console.log(`  success=${c.success}`);
    } else {
      console.log('  overlay still open, no close button found — leaving as-is');
    }
  } else {
    console.log('  overlay closed by Escape');
  }
  await sleep(500);

  if (macLink) {
    step('HOVER', `nav item "${macLink.label}" (${macLink.id})`);
    const hover = await call({ type: 'COMMAND', action: 'hover_element', args: { tabId, id: macLink.id } });
    console.log(`  success=${hover.success} tag=${hover.tag}`);
    await sleep(900);
  }

  step('SCROLL', 'down 600px (smooth), then back to top');
  const down = await call({ type: 'COMMAND', action: 'scroll_page', args: { tabId, deltaY: 600, behavior: 'smooth' } });
  await sleep(1200);
  const up = await call({ type: 'COMMAND', action: 'scroll_page', args: { tabId, toY: 0, behavior: 'smooth' } });
  await sleep(900);
  console.log(`  down ok=${down.success}, restore ok=${up.success}`);

  step('SNAPSHOT', 'final state');
  const snap = await call({ type: 'COMMAND', action: 'get_page_snapshot', args: { tabId } });
  console.log(`  url=${snap.url}`);
  console.log(`  scroll y=${snap.scroll?.y}, readyState=${snap.readyState}`);

  ws.send(JSON.stringify({ type: 'BYE' }));
  console.log('\n✔ apple.com drive complete');
  process.exit(0);
}
