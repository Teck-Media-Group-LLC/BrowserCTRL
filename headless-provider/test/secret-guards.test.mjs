import assert from 'node:assert/strict';
import test from 'node:test';
import { HeadlessExecutor } from '../src/executor.js';
import fs from 'node:fs';
import * as shared from '../../broker/src/sitePatterns.js';

// Extract the same pure section as extension/test/site-pattern-logic.mjs.
const source = fs.readFileSync(new URL('../../extension/background.js', import.meta.url), 'utf8');
const start = source.indexOf('  function contextFromUrl(');
const end = source.indexOf('  function isSensitiveText(', start);
const extension = new Function('securityConfig', `${source.slice(start, end)}\nreturn { normalizeSitePattern, normalizeSitePatterns, patternsAllow, contextFromUrl, isFilesystemSitePattern };`)({ allowedOriginPatterns: [] });
test('shared site patterns agree with extension existing cases and restrictive failures', () => {
  const patterns = [' https://DRIVE.google.com/folder/a?x=1#part ', '*.LINEAR.APP/', 'LOCALHOST:3000/', 'HTTPS://EXAMPLE.COM:8443/path', '/home/user/Downloads', '~/Downloads', './site', '\\\\server\\share', 'C:\\Downloads', '', '*', 'https://*.example.com/path'];
  for (const pattern of patterns) {
    assert.equal(shared.normalizeSitePattern(pattern), extension.normalizeSitePattern(pattern));
    assert.equal(shared.isFilesystemSitePattern(pattern), extension.isFilesystemSitePattern(pattern));
  }
  for (const list of [patterns, ['/home/user/Downloads', '  '], ['https://drive.google.com/', '~/x/*'], ['~/x/*'], [], ...patterns.map(p => [p])]) {
    assert.deepEqual(shared.normalizeSitePatterns(list), extension.normalizeSitePatterns(list));
    for (const url of ['https://drive.google.com/folder/a', 'https://app.linear.app/issues', 'http://localhost:3000/a', 'https://example.com:8443/a', 'https://evil.example', 'about:blank', 'invalid']) {
      const { origin, host } = extension.contextFromUrl(url);
      assert.deepEqual(shared.patternsAllow(origin, host, list), extension.patternsAllow(origin, host, list));
    }
  }
});

function fixture(url, { unverifiable = false, error = false } = {}) {
  const fills = [];
  const handle = { ownerFrame: async () => unverifiable ? null : ({ url: () => url }), fill: async value => { fills.push(value); if (error) throw new Error(`fill failed: ${value}`); }, dispose: async () => {} };
  const locator = { evaluateAll: async () => [{ id: 'input1', tag: 'input', label: 'fixture-secret' }], first() { return this; }, count: async () => 1, elementHandle: async () => handle, fill: handle.fill };
  const page = { url: () => 'https://allowed.example', title: async () => 'fixture', evaluate: async () => [{ id: 'input1', tag: 'input', label: 'fixture-secret' }], locator: () => locator };
  const executor = new HeadlessExecutor({ resolvePage: () => ({ tabId: 1, page }) });
  return { fills, execute: (args = {}) => executor.execute({ action: 'TYPE', brokerSession: { sessionId: 'fixture' }, args: { id: 'input1', text: 'fixture-secret', _secretGuards: [{ name: 'fixture', origins: ['https://allowed.example'] }], _secretRedactions: [{ name: 'fixture', value: 'fixture-secret' }], ...args } }) };
}
test('secret guard checks actual target frame and never fills disallowed or unverifiable origins', async () => {
  for (const [url, options] of [['https://evil.example/login', {}], ['about:blank', {}], ['https://allowed.example', { unverifiable: true }]]) {
    const f = fixture(url, options);
    assert.equal((await f.execute()).code, 'SECRET_ORIGIN_MISMATCH');
    assert.deepEqual(f.fills, []);
  }
});
test('allowed origin fills without echoing text, including errors and metadata', async () => {
  for (const error of [false, true]) {
    const f = fixture('https://allowed.example/login', { error });
    const result = await f.execute();
    assert.equal(result.success, !error);
    assert.deepEqual(f.fills, ['fixture-secret']);
    assert.ok(!JSON.stringify(result).includes('fixture-secret'));
  }
});

test('ordinary short typing preserves reusable element IDs and page URLs', async () => {
  const fills = [];
  const element = { id: 'h1', tag: 'input', label: 'Search' };
  const locator = { evaluateAll: async () => [element], first() { return this; }, count: async () => 1, fill: async value => fills.push(value) };
  const url = 'https://example.com/search';
  const page = { url: () => url, title: async () => 'Search', evaluate: async () => [element], locator: () => locator };
  const executor = new HeadlessExecutor({ resolvePage: () => ({ tabId: 1, page }) });
  const type = id => executor.execute({ action: 'TYPE', brokerSession: { sessionId: 'ordinary' }, args: { id, text: 'h' } });
  const result = await type('h1');
  assert.equal(result.success, true);
  assert.equal(result.id, 'h1');
  assert.equal(result._pageContext.url, url);
  assert.equal(result.after.url, url);
  assert.equal((await type(result.id)).success, true);
  assert.deepEqual(fills, ['h', 'h']);
});
test('malformed guards and unsupported fill targets fail closed', async () => {
  for (const guards of [null, [], [{}], [{ origins: [] }], [{ origins: ['/home/example'] }]]) {
    const f = fixture('https://allowed.example');
    assert.equal((await f.execute({ _secretGuards: guards })).code, 'SECRET_ORIGIN_MISMATCH');
    assert.deepEqual(f.fills, []);
  }
  const executor = new HeadlessExecutor({ resolvePage: () => null });
  for (const action of ['TYPE', 'FILL_FORM']) {
    assert.equal((await executor.execute({ action, brokerSession: { sessionId: 'fixture' }, args: { _secretGuards: [{ origins: ['*'] }] } })).code, 'SECRET_ORIGIN_MISMATCH');
  }
});
