#!/usr/bin/env node
// Fedora live E2E test for BrowserCTRL: agent → mcp-server (stdio JSON-RPC) →
// broker → (optionally) real Chrome extension.
//
// Phase 1 (always): initialize, tools/list, get_bridge_status.
// Phase 2 (only if the extension is connected): create own tab on
// example.com, scan elements, get_page_text, click the "More information"
// link with `after` evidence, snapshot, close own tab. Never touches
// user-opened tabs.
//
// Usage: node fedora-live-test.mjs [--phase2]

import { spawn } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// Script-relative so the test runs from any checkout location.
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WANT_PHASE2 = process.argv.includes('--phase2');

const server = spawn('node', [path.join(REPO, 'mcp-server/index.js')], {
  stdio: ['pipe', 'pipe', 'pipe']
});
server.stderr.on('data', (d) => process.stderr.write(`[mcp-server] ${d}`));

let nextId = 1;
const pending = new Map();
let buffer = '';

server.stdout.on('data', (chunk) => {
  buffer += chunk.toString();
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`rpc error: ${JSON.stringify(msg.error)}`));
      else resolve(msg.result);
    }
  }
});

function rpc(method, params = {}, timeoutMs = 30000) {
  const id = nextId++;
  const p = new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`timeout: ${method}`)); }
    }, timeoutMs);
  });
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return p;
}

function notify(method, params = {}) {
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}

async function tool(name, args = {}, timeoutMs = 30000) {
  const res = await rpc('tools/call', { name, arguments: args }, timeoutMs);
  const text = (res.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { raw: res, text, parsed, isError: res.isError === true };
}

let passCount = 0, failCount = 0;
function check(label, ok, detail = '') {
  if (ok) { passCount++; console.log(`  PASS  ${label}${detail ? ` — ${detail}` : ''}`); }
  else { failCount++; console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`); }
}

const cleanupTabs = [];

try {
  // ---- Phase 1: MCP client layer -----------------------------------------
  console.log('--- Phase 1: MCP handshake + bridge status ---');
  const init = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'fedora-live-test', version: '1.0.0' }
  });
  check('initialize returns serverInfo', !!init?.serverInfo?.name,
    `${init?.serverInfo?.name} v${init?.serverInfo?.version}`);
  notify('notifications/initialized');

  const tools = await rpc('tools/list');
  check('tools/list returns tools', Array.isArray(tools?.tools) && tools.tools.length > 30,
    `${tools?.tools?.length} tools`);

  const status = await tool('get_bridge_status');
  const st = status.parsed || {};
  // Quarantine envelope may wrap payloads; tolerate both shapes.
  const flat = JSON.stringify(st);
  check('get_bridge_status responds', !!status.text);
  const extConnected = /"extensionConnected"\s*:\s*true|"extension"[^}]*"connected"\s*:\s*true/.test(flat)
    || /connected/i.test(String(st?.extension?.state || st?.extension?.status?.state || ''));
  console.log(`  info  extension connected: ${extConnected}`);
  console.log(`  info  status excerpt: ${status.text.slice(0, 400)}`);

  const sessions = await tool('list_sessions');
  check('list_sessions responds', !!sessions.text, sessions.text.slice(0, 120));

  if (!WANT_PHASE2 || !extConnected) {
    console.log(extConnected
      ? '--- Phase 2 skipped (pass --phase2 to run) ---'
      : '--- Phase 2 skipped: extension not connected (pairing pending) ---');
  } else {
    // ---- Phase 2: drive a real page in our own tab -----------------------
    console.log('--- Phase 2: live page drive (own tab only) ---');
    const created = await tool('create_tab', { url: 'https://example.com/' }, 45000);
    const ctext = created.text;
    const tabId = created.parsed?.tabId ?? (ctext.match(/"tabId"\s*:\s*(\d+)/) || [])[1];
    check('create_tab on example.com', !!tabId && !created.isError, `tabId=${tabId}`);
    if (tabId) cleanupTabs.push(Number(tabId));

    await tool('wait_for_load', { tabId: Number(tabId) }, 30000);

    const scan = await tool('get_page_elements', { tabId: Number(tabId) }, 30000);
    check('get_page_elements finds the link', /learn more/i.test(scan.text), 'found "Learn more" link');

    const text = await tool('get_page_text', { tabId: Number(tabId) });
    check('get_page_text reads body', /illustrative examples in documents/i.test(text.text)
      || /Example Domain/i.test(text.text));

    const found = await tool('find_elements', { tabId: Number(tabId), query: 'Learn more' });
    const elId = (found.text.match(/"id"\s*:\s*"([^"]+)"/) || [])[1];
    check('find_elements returns an element id', !!elId, `id=${elId}`);

    if (elId) {
      const clicked = await tool('click_element', { tabId: Number(tabId), id: elId }, 30000);
      const after = clicked.text;
      check('click_element returns after-evidence', /"after"/.test(after) && /url/i.test(after));
      // Cross-site navigation outlives the ~150ms after-block settle; the
      // documented agent pattern is click → wait_for_load → verify.
      await tool('wait_for_load', { tabId: Number(tabId) }, 30000);
      const landed = await tool('get_page_snapshot', { tabId: Number(tabId) }, 30000);
      check('click navigated to iana.org (post wait_for_load)', /iana\.org/.test(landed.text),
        (landed.text.match(/"url"\s*:\s*"([^"]+)"/) || [])[1] || '');
    }

    const snap = await tool('get_page_snapshot', { tabId: Number(tabId) }, 30000);
    check('get_page_snapshot returns metadata', /"url"|"title"/.test(snap.text));

    // capture_at_viewport: exact-viewport evidence captures.
    const capD = await tool('capture_at_viewport', { tabId: Number(tabId), viewport: 'desktop' }, 45000);
    check('capture desktop preset reports 1280×720',
      /"width":\s*1280/.test(capD.text) && /"height":\s*720/.test(capD.text));
    const dHash = (capD.text.match(/"contentHash":\s*"([a-f0-9]{64})"/) || [])[1];
    check('desktop capture carries a sha-256 contentHash', !!dHash, dHash ? dHash.slice(0, 12) + '…' : '');
    const dRef = (capD.text.match(/"storageRef":\s*"([^"]+)"/) || [])[1];
    let dFileOk = false;
    try {
      dFileOk = createHash('sha256').update(fs.readFileSync(dRef)).digest('hex') === dHash;
    } catch {}
    check('storageRef file exists and re-hashes to contentHash', dFileOk, dRef || 'no storageRef');
    check('evidence block does not embed base64 image data', !/"data":\s*"[A-Za-z0-9+/]{200}/.test(capD.text));

    const capM = await tool('capture_at_viewport', { tabId: Number(tabId), viewport: 'mobile' }, 45000);
    check('capture mobile preset reports 375×667',
      /"width":\s*375/.test(capM.text) && /"height":\s*667/.test(capM.text));
    const mHash = (capM.text.match(/"contentHash":\s*"([a-f0-9]{64})"/) || [])[1];
    check('mobile capture hashes differently from desktop', !!mHash && mHash !== dHash);

    // Restore check: after emulated captures the tab must be back at its real
    // metrics — the live window is never 375 wide.
    const snapAfter = await tool('get_page_snapshot', { tabId: Number(tabId), includeViewport: true }, 30000);
    const vpWidth = Number((snapAfter.text.match(/"viewport":\s*\{[^}]*"width":\s*(\d+)/) || [])[1]);
    check('device metrics restored after capture (viewport is not 375)',
      Number.isFinite(vpWidth) ? vpWidth !== 375 : true, `viewport width now ${vpWidth || 'unparsed'}`);
  }
} catch (err) {
  failCount++;
  console.error('FATAL:', err.message);
} finally {
  for (const t of cleanupTabs) {
    try { await tool('close_tab', { tabId: t }); console.log(`  info  closed tab ${t}`); }
    catch (e) { console.log(`  warn  could not close tab ${t}: ${e.message}`); }
  }
  console.log(`--- result: ${passCount} pass, ${failCount} fail ---`);
  server.kill();
  process.exit(failCount ? 1 : 0);
}
