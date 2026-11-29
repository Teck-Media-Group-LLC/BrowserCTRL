import assert from 'node:assert/strict';
import test from 'node:test';

import { SessionContextManager } from '../src/contextManager.js';

class FakePage {
  constructor() { this.events = {}; this.currentUrl = 'about:blank'; this.closed = false; }
  on(name, handler) { this.events[name] = handler; }
  async goto(url) { this.currentUrl = url; }
  url() { return this.currentUrl; }
  async title() { return `Title: ${this.currentUrl}`; }
  async close() { this.closed = true; this.events.close?.(); }
}
class FakeContext {
  constructor() { this.events = {}; this.pages = []; this.closed = false; }
  on(name, handler) { this.events[name] = handler; }
  async newPage() { const page = new FakePage(); this.pages.push(page); this.events.page?.(page); return page; }
  async close() { this.closed = true; }
}
class FakeBrowser {
  constructor() { this.contexts = []; }
  async newContext() { const context = new FakeContext(); this.contexts.push(context); return context; }
}

test('each broker session receives a separate browser context and tab namespace', async () => {
  const browser = new FakeBrowser();
  const manager = new SessionContextManager(browser);
  const a = await manager.createTab('session-a', 'https://a.example');
  const b = await manager.createTab('session-b', 'https://b.example');
  assert.equal(browser.contexts.length, 2);
  assert.equal(manager.resolvePage('session-a', a.tabId).page, a.page);
  assert.equal(manager.resolvePage('session-b', a.tabId), null);
  assert.equal(manager.resolvePage('session-a', b.tabId), null);
  await manager.close();
});

test('topology reconciliation destroys contexts for ended sessions', async () => {
  const browser = new FakeBrowser();
  const manager = new SessionContextManager(browser);
  await manager.createTab('session-a', 'https://a.example');
  await manager.createTab('session-b', 'https://b.example');
  await manager.reconcileSessions(['session-b']);
  assert.equal(manager.sessions.has('session-a'), false);
  assert.equal(browser.contexts[0].closed, true);
  assert.equal(manager.sessions.has('session-b'), true);
  await manager.close();
});

test('abandoned late preparation expires without committed STATUS', async () => {
  const browser = new FakeBrowser();
  const manager = new SessionContextManager(browser, { explicitLifecycle: true });
  let finish;
  browser.newContext = () => new Promise(resolve => { finish = resolve; });
  const opening = manager.openSession('owner', 'abandoned');
  await new Promise(resolve => setImmediate(resolve));
  const context = new FakeContext();
  finish(context);
  await opening;
  await manager.reconcileSessions([]);
  assert.equal(context.closed, false);
  const now = Date.now;
  Date.now = () => now() + 120_000;
  try { await manager.reconcileSessions([]); } finally { Date.now = now; }
  assert.equal(context.closed, true);
  assert.equal(manager.sessions.size, 0);
});
