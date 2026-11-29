// Multi-page, multi-tab live exercise of BrowserCTRL v2.3/2.4.
// Opens its own tabs (never touches user tabs), drives three sites with the
// persistent cursor visible, exercises the new agent-ergonomics actions, and
// cleans up after itself.
//
//   T1: example.com     — create_tab, wait_for_load, find, inspect, click link
//                          → iana.org, wait_for_load, get_page_text, console
//   T2: wikipedia.org   — create_tab, find search input, type, Enter (form
//                          submit fallback), wait, read article text, highlight
//   tabs               — activate_tab back and forth, list_tabs, close both
//   leases             — verified before close and after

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
let failures = 0;

function call(message, timeoutMs = 40000) {
  const requestId = `m-${crypto.randomBytes(4).toString('hex')}`;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(requestId); reject(new Error(`timeout on ${message.action || message.type}`)); }, timeoutMs);
    pending.set(requestId, (msg) => { clearTimeout(t); resolve(msg.payload); });
    ws.send(JSON.stringify({ ...message, requestId }));
  });
}
const cmd = (action, args = {}) => call({ type: 'COMMAND', action, args });

function check(label, cond, extra = '') {
  if (cond) console.log(`  ✓ ${label}${extra ? ` — ${extra}` : ''}`);
  else { failures += 1; console.log(`  ✗ ${label}${extra ? ` — ${extra}` : ''}`); }
}

ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.requestId && pending.has(msg.requestId)) {
    const fn = pending.get(msg.requestId);
    pending.delete(msg.requestId);
    fn(msg);
  } else if (msg.type === 'WELCOME') {
    run().catch((err) => { console.error('DRIVE FAILED:', err.message); process.exit(1); });
  }
});
ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'HELLO', version: 1, token: hs.token, clientInfo: { name: 'multi-page-drive' } }));
});

async function run() {
  console.log('— T1: example.com —');
  const t1 = await cmd('create_tab', { url: 'https://example.com' });
  check('create_tab', t1.success === true, `tabId=${t1.tabId}`);
  const T1 = t1.tabId;

  const load1 = await cmd('wait_for_load', { tabId: T1 });
  check('wait_for_load', load1.success === true, `${load1.waitedMs}ms, ${load1.url}`);

  const find1 = await cmd('find_elements', { tabId: T1, query: 'learn more|more information' });
  check('find_elements', find1.success === true && find1.elements?.length > 0,
    `${find1.totalMatches} matches, top: "${find1.elements?.[0]?.label}" score=${find1.elements?.[0]?.matchScore}`);
  const link = find1.elements[0];

  const inspect = await cmd('inspect_element', { tabId: T1, id: link.id });
  check('inspect_element', inspect.success === true && inspect.tag === 'a',
    `href=${inspect.attributes?.href}`);

  const hl = await cmd('highlight_element', { tabId: T1, id: link.id, note: 'clicking this next' });
  check('highlight_element', hl.success === true);
  await sleep(1200);

  const click1 = await cmd('click_element', { tabId: T1, id: link.id });
  check('click_element → navigate', click1.success === true);

  const load2 = await cmd('wait_for_load', { tabId: T1, timeoutMs: 15000 });
  check('wait_for_load after click', load2.success === true, load2.url);
  check('landed on iana.org', /iana\.org/.test(load2.url || ''));

  const text1 = await cmd('get_page_text', { tabId: T1, maxChars: 300 });
  check('get_page_text', text1.success === true, JSON.stringify((text1.text || '').slice(0, 80)));

  const logs1 = await cmd('read_console', { tabId: T1 });
  check('read_console', logs1.success === true,
    logs1.supported ? `${logs1.totalCaptured} entries captured` : 'buffer not present (page loaded pre-reload — acceptable)');

  console.log('\n— T2: wikipedia.org —');
  const t2 = await cmd('create_tab', { url: 'https://en.wikipedia.org/wiki/Main_Page' });
  check('create_tab', t2.success === true, `tabId=${t2.tabId}`);
  const T2 = t2.tabId;
  const load3 = await cmd('wait_for_load', { tabId: T2, timeoutMs: 20000 });
  check('wait_for_load', load3.success === true, `${load3.waitedMs}ms`);

  const findSearch = await cmd('find_elements', { tabId: T2, query: 'search' });
  const searchInput = (findSearch.elements || []).find((e) => e.tag === 'input');
  check('find_elements (search input)', !!searchInput, `id=${searchInput?.id} "${searchInput?.label}"`);

  const typed = await cmd('type_text', { tabId: T2, id: searchInput.id, text: 'Claude (language model)' });
  check('type_text', typed.success === true);

  const enter = await cmd('press_key', { tabId: T2, id: searchInput.id, key: 'Enter' });
  check('press_key Enter', enter.success === true, `formSubmitted=${enter.formSubmitted}`);

  const load4 = await cmd('wait_for_load', { tabId: T2, timeoutMs: 20000 });
  check('wait_for_load after Enter', load4.success === true, load4.url);

  const text2 = await cmd('get_page_text', { tabId: T2, maxChars: 400 });
  check('article text mentions Claude', /claude/i.test(text2.text || ''), JSON.stringify((text2.text || '').slice(0, 80)));

  console.log('\n— tab management —');
  const act1 = await cmd('activate_tab', { tabId: T1 });
  check('activate_tab T1', act1.success === true);
  await sleep(800);
  const act2 = await cmd('activate_tab', { tabId: T2 });
  check('activate_tab T2', act2.success === true);

  const tabs = await cmd('list_tabs', {});
  const ours = (tabs.tabs || []).filter((t) => t.tabId === T1 || t.tabId === T2);
  check('list_tabs sees both our tabs', ours.length === 2);

  const status = await call({ type: 'STATUS_REQUEST' });
  const ourLeases = (status.leases || []).filter((l) => l.tabId === T1 || l.tabId === T2);
  check('created tabs are leased to us', ourLeases.length >= 1, `${ourLeases.length} lease(s)`);

  await sleep(600);
  const close1 = await cmd('close_tab', { tabId: T1 });
  check('close_tab T1 (agent-created, no confirm needed)', close1.success === true);
  const close2 = await cmd('close_tab', { tabId: T2 });
  check('close_tab T2', close2.success === true);

  const statusAfter = await call({ type: 'STATUS_REQUEST' });
  const leasesAfter = (statusAfter.leases || []).filter((l) => l.tabId === T1 || l.tabId === T2);
  check('leases released after close', leasesAfter.length === 0);

  ws.send(JSON.stringify({ type: 'BYE' }));
  console.log(`\n${failures === 0 ? '✔ multi-page drive complete — all checks passed' : `✗ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}
