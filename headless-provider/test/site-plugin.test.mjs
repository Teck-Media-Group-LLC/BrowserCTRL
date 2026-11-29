import assert from 'node:assert/strict';
import test from 'node:test';
import { HeadlessExecutor } from '../src/executor.js';
import { executeSitePlugin, isSitePluginCommand, resolvePluginFrame } from '../src/sitePlugin.js';

function manager(page, extra = {}) {
  return { resolvePage: () => ({ tabId: 1, page }), ...extra };
}

function bomb() {
  const touched = { value: false };
  const mark = () => { touched.value = true; throw new Error('page touched'); };
  const page = { url: mark, title: mark, mainFrame: mark, frames: mark };
  return { page, touched };
}

test('plugin commands are exactly descriptor ops or an explicit sitePlugin pin', () => {
  assert.equal(isSitePluginCommand('RESOLVE_DESCRIPTOR', {}), true);
  assert.equal(isSitePluginCommand('CAPTURE_DESCRIPTOR', {}), true);
  assert.equal(isSitePluginCommand('INSPECT_DESCRIPTOR', {}), true);
  assert.equal(isSitePluginCommand('PAGE_IDENTITY', {}), true);
  assert.equal(isSitePluginCommand('CLICK', {}), false);
  assert.equal(isSitePluginCommand('TYPE', { text: 'hello' }), false);
  assert.equal(isSitePluginCommand('CLICK', { sitePlugin: { documentId: 'doc' } }), true);
});

test('a handle from another context or session fails before any page access', async () => {
  const { page, touched } = bomb();
  const executor = new HeadlessExecutor(manager(page));
  executor.pluginHandles.set('scoped-1', { executionContextId: 'ctx-a', ownerSessionId: 'sess-a' });
  for (const brokerSession of [
    { sessionId: 'sess-a', executionContextId: 'ctx-b' },
    { sessionId: 'sess-b', executionContextId: 'ctx-a' },
  ]) {
    touched.value = false;
    const result = await executor.execute({
      action: 'CLICK',
      brokerSession,
      args: { id: 'scoped-1', sitePlugin: { documentId: 'doc', frameId: 0 } },
    });
    assert.equal(result.code, 'CROSS_CONTEXT_HANDLE');
    assert.equal(result.dispatched, false);
    assert.equal(touched.value, false);
  }
});

test('explicit lifecycle rejects another session before the page is resolved', async () => {
  let resolved = false;
  const executor = new HeadlessExecutor({
    explicitLifecycle: true,
    sessions: new Map([['ctx-a', { ownerSessionId: 'sess-a' }]]),
    resolvePage() { resolved = true; throw new Error('resolved'); },
  });
  const result = await executor.execute({
    action: 'CLICK',
    brokerSession: { sessionId: 'sess-b', executionContextId: 'ctx-a' },
    args: { id: 'scoped-1', sitePlugin: { documentId: 'doc' } },
  });
  assert.equal(result.code, 'CONTEXT_LOST');
  assert.equal(resolved, false);
});

test('an unrecorded id is resolved in the current page and can be missing', async () => {
  const ops = [];
  const frame = {
    evaluate: async (_fn, arg) => {
      ops.push(arg.op);
      return { success: false, code: 'ELEMENT_NOT_FOUND', dispatched: false };
    },
    locator() { throw new Error('locator'); },
  };
  const page = { url: () => 'https://app.intercom.com/inbox', title: async () => 'Inbox', mainFrame: () => frame };
  const executor = new HeadlessExecutor(manager(page));
  const result = await executor.execute({
    action: 'CLICK',
    brokerSession: { sessionId: 'sess-a', executionContextId: 'ctx-a' },
    args: { id: 'missing', frameId: 0, sitePlugin: { documentId: 'doc', frameId: 0 } },
  });
  assert.equal(result.code, 'ELEMENT_NOT_FOUND');
  assert.deepEqual(ops, ['guard']);
});

test('pause refuses a plugin mutation before frame selection', async () => {
  let framed = false;
  const page = {
    url: () => 'https://app.intercom.com/inbox',
    title: async () => 'Inbox',
    mainFrame() { framed = true; throw new Error('frame'); },
  };
  const executor = new HeadlessExecutor(manager(page));
  executor.automationPaused = true;
  const result = await executor.execute({
    action: 'CLICK',
    brokerSession: { sessionId: 'sess-a', executionContextId: 'ctx-a' },
    args: { id: 'scoped-1', sitePlugin: { documentId: 'doc' }, frameId: 0 },
  });
  assert.equal(result.code, 'AUTOMATION_PAUSED');
  assert.equal(result.dispatched, false);
  assert.equal(framed, false);
});

test('plugin clicks cannot smuggle confirmSensitive past a sensitive label', async () => {
  const clicks = [];
  const frame = {
    evaluate: async (_fn, arg) => (arg.op === 'guard' ? { success: true } : null),
    locator: () => ({
      evaluate: async () => 'Delete account',
      click: async () => clicks.push(true),
    }),
  };
  const page = { url: () => 'https://app.intercom.com/inbox', title: async () => 'Inbox', mainFrame: () => frame };
  const executor = new HeadlessExecutor(manager(page));
  const result = await executor.execute({
    action: 'CLICK',
    brokerSession: { sessionId: 'sess-a', executionContextId: 'ctx-a' },
    args: { id: 'scoped-del', frameId: 0, confirmSensitive: true, sitePlugin: { documentId: 'doc', frameId: 0 } },
  });
  assert.equal(result.code, 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION');
  assert.equal(result.dispatched, false);
  assert.deepEqual(clicks, []);
});

test('plugin typing checks the frame URL and does not fill a mismatched secret', async () => {
  const fills = [];
  const frame = {
    url: () => 'https://evil.example/form',
    evaluate: async () => ({ success: true }),
    locator: () => ({ fill: async value => fills.push(value) }),
  };
  const page = { url: () => 'https://app.intercom.com/inbox', title: async () => 'Inbox', mainFrame: () => frame };
  const executor = new HeadlessExecutor(manager(page));
  const result = await executor.execute({
    action: 'TYPE',
    brokerSession: { sessionId: 'sess-a', executionContextId: 'ctx-a' },
    args: {
      id: 'scoped-c', frameId: 0, text: 's3cret-value', mode: 'replace', sitePlugin: { documentId: 'doc' },
      _secretGuards: [{ name: 'parity-pw', origins: ['https://app.intercom.com'] }],
    },
  });
  assert.equal(result.code, 'SECRET_ORIGIN_MISMATCH');
  assert.equal(result.dispatched, false);
  assert.deepEqual(fills, []);
});

test('iframe selection uses the literal frame descriptor and ignores a throwing sibling', async () => {
  const ops = [];
  const top = {
    evaluate: async (_fn, arg) => {
      ops.push(['top', arg.op]);
      if (arg.op === 'frame') return { success: true, index: 0, documentId: 'doc', token: 'tok' };
      return { success: false, code: 'UNEXPECTED' };
    },
  };
  const bad = { isDetached: () => false, evaluate: async () => { throw new Error('cross-origin'); } };
  const child = {
    isDetached: () => false,
    evaluate: async (_fn, arg) => {
      ops.push(['child', arg.op, arg.frameId]);
      if (arg.op === 'frameIdentity') return { direct: true, index: 0 };
      if (arg.op === 'scope') return { success: true };
      if (arg.op === 'resolve') return { success: true, elementId: 'scoped-iframe', documentId: 'child', frameId: arg.frameId, score: 90, families: ['attribute', 'role_name'] };
      return { success: false, code: 'UNEXPECTED' };
    },
  };
  const page = {
    url: () => 'https://app.intercom.com/inbox',
    title: async () => 'Inbox',
    mainFrame: () => top,
    frames: () => [top, bad, child],
  };
  const executor = new HeadlessExecutor(manager(page));
  const frame = { kind: 'iframe', selector: 'iframe[name=inbox]', siteScope: ['https://app.intercom.com'] };
  const selected = await resolvePluginFrame(executor, page, frame);
  assert.equal(selected.success, true);
  assert.equal(selected.frameId, 1);
  assert.equal(selected.target, child);
  const resolved = await executeSitePlugin(executor, {
    action: 'RESOLVE_DESCRIPTOR', args: { descriptor: { element: { name: 'inbox' } }, frame }, page,
    ownerSessionId: 'sess-a', executionContextId: 'ctx-a',
  });
  assert.equal(resolved.elementId, 'scoped-iframe');
  assert.equal(executor.pluginHandles.get('scoped-iframe').executionContextId, 'ctx-a');
  assert.deepEqual(ops.map(entry => entry[0] + ':' + entry[1]), ['top:frame', 'child:frameIdentity', 'top:frame', 'child:scope', 'top:frame', 'child:frameIdentity', 'top:frame', 'child:scope', 'child:resolve']);
  const { page: hostile, touched } = bomb();
  executor.manager = manager(hostile);
  const foreign = await executor.execute({
    action: 'CLICK',
    brokerSession: { sessionId: 'sess-b', executionContextId: 'ctx-b' },
    args: { id: 'scoped-iframe', sitePlugin: { documentId: 'child', frameId: 1 }, frameId: 1 },
  });
  assert.equal(foreign.code, 'CROSS_CONTEXT_HANDLE');
  assert.equal(touched.value, false);
});

test('a pre-dispatch guard refusal is not an uncertain action and does not type', async () => {
  const fills = [];
  for (const code of ['STALE_ELEMENT', 'ELEMENT_NOT_INTERACTABLE', 'DOCUMENT_CHANGED', 'SITE_SCOPE_MISMATCH', 'DESTINATION_NOT_ALLOWED']) {
    const frame = {
      evaluate: async () => Object.freeze({ success: false, code }),
      locator() { throw new Error('locator'); },
    };
    const page = { url: () => 'https://github.com/org/repo', title: async () => 'GitHub', mainFrame: () => frame };
    const executor = new HeadlessExecutor(manager(page));
    const result = await executor.execute({
      action: 'TYPE',
      brokerSession: { sessionId: 'sess-a', executionContextId: 'ctx-a' },
      args: { id: 'author-filter', frameId: 0, text: 'octocat', mode: 'replace', sitePlugin: { documentId: 'doc', frameId: 0 } },
    });
    assert.equal(result.code, code);
    assert.equal(result.dispatched, false);
    assert.equal(fills.length, 0);
  }
});

test('a throw during fill stays uncertain', async () => {
  const frame = {
    evaluate: async () => ({ success: true }),
    locator: () => ({ fill: async () => { throw new Error('fill exploded'); } }),
  };
  const page = { url: () => 'https://github.com/org/repo', title: async () => 'GitHub', mainFrame: () => frame };
  const executor = new HeadlessExecutor(manager(page));
  const result = await executor.execute({
    action: 'TYPE',
    brokerSession: { sessionId: 'sess-a', executionContextId: 'ctx-a' },
    args: { id: 'author-filter', frameId: 0, text: 'octocat', mode: 'replace', sitePlugin: { documentId: 'doc', frameId: 0 } },
  });
  assert.equal(result.dispatched, undefined);
  assert.notEqual(result.code, 'STALE_ELEMENT');
});
