#!/usr/bin/env node

import assert from 'node:assert/strict';
import http from 'node:http';

import { chromium } from 'playwright-core';

import { discoverBrowserExecutable } from '../src/browserDiscovery.js';
import { SessionContextManager } from '../src/contextManager.js';
import { HeadlessExecutor } from '../src/executor.js';

const server = http.createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(`<!doctype html><main>
    <h1>Headless fixture</h1><h2>Wanted</h2><p>isolated content</p>
    <label for="query">Search articles</label><input id="query" type="search">
    <button id="reveal">Reveal options</button><button id="context">Right-click target</button><button id="delete">Delete account</button>
    <label for="choice">Plan</label><select id="choice"><option value="free">Free</option><option value="pro">Pro</option></select>
    <label><input id="updates" type="checkbox"> Product updates</label>
    <p id="status">idle</p>
    <div id="scrollbox" style="height:60px;overflow:auto"><div style="height:500px">tall container</div></div>
    <div style="height:1600px"></div><h2>Later</h2><p>excluded</p>
    <script>
      document.getElementById('query').addEventListener('input', (event) => { document.getElementById('status').textContent = 'input trusted:' + event.isTrusted; });
      document.getElementById('reveal').addEventListener('click', (event) => { document.getElementById('status').textContent = 'options revealed trusted:' + event.isTrusted; });
      document.getElementById('context').addEventListener('contextmenu', (event) => { event.preventDefault(); document.getElementById('status').textContent = 'context opened trusted:' + event.isTrusted; });
    </script>
  </main>`);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
const url = `http://127.0.0.1:${address.port}/`;
const browser = await chromium.launch({ executablePath: discoverBrowserExecutable(), headless: true });
const manager = new SessionContextManager(browser);
const executor = new HeadlessExecutor(manager);
const command = (sessionId, action, args = {}) => executor.execute({
  type: 'COMMAND', requestId: `${sessionId}-${action}`, action, args,
  brokerSession: { sessionId },
});

try {
  const createdA = await command('a', 'CREATE_TAB', { url });
  assert.equal(createdA.success, true);
  const outline = await command('a', 'GET_TEXT', { tabId: createdA.tabId, mode: 'outline' });
  assert.deepEqual(outline.headings.map((heading) => heading.text), ['Headless fixture', 'Wanted', 'Later']);
  const range = await command('a', 'GET_TEXT', {
    tabId: createdA.tabId, startHeading: 'Wanted', endBeforeHeading: 'Later',
  });
  assert.match(range.text, /isolated content/);
  assert.doesNotMatch(range.text, /excluded/);
  const scan = await command('a', 'SCAN', { tabId: createdA.tabId, includeOffscreen: true });
  assert.equal(scan.success, true);
  assert.ok(scan.elements.some((element) => element.label === 'Search articles'));
  const found = await command('a', 'FIND', { tabId: createdA.tabId, query: '^Reveal options$' });
  assert.equal(found.elements.length, 1);
  const typed = await command('a', 'TYPE', { tabId: createdA.tabId, query: '^Search articles$', text: 'browser control' });
  assert.equal(typed.success, true);
  const inputTrusted = await command('a', 'GET_TEXT', { tabId: createdA.tabId, selector: '#status' });
  assert.match(inputTrusted.text, /input trusted:true/);
  const value = await command('a', 'READ_VALUE', { tabId: createdA.tabId, query: '^Search articles$' });
  assert.equal(value.value, 'browser control');
  const clicked = await command('a', 'CLICK', { tabId: createdA.tabId, query: '^Reveal options$' });
  assert.equal(clicked.success, true);
  const waited = await command('a', 'WAIT_FOR_TEXT', { tabId: createdA.tabId, text: 'options revealed' });
  assert.equal(waited.success, true);
  const clickTrusted = await command('a', 'GET_TEXT', { tabId: createdA.tabId, selector: '#status' });
  assert.match(clickTrusted.text, /options revealed trusted:true/);
  const rightClicked = await command('a', 'CLICK', { tabId: createdA.tabId, query: '^Right-click target$', button: 'right' });
  assert.equal(rightClicked.success, true);
  const contextValue = await command('a', 'GET_TEXT', { tabId: createdA.tabId, selector: '#status' });
  assert.match(contextValue.text, /context opened trusted:true/);
  const deniedSensitive = await command('a', 'CLICK', { tabId: createdA.tabId, query: '^Delete account$' });
  assert.equal(deniedSensitive.code, 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION');
  const deleteTarget = scan.elements.find((element) => element.label === 'Delete account');
  const deniedCoordinate = await command('a', 'CLICK_AT', {
    tabId: createdA.tabId,
    x: deleteTarget.rect.x + deleteTarget.rect.width / 2,
    y: deleteTarget.rect.y + deleteTarget.rect.height / 2,
  });
  assert.equal(deniedCoordinate.code, 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION');
  const selected = await command('a', 'SELECT_OPTION', { tabId: createdA.tabId, query: '^Plan$', value: 'pro' });
  assert.deepEqual(selected.selected, ['pro']);
  const checked = await command('a', 'SET_CHECKED', { tabId: createdA.tabId, query: '^Product updates$', checked: true });
  assert.equal(checked.success, true);
  const createdB = await command('b', 'CREATE_TAB', { url });
  assert.equal(createdB.success, true);
  const isolation = await command('b', 'GET_TEXT', { tabId: createdA.tabId });
  assert.equal(isolation.code, 'TARGET_TAB_NOT_FOUND');
  const pageScroll = await command('a', 'SCROLL', { tabId: createdA.tabId, deltaY: 400 });
  assert.equal(pageScroll.success, true);
  assert.ok(pageScroll.y > 0);
  const containerScroll = await command('a', 'SCROLL', { tabId: createdA.tabId, selector: '#scrollbox', deltaY: 200 });
  assert.equal(containerScroll.success, true);
  assert.ok(containerScroll.y > 0);
  const missingScroll = await command('a', 'SCROLL', { tabId: createdA.tabId, selector: '#missing', deltaY: 1 });
  assert.equal(missingScroll.code, 'SELECTOR_NOT_FOUND');
  const capture = await command('a', 'CAPTURE_AT_VIEWPORT', { tabId: createdA.tabId, viewport: 'mobile' });
  assert.equal(capture.success, true);
  assert.ok(Buffer.from(capture.data, 'base64').length > 1000);
  console.log('[headless-smoke] PASS — isolated contexts, semantic actions/right-click, scroll, reading, and screenshot capture');
} finally {
  await manager.close();
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
