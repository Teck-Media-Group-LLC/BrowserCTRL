import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { BrowserPool } from '../src/browserPool.js';
import { SessionContextManager } from '../src/contextManager.js';
import { HeadlessExecutor } from '../src/executor.js';

function fixture() {
  const launches = [], contexts = [];
  const types = Object.fromEntries(['chromium', 'firefox', 'webkit'].map(engine => [engine, {
    executablePath: () => `/managed/${engine}`,
    launch: async options => {
      launches.push({ engine, options });
      return Object.assign(new EventEmitter(), { close: async () => {}, newContext: async options => {
        contexts.push(options);
        return Object.assign(new EventEmitter(), { close: async () => {}, newPage: async () => { throw new Error('proxy-password'); } });
      } });
    }
  }]));
  const pool = new BrowserPool(types, { version: '9.8.7', discover: () => '/system/chrome', accessible: () => {} });
  return { pool, types, launches, contexts };
}
test('detect engines without launching, pool by spec, no cross-engine fallback', async () => {
  const { pool, types, launches } = fixture();
  assert.deepEqual(pool.installedEngines(), { chromium: { installed: true }, firefox: { installed: true }, webkit: { installed: true } });
  assert.equal(launches.length, 0);
  const [a, b] = await Promise.all([pool.get('firefox'), pool.get('firefox')]);
  assert.equal(a, b); assert.equal(launches.length, 1);
  await pool.get('chromium'); assert.equal(launches[1].options.executablePath, '/system/chrome');
  assert.equal(launches[0].options.executablePath, '/managed/firefox');
  pool.headed = true; await pool.get('firefox'); assert.equal(launches.length, 3);
  types.webkit.launch = async () => { throw new Error('raw launch secret'); };
  await assert.rejects(pool.get('webkit'), error => error.code === 'ENGINE_LAUNCH_FAILED' && !error.message.includes('raw launch secret'));
  pool.accessible = () => { throw new Error('missing'); };
  assert.equal(pool.installedEngines().firefox.installed, false);
  await assert.rejects(pool.get('firefox'), error => error.code === 'ENGINE_NOT_INSTALLED' && error.message.includes('npx playwright@9.8.7 install firefox'));
  await pool.close();
});
test('proxy is context-local, capabilities follow engine, errors never echo credentials or retry direct', async () => {
  const { pool, contexts, launches } = fixture();
  const manager = new SessionContextManager(pool, { explicitLifecycle: true, capabilities: { supportedTools: ['list_tabs', 'save_pdf'], capabilityTiers: { cdp: true } } });
  const proxy = { server: 'http://proxy:3128', username: 'proxy-username', password: 'proxy-password' };
  const opened = await manager.openSession('s', 'ctx', { engine: 'firefox', proxy });
  assert.deepEqual(contexts[0].proxy, proxy);
  assert.deepEqual(opened.capabilities.supportedTools, ['list_tabs']);
  assert.equal(opened.capabilities.capabilityTiers.cdp, false);
  assert.ok(!JSON.stringify(opened).includes('proxy-password'));
  const executor = new HeadlessExecutor(manager);
  const result = await executor.execute({ action: 'CREATE_TAB', args: {}, brokerSession: { sessionId: 's', executionContextId: 'ctx' } });
  assert.ok(!JSON.stringify(result).includes('proxy-password'));
  await manager.openSession('other', 'ctx2', { engine: 'firefox' });
  assert.equal(contexts[1].proxy, undefined); assert.equal(launches.length, 1);
  const browser = await pool.get('firefox'); let calls = 0;
  browser.newContext = async () => { calls++; throw new Error('proxy-password'); };
  await assert.rejects(manager.openSession('third', 'ctx3', { engine: 'firefox', proxy }), error => error.code === 'CONTEXT_CREATE_FAILED' && !error.message.includes('proxy-password'));
  assert.equal(calls, 1);
  await manager.close(); await pool.close();
});
