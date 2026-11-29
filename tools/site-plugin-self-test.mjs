#!/usr/bin/env node
// LIVE, OPERATOR-RUN ONLY. Requires the paired extension and running broker.
// Never run this script in an implementation lane's offline test suite.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const fixture = fs.readFileSync(new URL('./fixtures/site-plugins/intercom-fixture.html', import.meta.url));
const bundle = JSON.parse(fs.readFileSync(new URL('./fixtures/site-plugins/intercom.plugin.json', import.meta.url), 'utf8'));
const server = http.createServer((request, response) => {
  if (request.url === '/favicon.ico') { response.writeHead(204); response.end(); return; }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); response.end(fixture);
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(Number(process.env.BROWSERCTRL_SITE_PLUGIN_TEST_PORT || 0), '127.0.0.1', resolve); });
const origin = `http://127.0.0.1:${server.address().port}`;
console.log(`Serving fixture at ${origin}/intercom-fixture.html. If the extension has an origin allowlist, include ${origin} before starting this live test.`);
const mcp = spawn(process.execPath, [fileURLToPath(new URL('../mcp-server/index.js', import.meta.url))], { stdio: ['pipe','pipe','inherit'] });
const pending = new Map(); let sequence = 0, buffer = '';
mcp.stdout.on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
    try {
      const message = JSON.parse(line), request = pending.get(message.id);
      if (request) { pending.delete(message.id); clearTimeout(request.timer); message.error ? request.reject(Error(JSON.stringify(message.error))) : request.resolve(message.result); }
    } catch { /* MCP diagnostics never authorize a run. */ }
  }
});
mcp.on('exit', () => { for (const p of pending.values()) { clearTimeout(p.timer); p.reject(Error('MCP process exited')); } pending.clear(); });
function rpc(method, params = {}, timeout = 900000) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(Error(`Timeout: ${method}; inspect any uncertain run before doing anything else.`)); }, timeout);
    pending.set(id, { resolve, reject, timer }); mcp.stdin.write(JSON.stringify({ jsonrpc:'2.0', id, method, params }) + '\n');
  });
}
async function call(name, args = {}) {
  const result = await rpc('tools/call', { name, arguments: args });
  const text = result.content?.filter(c => c.type === 'text').map(c => c.text).join('\n') || '';
  let payload;
  // The MCP untrusted-content envelope is text; parse its enclosed JSON only.
  const envelope = text.match(/==== BEGIN UNTRUSTED PAGE CONTENT ====\n([\s\S]*?)\n==== END/);
  try { payload = JSON.parse(envelope ? envelope[1] : text); } catch {
    const start = text.indexOf('{'), end = text.lastIndexOf('}');
    if (start >= 0 && end > start) payload = JSON.parse(text.slice(start, end + 1));
  }
  if (result.isError || payload?.success === false || !payload) throw Object.assign(Error(`${name}: ${payload?.code || text}`), { payload });
  return payload;
}
const input = readline.createInterface({ input: process.stdin, output: process.stdout });
let tabId;
try {
  await rpc('initialize', { protocolVersion:'2024-11-05', capabilities:{}, clientInfo:{ name:'browserctrl-site-plugin-self-test', version:'2.56.1' } });
  mcp.stdin.write(JSON.stringify({ jsonrpc:'2.0', method:'notifications/initialized' }) + '\n');
  await call('configure_session', { browser:'real', label:'Site-plugin fixture self-test' });
  const tab = await call('create_tab_and_wait', { url: origin + '/intercom-fixture.html' }); tabId = tab.tabId;
  await call('lease_tab', { tabId });
  const definition = structuredClone(bundle.definition || bundle);
  definition.id = 'intercom-self-test-' + Date.now().toString(36); definition.title = 'Intercom local self-test'; definition.siteScope = [origin];
  for (const element of Object.values(definition.elements)) if (element.frame?.kind === 'iframe') element.frame.siteScope = [origin];
  const proposal = await call('propose_site_plugin', { definition });
  console.log(`Fixture: ${origin}/intercom-fixture.html\nPlugin: ${definition.id}, revision ${proposal.revision}`);
  console.log('Open the BrowserCTRL side panel → Site plugins → Refresh. Review this proposal and click Approve.');
  console.log('Approval covers fixture sends. The destructive-action gate remains authoritative. A gate refusal stops this script; it never retries or supplies confirmSensitive.');
  await input.question('Press Enter after approving the displayed revision. ');
  await call('lease_tab', { tabId }); // Refresh after the human review wait.
  const catalog = await call('list_site_verbs', { tabId });
  for (const verb of ['open_conversation','reply','add_note']) {
    const entry = catalog.verbs.find(v => v.pluginId === definition.id && v.verb === verb);
    assert(entry?.availability.available, `Approve the plugin and load extension 2.56.1 before running ${verb}`);
  }
  const reply = 'BrowserCTRL fixture reply ' + Date.now(), note = 'BrowserCTRL fixture note ' + Date.now();
  for (const [verb, params] of [['open_conversation',{ query:'Alice — Billing' }],['reply',{ text:reply }],['add_note',{ text:note }]]) {
    const run = await call('run_site_verb', { pluginId:definition.id, verb, params, tabId });
    assert.equal(run.state,'completed', `Stop: ${verb} is ${run.state}. Inspect journal ${run.runId}; never replay an uncertain write.`);
    assert.equal(run.verified,true); console.log(`PASS ${verb} (${run.runId})`);
  }
  for (const [selector, expected] of [['[data-testid="reply-log"]',reply],['[data-testid="note-log"]',note]]) {
    const result = await call('get_page_text', { tabId, selector, maxChars:200000 });
    assert.notEqual(result.truncated,true); assert.equal(result.text,expected);
  }
  console.log('PASS fixture reply and internal-note logs. The fixture tab and approved plugin are left available for review. Disable the self-test plugin in the side panel when finished.');
} finally {
  if (tabId !== undefined) { try { await call('release_tab', { tabId }); } catch {} }
  input.close(); mcp.stdin.end(); mcp.kill();
  for (const p of pending.values()) { clearTimeout(p.timer); p.reject(Error('Self-test ended')); } pending.clear();
  await new Promise(resolve => server.close(resolve));
}
