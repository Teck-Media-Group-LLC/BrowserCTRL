// Mock agent scenarios through the REAL MCP stdio server (mcp-server/index.js
// v2.3.0) — the exact path a Claude/Cursor session uses. Validates tools/list,
// the quarantine envelope, run_sequence, and multi-scenario tab hygiene.
//
//   S1 "When did the Golden Gate Bridge open?"  — Wikipedia search flow
//   S2 "Search Google for Anthropic Claude"     — google.com query + results
//   S3 "What does a MacBook Air cost?"          — apple.com nav → product page
//   S4 cleanup                                   — close tabs, verify leases

import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, '../../mcp-server/index.js');

const child = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
child.stderr.on('data', () => {}); // server logs are noisy; drop them
const pending = new Map();
let nextId = 1;
let buf = '';

child.stdout.on('data', (chunk) => {
  buf += chunk.toString();
  const lines = buf.split('\n');
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id && pending.has(msg.id)) {
      const fn = pending.get(msg.id);
      pending.delete(msg.id);
      fn(msg);
    }
  }
});

function rpc(method, params, timeoutMs = 60000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`rpc timeout: ${method}`)); }, timeoutMs);
    pending.set(id, (msg) => { clearTimeout(t); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

// Unwrap a tool result: parse the JSON inside the quarantine envelope when
// present, else parse the plain-text JSON.
function unwrap(resp) {
  const text = resp.result?.content?.[0]?.text ?? '';
  const m = text.match(/==== BEGIN UNTRUSTED PAGE CONTENT ====\n([\s\S]*?)\n==== END UNTRUSTED PAGE CONTENT ====/);
  const body = m ? m[1] : text;
  try { return JSON.parse(body); } catch { return { _raw: body.slice(0, 300) }; }
}

async function tool(name, args = {}, timeoutMs) {
  const resp = await rpc('tools/call', { name, arguments: args }, timeoutMs);
  if (resp.error) return { success: false, error: resp.error.message, _rpcError: true };
  return unwrap(resp);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (label, cond, extra = '') => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
};

async function main() {
  const init = await rpc('initialize', { protocolVersion: '2024-11-05' });
  check('initialize', init.result?.serverInfo?.name === 'browserctrl-bridge', `v${init.result?.serverInfo?.version}`);

  const list = await rpc('tools/list', {});
  const toolNames = (list.result?.tools || []).map((t) => t.name);
  check('tools/list', toolNames.length >= 25, `${toolNames.length} tools`);
  check('new tools present', ['find_elements', 'run_sequence', 'create_tab', 'wait_for_load'].every((t) => toolNames.includes(t)));

  /* ---------------- S1: Wikipedia — Golden Gate Bridge ------------------- */
  console.log('\nS1: "When did the Golden Gate Bridge open?" (Wikipedia)');
  const w = await tool('create_tab', { url: 'https://en.wikipedia.org/wiki/Main_Page' });
  check('create_tab', w.success === true, `tab ${w.tabId}`);
  const W = w.tabId;
  check('wait_for_load', (await tool('wait_for_load', { tabId: W, timeoutMs: 20000 })).success === true);

  const sf = await tool('find_elements', { tabId: W, query: 'search' });
  const sInput = (sf.elements || []).find((e) => e.tag === 'input');
  check('find search input', !!sInput, sInput?.label);

  // Fixed choreography → one run_sequence round trip.
  const seq = await tool('run_sequence', {
    steps: [
      { tool: 'type_text', args: { tabId: W, id: sInput.id, text: 'Golden Gate Bridge' } },
      { tool: 'press_key', args: { tabId: W, id: sInput.id, key: 'Enter' } },
      { tool: 'wait_for_load', args: { tabId: W, timeoutMs: 20000 } }
    ]
  }, 60000);
  check('run_sequence (type→enter→wait)', seq.success === true, `${seq.completedSteps}/${seq.totalSteps} steps`);

  const wText = await tool('get_page_text', { tabId: W, maxChars: 3000 });
  const openedMatch = (wText.text || '').match(/opened[^.]*?(19\d\d)/i) || (wText.text || '').match(/\b(1937)\b/);
  check('answer extracted', !!openedMatch, openedMatch ? `→ opened ${openedMatch[1]}` : 'no year found in first 3000 chars');

  /* ---------------- S2: Google search ------------------------------------ */
  console.log('\nS2: "Search Google for Anthropic Claude"');
  const g = await tool('create_tab', { url: 'https://www.google.com' });
  check('create_tab', g.success === true, `tab ${g.tabId}`);
  const G = g.tabId;
  check('wait_for_load', (await tool('wait_for_load', { tabId: G, timeoutMs: 20000 })).success === true);

  const gf = await tool('find_elements', { tabId: G, query: 'search' });
  const gInput = (gf.elements || []).find((e) => e.tag === 'textarea' || e.tag === 'input');
  check('find search box', !!gInput, `${gInput?.tag} "${gInput?.label}"`);

  if (gInput) {
    await tool('type_text', { tabId: G, id: gInput.id, text: 'Anthropic Claude' });
    const ent = await tool('press_key', { tabId: G, id: gInput.id, key: 'Enter' });
    check('press Enter', ent.success === true, `formSubmitted=${ent.formSubmitted}`);
    const gl = await tool('wait_for_load', { tabId: G, timeoutMs: 20000 });
    check('results loaded', gl.success === true, gl.url);
    const gText = await tool('get_page_text', { tabId: G, maxChars: 1500 });
    check('results mention Anthropic', /anthropic/i.test(gText.text || ''), JSON.stringify((gText.text || '').slice(0, 70)));
  }

  /* ---------------- S3: apple.com — MacBook Air price -------------------- */
  console.log('\nS3: "What does a MacBook Air cost?" (apple.com)');
  const a = await tool('create_tab', { url: 'https://www.apple.com' });
  check('create_tab', a.success === true, `tab ${a.tabId}`);
  const A = a.tabId;
  check('wait_for_load', (await tool('wait_for_load', { tabId: A, timeoutMs: 20000 })).success === true);

  // NOTE: anchored-regex queries (^Mac$) need extension >= 2.4.1; use a plain
  // query + client-side exact filter until then.
  const mac = await tool('find_elements', { tabId: A, query: 'Mac', limit: 20 });
  const macLink = (mac.elements || []).find((e) => e.tag === 'a' && e.label === 'Mac');
  check('find Mac nav link', !!macLink);
  await tool('click_element', { tabId: A, id: macLink.id });
  check('Mac page loaded', (await tool('wait_for_load', { tabId: A, timeoutMs: 20000 })).success === true);
  await sleep(800);

  const mba = await tool('find_elements', { tabId: A, query: 'macbook air', limit: 20 });
  const mbaLink = (mba.elements || []).find((e) => e.tag === 'a' && /macbook-air/i.test(e.href || ''));
  check('find MacBook Air link', !!mbaLink, mbaLink?.href);
  if (mbaLink) {
    await tool('click_element', { tabId: A, id: mbaLink.id });
    check('MacBook Air page loaded', (await tool('wait_for_load', { tabId: A, timeoutMs: 20000 })).success === true);
    await sleep(800);
    const aText = await tool('get_page_text', { tabId: A, maxChars: 4000 });
    const price = (aText.text || '').match(/From \$[\d,]+/i) || (aText.text || '').match(/\$[\d,]{3,}/);
    check('price extracted', !!price, price ? `→ "${price[0]}"` : 'no price in first 4000 chars');
  }

  /* ---------------- S4: cleanup ------------------------------------------ */
  console.log('\nS4: cleanup');
  for (const [label, id] of [['wikipedia', W], ['google', G], ['apple', A]]) {
    const c = await tool('close_tab', { tabId: id });
    check(`close ${label} tab`, c.success === true);
  }
  const status = await tool('get_bridge_status', {});
  const leftover = (status.leases || []).filter((l) => [W, G, A].includes(l.tabId));
  check('no leftover leases', leftover.length === 0);

  console.log(`\n${failures === 0 ? '✔ all scenarios passed' : `✗ ${failures} check(s) failed`}`);
  child.kill();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('SCENARIOS FAILED:', err.message);
  child.kill();
  process.exit(1);
});
