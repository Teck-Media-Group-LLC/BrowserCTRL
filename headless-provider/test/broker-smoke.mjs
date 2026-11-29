#!/usr/bin/env node

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    server.close(() => resolve(port));
  });
});

function mcpClient(environment) {
  const child = spawn(process.execPath, [path.join(root, 'mcp-server', 'index.js')], {
    cwd: root,
    env: environment,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let nextId = 1;
  let buffer = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  });
  const rpc = (method, params = {}) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const call = async (name, args = {}) => {
    const response = await rpc('tools/call', { name, arguments: args });
    const text = response.result.content.find((entry) => entry.type === 'text').text;
    const match = text.match(/==== BEGIN UNTRUSTED PAGE CONTENT ====\n([\s\S]*?)\n==== END/);
    return JSON.parse(match ? match[1] : text);
  };
  return { child, rpc, call };
}

const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-headless-broker-'));
const extensionPort = await freePort();
const clientPort = await freePort();
const environment = { ...process.env, BROWSERCTRL_HOME: stateHome };
const broker = spawn(process.execPath, [
  path.join(root, 'broker', 'index.js'),
  '--extension-port', String(extensionPort),
  '--client-port', String(clientPort),
  '--no-auto-fallback',
], { cwd: root, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
const handshakeFile = path.join(stateHome, 'broker.json');
for (let attempt = 0; attempt < 100 && !fs.existsSync(handshakeFile); attempt += 1) await delay(50);
assert.equal(fs.existsSync(handshakeFile), true, 'broker wrote its handshake');

const provider = spawn(process.execPath, [path.join(root, 'headless-provider', 'index.js'), '--handshake', handshakeFile], {
  cwd: root,
  env: environment,
  stdio: ['ignore', 'pipe', 'pipe'],
});
const fixture = http.createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(`<main><h1>Broker headless fixture</h1><h2>Methods</h2><p>Connector and identifier</p>
    <label for="query">Search records</label><input id="query"><button id="reveal">Reveal result</button>
    <p id="status">idle</p><h2>Editing</h2><p>Excluded</p>
    <script>document.getElementById('reveal').addEventListener('click', () => { document.getElementById('status').textContent = 'result revealed'; });</script>
  </main>`);
});
await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
const fixtureUrl = `http://127.0.0.1:${fixture.address().port}/`;
const mcp = mcpClient(environment);

try {
  await mcp.rpc('initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'headless-broker-smoke', version: '1' },
  });
  let status = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    status = await mcp.call('get_bridge_status');
    if (status.executionProvider?.providerType === 'playwright') break;
    await delay(50);
  }
  assert.equal(status.executionProvider.providerType, 'playwright');
  assert.equal(status.executionProvider.executionMode, 'headless');
  assert.equal(status.executionProvider.isolation, 'browser-context-per-session');
  const listed = await mcp.rpc('tools/list');
  const listedNames = listed.result.tools.map((tool) => tool.name);
  assert.equal(listedNames.includes('get_page_text'), true);
  assert.equal(listedNames.includes('scroll_page'), true);
  assert.equal(listedNames.includes('click_element'), true);
  assert.equal(listedNames.includes('record_network'), false);
  const tab = await mcp.call('create_tab_and_wait', { url: fixtureUrl, timeoutMs: 15_000 });
  assert.equal(tab.success, true);
  const outline = await mcp.call('get_page_text', { tabId: tab.tabId, mode: 'outline' });
  assert.deepEqual(outline.headings.map((heading) => heading.text), ['Broker headless fixture', 'Methods', 'Editing']);
  const range = await mcp.call('get_page_text', {
    tabId: tab.tabId, startHeading: 'Methods', endBeforeHeading: 'Editing', maxChars: 1000,
  });
  assert.match(range.text, /Connector and identifier/);
  assert.doesNotMatch(range.text, /Excluded/);
  const scroll = await mcp.call('scroll_page', { tabId: tab.tabId, deltaY: 100 });
  assert.equal(scroll.success, true);
  const typed = await mcp.call('type_text', { tabId: tab.tabId, query: '^Search records$', text: 'connector' });
  assert.equal(typed.success, true);
  const value = await mcp.call('read_field_value', { tabId: tab.tabId, query: '^Search records$' });
  assert.equal(value.value, 'connector');
  const clicked = await mcp.call('click_element', { tabId: tab.tabId, query: '^Reveal result$' });
  assert.equal(clicked.success, true);
  const waited = await mcp.call('wait_for_text', { tabId: tab.tabId, text: 'result revealed' });
  assert.equal(waited.success, true);
  const tabs = await mcp.call('list_tabs');
  assert.equal(tabs.tabs.length, 1);
  assert.equal(tabs.tabs[0].tabId, tab.tabId);
  // Direct RPC remains guarded even when an unsupported tool is omitted from discovery.
  const unsupported = await mcp.call('extract_page_facts', { tabId: tab.tabId, fields: ['Methods'] });
  assert.equal(unsupported.code, 'CAPABILITY_UNAVAILABLE');
  console.log('[headless-broker-smoke] PASS — broker auth, provider profile, isolated tab, semantic actions, reading/scroll, capability failure');
} finally {
  mcp.child.kill('SIGTERM');
  provider.kill('SIGTERM');
  broker.kill('SIGTERM');
  await new Promise((resolve) => fixture.close(resolve));
  await delay(250);
  fs.rmSync(stateHome, { recursive: true, force: true });
}
