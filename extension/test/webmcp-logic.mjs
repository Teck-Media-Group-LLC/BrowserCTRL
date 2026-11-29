// Offline WebMCP adapter tests: fake DOM, no browser, broker, or network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { nativeToolFingerprint, normalizeNativeTool } from '../../broker/src/nativeToolStore.js';

const source = fs.readFileSync(new URL('../webmcp-adapter.js', import.meta.url), 'utf8');
const background = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const panel = fs.readFileSync(new URL('../sidepanel.js', import.meta.url), 'utf8');
const runner = fs.readFileSync(new URL('../../broker/src/sitePluginRunner.js', import.meta.url), 'utf8');
const selectStart = source.indexOf('async function selectWebmcpWorld');
const pageStart = source.indexOf('  async function pageWebmcp(');
const pageEnd = source.indexOf('\n  // end pageWebmcp', pageStart);
const decision = eval('(' + source.slice(source.indexOf('function webmcpSensitiveDecision'), selectStart).trim() + ')');
const selectWorld = eval('(' + source.slice(selectStart, pageStart).trim() + ')');
const page = eval('(' + source.slice(pageStart, pageEnd).trim() + ')');
let checks = 0;
const check = (name, fn) => Promise.resolve().then(fn).then(() => { checks++; console.log('ok ' + name); });

function install(tools, options = {}) {
  const listeners = new Set();
  const executed = [];
  const model = {
    getTools(query) {
      if (options.throwGet) throw new Error('getTools failed');
      const from = query && Array.isArray(query.fromOrigins) ? query.fromOrigins : null;
      return tools.filter(tool => {
        const origin = tool.origin || 'https://app.example';
        return from ? from.includes(origin) : origin === 'https://app.example';
      }).sort((left, right) => String(left.name).localeCompare(String(right.name)));
    },
    executeTool(tool, args, invoke) {
      executed.push({ tool, args, invoke });
      if (options.hang) return new Promise(() => {});
      if (options.fail) return Promise.reject(new Error('failed'));
      if (options.throwSync) throw new Error('sync');
      return Promise.resolve(options.result === undefined ? { ok: true, echo: args } : options.result);
    },
    addEventListener(type, listener) { if (type === 'toolchange') listeners.add(listener); }
  };
  const attrs = {};
  const document = {
    get modelContext() {
      if (options.missing) return undefined;
      if (options.throwModel) throw new Error('hidden');
      return model;
    },
    documentElement: { setAttribute(name, value) { attrs[name] = value; } }
  };
  globalThis.document = document;
  globalThis.location = { origin: 'https://app.example', href: 'https://app.example/inbox' };
  return { model, executed, listeners, attrs };
}

const readOnly = { readOnlyHint: true, untrustedContentHint: true };
const search = {
  name: 'search_conversations', description: 'Search conversations', title: 'Search',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  annotations: { untrustedContentHint: true, readOnlyHint: true }
};

await check('sensitive gate fails closed and remembers only an explicit approval', () => {
  assert.deepEqual(decision({ readOnlyHint: true }, 'ask', false, false), { sensitive: false, allow: true });
  assert.equal(decision({ readOnlyHint: true, consequentialHint: true }, 'ask', false, false).allow, false);
  assert.equal(decision({ readOnlyHint: false }, 'ask', false, false).code, 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION');
  assert.equal(decision(null, 'bypass', false, false).bypass, true);
  assert.equal(decision({ consequentialHint: true }, 'ask', true, false).userApproved, true);
  assert.equal(decision({ consequentialHint: true }, 'ask-once', false, true).autoApproved, true);
  assert.equal(decision({ consequentialHint: true }, 'ask-once', false, false).allow, false);
});

await check('isolated world is preferred and MAIN is only the fallback', async () => {
  let calls = [];
  const isolated = await selectWorld(async world => { calls.push(world); return { supported: true, tools: [] }; });
  assert.equal(isolated.world, 'ISOLATED');
  assert.deepEqual(calls, ['ISOLATED']);
  calls = [];
  const main = await selectWorld(async world => {
    calls.push(world);
    return world === 'ISOLATED' ? { supported: false, reason: 'not-visible' } : { supported: true, tools: [] };
  });
  assert.equal(main.world, 'MAIN');
  assert.deepEqual(calls, ['ISOLATED', 'MAIN']);
  calls = [];
  const threw = await selectWorld(async world => {
    calls.push(world);
    return world === 'ISOLATED' ? { supported: false, reason: 'threw' } : { supported: true };
  });
  assert.equal(threw.world, 'MAIN');
  calls = [];
  const absent = await selectWorld(async world => { calls.push(world); return { supported: false, reason: 'not-visible' }; });
  assert.equal(absent.supported, false);
  assert.deepEqual(calls, ['ISOLATED', 'MAIN']);
  calls = [];
  const blocked = await selectWorld(async world => { calls.push(world); return { supported: false, reason: 'origin' }; });
  assert.equal(blocked.supported, false);
  assert.deepEqual(calls, ['ISOLATED']);
});

await check('feature absence is a supported:false result', async () => {
  install([], { missing: true });
  assert.deepEqual(await page({ op: 'detect' }), { supported: false, reason: 'not-visible' });
  install([], { throwModel: true });
  assert.equal((await page({ op: 'list' })).reason, 'threw');
  install([], { throwGet: true });
  assert.equal((await page({ op: 'list' })).reason, 'threw');
});

await check('list normalizes to the broker fingerprint and drops malformed tools', async () => {
  let deep = { type: 'string' };
  for (let i = 0; i < 9; i++) deep = { nested: deep };
  install([
    search,
    { ...search, name: 'send_reply', description: 'Send', annotations: { consequentialHint: true, readOnlyHint: false }, declarative: true },
    { ...search, name: '1bad' },
    { ...search, name: 'constructor' },
    { ...search, name: 'too_long', description: 'x'.repeat(1025) },
    { ...search, name: 'bad_hint', annotations: { readOnlyHint: 'yes' } },
    { ...search, name: 'deep_schema', inputSchema: deep },
    { ...search, name: 'duplicate' },
    { ...search, name: 'duplicate', description: 'other' },
    { name: 'frame_note', description: 'Frame', inputSchema: { type: 'object' }, annotations: readOnly, origin: 'https://frames.example' }
  ]);
  const listed = await page({ op: 'list' });
  assert.equal(listed.supported, true);
  assert.deepEqual(listed.tools.map(tool => tool.name), ['search_conversations', 'send_reply']);
  const tool = listed.tools[0];
  assert.equal(tool.source, 'webmcp');
  assert.equal(tool.origin, 'https://app.example');
  assert.equal(tool.frameOrigin, 'https://app.example');
  assert.equal(tool.declarative, false);
  assert.equal(listed.tools[1].declarative, true);
  assert.equal(tool.schemaFingerprint, nativeToolFingerprint(tool));
  assert.equal(normalizeNativeTool(tool, 'https://app.example').schemaFingerprint, tool.schemaFingerprint);
  assert.equal(tool.annotations.extra, undefined);
  const cross = await page({ op: 'list', fromOrigins: ['https://frames.example', 'http://evil.example', 'not a url'] });
  assert.equal(cross.tools.some(item => item.name === 'frame_note' && item.origin === 'https://frames.example'), true);
});

await check('invoke refuses a fingerprint mismatch before execute and bounds a result', async () => {
  const fake = install([search]);
  const listed = await page({ op: 'list' });
  const mismatch = await page({ op: 'invoke', name: 'search_conversations', origin: 'https://app.example', fingerprint: '0'.repeat(64), arguments: {} });
  assert.equal(mismatch.code, 'FINGERPRINT_MISMATCH');
  assert.equal(mismatch.dispatched, false);
  assert.equal(fake.executed.length, 0);
  const huge = { text: 'x'.repeat(2000), items: Array.from({ length: 40 }, (_, index) => index), constructor: 'nope' };
  const ok = await page({ op: 'invoke', name: 'search_conversations', origin: 'https://app.example', fingerprint: listed.tools[0].schemaFingerprint, arguments: { query: 'ada' } });
  assert.equal(ok.success, true);
  assert.equal(ok.dispatched, true);
  assert.equal(fake.executed[0].tool.name, 'search_conversations');
  fake.executed.length = 0;
  install([{ ...search, execute: undefined }], {});
  const replaced = install([search], { result: huge });
  const bounded = await page({ op: 'invoke', name: 'search_conversations', origin: 'https://app.example', fingerprint: listed.tools[0].schemaFingerprint, arguments: {} });
  assert.equal(bounded.result.text.length, 1024);
  assert.equal(bounded.result.items.length, 32);
  assert.equal(Object.hasOwn(bounded.result, 'constructor'), false);
  assert.equal(replaced.executed.length, 1);
});

await check('invoke timeout and failure are dispatched and not retried by the page', async () => {
  const listedFingerprint = nativeToolFingerprint({ ...search, origin: 'https://app.example', annotations: search.annotations, inputSchema: search.inputSchema });
  install([search], { hang: true });
  const timed = await page({ op: 'invoke', name: 'search_conversations', origin: 'https://app.example', fingerprint: listedFingerprint, timeoutMs: 1000, arguments: {} });
  assert.equal(timed.code, 'NATIVE_TOOL_TIMEOUT');
  assert.equal(timed.dispatched, true);
  assert.equal(timed.retry, false);
  assert.equal(timed.state, 'needs_review');
  install([search], { fail: true });
  const failed = await page({ op: 'invoke', name: 'search_conversations', origin: 'https://app.example', fingerprint: listedFingerprint, arguments: {} });
  assert.equal(failed.code, 'NATIVE_TOOL_FAILED');
  assert.equal(failed.dispatched, true);
  assert.equal(failed.retry, false);
  install([search], { throwSync: true });
  const sync = await page({ op: 'invoke', name: 'search_conversations', origin: 'https://app.example', fingerprint: listedFingerprint, arguments: {} });
  assert.equal(sync.dispatched, true);
  const missing = await page({ op: 'invoke', name: 'absent', origin: 'https://app.example', fingerprint: listedFingerprint, arguments: {} });
  assert.equal(missing.code, 'NATIVE_TOOL_NOT_FOUND');
  assert.equal(missing.dispatched, false);
});

await check('watch notifies without approving', async () => {
  delete globalThis.__browserctrlWebmcpWatch;
  const fake = install([search]);
  const watched = await page({ op: 'watch', token: '11111111-1111-1111-1111-111111111111' });
  assert.equal(watched.watching, true);
  fake.listeners.forEach(listener => listener());
  assert.match(fake.attrs['data-browserctrl-webmcp-change'], /^11111111-1111-1111-1111-111111111111:/);
});

await check('native invocation cannot fall through to a local verb or synthesize confirmation', () => {
  const body = runner.slice(runner.indexOf('async runNative('));
  assert.equal(body.includes('this.run('), false);
  assert.equal(body.includes('click_element'), false);
  assert.equal(body.includes('run_site_verb'), false);
  assert.equal(body.includes('sitePlugin'), false);
  assert.match(body, /args\.confirmSensitive === true/);
  const invoke = background.slice(background.indexOf("case 'INVOKE_WEBMCP':"), background.indexOf("case 'SCAN':"));
  assert.match(invoke, /payload\.confirmSensitive === true/);
  assert.equal(invoke.includes('approval'), false);
  const observers = background.slice(background.indexOf('const RECORDING_OBSERVER_ACTIONS'), background.indexOf('const RECORDING_SYSTEM_ACTIONS'));
  assert.match(observers, /DISCOVER_WEBMCP/);
  assert.equal(observers.includes('INVOKE_WEBMCP'), false);
  const mutating = background.slice(background.indexOf('const MUTATING_ACTIONS'), background.indexOf('const RECORDING_OBSERVER_ACTIONS'));
  assert.equal(mutating.includes('INVOKE_WEBMCP'), false);
  assert.equal(panel.includes('innerHTML'), false);
  assert.match(background, /webmcp\|\|/);
  const fixture = fs.readFileSync(new URL('../../tools/fixtures/webmcp/fake-model-context.js', import.meta.url), 'utf8');
  assert.match(fixture, /search_conversations/);
  assert.match(fixture, /send_reply/);
  assert.match(fixture, /__webmcpChangeReply/);
  assert.match(fs.readFileSync(new URL('../../tools/fixtures/webmcp/index.html', import.meta.url), 'utf8'), /toolname="save_search"/);
  assert.match(fs.readFileSync(new URL('../../tools/fixtures/webmcp/changed.html', import.meta.url), 'utf8'), /__webmcpChangeReply/);
});

console.log(checks + ' webmcp adapter checks passed');
