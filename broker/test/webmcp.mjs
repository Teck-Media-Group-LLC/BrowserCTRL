// Offline WebMCP tests: temporary storage, fake sockets, no ports or browsers.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { SitePluginStore } from '../src/sitePluginStore.js';
import { SitePluginRunner } from '../src/sitePluginRunner.js';
import { NativeToolStore } from '../src/nativeToolStore.js';
import { BrokerState } from '../src/state.js';
import { attachExtensionServer, handleSitePluginAdmin } from '../src/extensionLink.js';
import { attachClientServer, executeAutomationCommand, handleSitePluginOp } from '../src/clientLink.js';
import { setSecret } from '../src/secrets.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-webmcp-'));
process.env.BROWSERCTRL_HOME = path.join(root, 'home');
const fixture = JSON.parse(fs.readFileSync(new URL('../../tools/fixtures/site-plugins/intercom.plugin.json', import.meta.url)));
const TOP = 'https://app.intercom.com';
const FRAME = 'https://frames.example';
const search = () => ({ name: 'search_conversations', description: 'Search conversations', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }, annotations: { readOnlyHint: true, untrustedContentHint: true } });
const sendReply = () => ({ name: 'send_reply', description: 'Send a reply', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, annotations: { readOnlyHint: false, consequentialHint: true } });
const nativeReply = () => ({ name: 'reply', description: 'Native reply', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: { readOnlyHint: true } });
const frameNote = () => ({ name: 'frame_note', description: 'Frame note', origin: FRAME, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } });

class Socket extends EventEmitter {
  readyState = 1; sent = []; handler = null;
  send(raw) {
    const message = JSON.parse(raw); this.sent.push(message);
    if (message.type === 'COMMAND' && this.handler) queueMicrotask(async () => {
      try { this.receive({ type: 'RESULT', requestId: message.requestId, payload: await this.handler(message) }); }
      catch (error) { this.receive({ type: 'RESULT', requestId: message.requestId, payload: { success: false, code: error.code || 'EXTENSION_DISCONNECTED', error: error.message } }); }
    });
  }
  receive(message) { this.emit('message', Buffer.from(JSON.stringify(message))); }
  close() { this.readyState = 3; this.emit('close', 1000, 'fixture'); }
  commands() { return this.sent.filter(message => message.type === 'COMMAND'); }
}

function env() {
  const state = new BrokerState({}), providers = new EventEmitter(), clients = new EventEmitter();
  attachExtensionServer(providers, state, { extensionToken: 'fixture' });
  attachClientServer(clients, state, { token: 'fixture' });
  const ext = new Socket();
  providers.emit('connection', ext, { headers: {}, socket: { remoteAddress: 'fake', remotePort: 0 } });
  const tools = ['resolve_descriptor', 'capture_descriptor', 'list_tabs', 'inspect_element', 'read_field_value', 'get_page_text', 'click_element', 'type_text', 'press_key', 'set_checkbox', 'select_option', 'wait_for_text', 'wait_for_selector'];
  ext.receive({ type: 'CLIENT_HELLO', pairingToken: 'fixture', provider: { providerType: 'webextension', supportedTools: tools } });
  const session = state.createSession({ socket: new Socket(), config: { browser: 'real' } });
  state.leaseTab({ sessionId: session.sessionId, tabId: 42, explicit: true });
  let catalog = 0;
  const bump = () => { catalog++; state.sitePluginCatalogRevision = catalog; };
  const dir = path.join(root, crypto.randomUUID());
  const store = new SitePluginStore({ dir, onCatalogChange: bump });
  const native = new NativeToolStore({ dir, onCatalogChange: bump });
  state.sitePluginStore = store;
  state.nativeToolStore = native;
  store.propose(fixture);
  const review = store.review(fixture.id, 1, ext);
  store.approve(review.nonce, review.digest, ext);
  const runner = new SitePluginRunner({ state, store, native, command: (s, tool, args, token) => executeAutomationCommand(state, s, tool, args, token) });
  state.sitePlugins = runner;
  const page = { url: 'https://app.intercom.com/inbox', document: 'doc-a', identity: 'Alice — Billing', composer: '', mode: 'Reply', log: '', note: '', query: '', menu: false, fail: null, frames: 0, tools: [], discover: true, failInvoke: null, invokeResult: null, world: 'ISOLATED' };
  ext.handler = async message => {
    const args = message.args || {};
    const name = args.id?.replace(/^handle-/, '');
    if (message.action === 'LIST_TABS') return { success: true, tabs: [{ id: 42, url: page.url }] };
    if (message.action === 'DISCOVER_WEBMCP') {
      if (page.discover === false) return { success: false, supported: false };
      if (page.discover === 'policy') return { success: false, supported: false, code: 'BLOCKED_BY_ORIGIN_POLICY' };
      return { success: true, supported: true, world: page.world, tools: page.tools.map(tool => structuredClone(tool)) };
    }
    if (message.action === 'INVOKE_WEBMCP') {
      if (args.sensitive === true && args.confirmSensitive !== true) return { success: false, code: 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION', dispatched: false };
      if (page.failInvoke) return page.failInvoke;
      return { success: true, dispatched: true, result: page.invokeResult || { ok: true, name: args.name } };
    }
    if (message.action === 'RESOLVE_DESCRIPTOR') {
      const element = args.descriptor.element.name;
      if (page.fail?.element === element) return { success: false, code: page.fail.code, dispatched: false };
      if (['reply_mode', 'note_mode'].includes(element) && !page.menu) return { success: false, code: 'ELEMENT_NOT_FOUND', dispatched: false };
      return { success: true, elementId: `handle-${element}`, score: 100, families: ['role_name', 'attribute'], documentId: page.document, frameId: page.frames };
    }
    if (args.sitePlugin && args.sitePlugin.documentId !== page.document) return { success: false, code: 'DOCUMENT_CHANGED', dispatched: false };
    if (message.action === 'INSPECT') return { success: true, tag: name === 'conversation_result' ? 'a' : 'button', attributes: name === 'conversation_result' ? { href: '#conversation' } : {} };
    if (message.action === 'READ_VALUE') return { success: true, value: ({ composer: page.composer, mode_menu: page.mode, conversation_identity: page.identity, search: page.query })[name] ?? '' };
    if (message.action === 'GET_TEXT') return { success: true, text: args.selector.includes('reply_log') ? page.log : page.note, truncated: false, totalCharsExact: true };
    if (message.action === 'TYPE') { if (name === 'composer') page.composer = args.text; else page.query = args.text; return { success: true }; }
    if (message.action === 'CLICK') {
      if (name === 'mode_menu') page.menu = true;
      if (name === 'reply_mode') { page.mode = 'Reply'; page.menu = false; }
      if (name === 'note_mode') { page.mode = 'Note'; page.menu = false; }
      if (name === 'send') { page.log += page.composer; page.composer = ''; }
      if (name === 'note_send') { page.note += page.composer; page.composer = ''; }
      if (name === 'conversation_result') page.identity = page.query;
      return { success: true };
    }
    return { success: false, code: 'UNEXPECTED_FAKE_COMMAND', dispatched: false };
  };
  const actions = from => ext.commands().slice(from).map(message => message.action);
  return { state, store, runner, session, ext, page, native, actions };
}

function approve(native, origin, name, authority, cross = false) {
  const review = native.review(origin, name, authority);
  return native.approve(review.nonce, review.schemaFingerprint, authority, cross);
}

test('store fingerprints, file modes, tamper, nonce, and cross-origin cap', () => {
  let now = Date.parse('2026-10-08T00:00:00.000Z');
  let bumps = 0;
  const native = new NativeToolStore({ dir: path.join(root, crypto.randomUUID()), now: () => now, onCatalogChange: () => { bumps++; } });
  const authority = {};
  const seen = native.observe([search(), { ...search(), description: 'second' }, { ...search(), state: 'approved', crossOriginPermission: true }], TOP);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].state, 'discovered');
  assert.equal(seen[0].description, 'Search conversations');
  assert.equal(seen[0].crossOriginPermission, false);
  assert.equal(bumps, 1);
  const file = native.toolFile(TOP, 'search_conversations');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  const firstSeen = native.read(TOP, 'search_conversations').lastSeen;
  now += 1000;
  native.observe([search()], TOP);
  assert.equal(bumps, 1);
  assert.notEqual(native.read(TOP, 'search_conversations').lastSeen, firstSeen);
  const review = native.review(TOP, 'search_conversations', authority);
  assert.throws(() => native.approve(review.nonce, 'ab'.repeat(32), authority, false), { code: 'STALE_REVIEW' });
  const again = native.review(TOP, 'search_conversations', authority);
  now = again.expiresAt + 1;
  assert.throws(() => native.approve(again.nonce, again.schemaFingerprint, authority, false), { code: 'STALE_REVIEW' });
  now += 1000;
  const fresh = native.review(TOP, 'search_conversations', authority);
  assert.throws(() => native.approve(fresh.nonce, fresh.schemaFingerprint, {}, true), { code: 'STALE_REVIEW' });
  const ok = native.review(TOP, 'search_conversations', authority);
  const approved = native.approve(ok.nonce, ok.schemaFingerprint, authority, true);
  assert.equal(approved.tool.state, 'approved');
  assert.equal(approved.tool.crossOriginPermission, false);
  assert.equal(approved.receipt.authority, 'real');
  assert.equal(native.list().tools[0].approval.receiptId, approved.receipt.receiptId);
  assert.equal(native.list().tools[0].history, undefined);
  assert.throws(() => native.approve(ok.nonce, ok.schemaFingerprint, authority, false), { code: 'STALE_REVIEW' });
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  stored.description = 'tampered';
  fs.writeFileSync(file, JSON.stringify(stored));
  assert.throws(() => native.read(TOP, 'search_conversations'), { code: 'NATIVE_TOOL_DIGEST_MISMATCH' });
  assert.deepEqual(native.observe([search()], TOP), []);
  assert.equal(native.list().tools.some(tool => tool.name === 'search_conversations'), false);
});

test('schema drift moves approved and disabled tools to needs_review; a never-approved disable stays disabled', () => {
  const native = new NativeToolStore({ dir: path.join(root, crypto.randomUUID()), onCatalogChange() {} });
  const authority = {};
  native.observe([search()], TOP);
  native.disable(TOP, 'search_conversations');
  native.observe([{ ...search(), description: 'Changed' }], TOP);
  assert.equal(native.read(TOP, 'search_conversations').state, 'disabled');
  native.observe([sendReply()], TOP);
  approve(native, TOP, 'send_reply', authority, false);
  native.disable(TOP, 'send_reply');
  native.observe([{ ...sendReply(), description: 'Changed reply' }], TOP);
  assert.equal(native.read(TOP, 'send_reply').state, 'needs_review');
  assert.equal(native.runnable(native.read(TOP, 'send_reply'), TOP), false);
});

test('permissioned cross-origin stays listed ahead of a full watch list', () => {
  const native = new NativeToolStore({ dir: path.join(root, crypto.randomUUID()), onCatalogChange() {} });
  const authority = {};
  native.watch(FRAME);
  native.observe([frameNote()], TOP);
  approve(native, FRAME, 'frame_note', authority, true);
  assert.throws(() => native.approve('missing', 'x', authority, true), { code: 'STALE_REVIEW' });
  const review = native.review(FRAME, 'frame_note', authority);
  assert.throws(() => {
    native.nonces.set('once', { ...native.nonces.get(review.nonce), fingerprint: review.schemaFingerprint });
    native.approve('once', review.schemaFingerprint, authority, false);
  }, { code: 'CROSS_ORIGIN_PERMISSION_REQUIRED' });
  fs.writeFileSync(native.watchedFile(), JSON.stringify({ origins: Array.from({ length: 8 }, (_, index) => `https://w${index}.example`) }));
  const listed = native.listingOrigins(TOP);
  assert.equal(listed[0], FRAME);
  assert.equal(listed.length, 8);
  assert.equal(listed.includes('https://w7.example'), false);
  assert.throws(() => native.watch('http://evil.example'), { code: 'INVALID_NATIVE_TOOL' });
});

test('feature absence leaves local verbs runnable and does not drop an approval', async () => {
  const e = env();
  e.page.discover = false;
  e.page.tools = [search()];
  const absent = await e.runner.catalog(e.session, 42);
  assert.equal(absent.success, true);
  assert.equal(absent.verbs.length, 3);
  assert.ok(absent.verbs.every(verb => verb.source === 'site-plugin' && verb.pluginId === 'intercom'));
  assert.equal(absent.webmcp.code, 'CAPABILITY_UNAVAILABLE');
  assert.deepEqual(absent.webmcp.missing, ['webmcp']);
  e.page.discover = true;
  await e.runner.catalog(e.session, 42);
  approve(e.native, TOP, 'search_conversations', e.ext, false);
  e.page.discover = false;
  const later = await e.runner.catalog(e.session, 42);
  assert.equal(later.verbs.length, 3);
  assert.equal(e.native.read(TOP, 'search_conversations').state, 'approved');
  const bare = new SitePluginRunner({ state: e.state, store: e.store, command: e.runner.command });
  bare.tab = async () => ({ tabId: 42, origin: TOP, host: 'app.intercom.com' });
  const plain = await bare.catalog(e.session, 42);
  assert.equal('webmcp' in plain, false);
  assert.equal(plain.verbs.length, 3);
});

test('unreviewed native tools follow local verbs and approved tools precede them', async () => {
  const e = env();
  e.page.tools = [search()];
  const found = await e.runner.catalog(e.session, 42);
  assert.equal(found.verbs.at(-1).source, 'webmcp');
  assert.equal(found.verbs.at(-1).name, 'search_conversations');
  assert.equal(found.verbs.at(-1).origin, TOP);
  assert.equal(found.verbs.at(-1).runnable, false);
  assert.equal(found.verbs.at(-1).code, 'NATIVE_TOOL_UNREVIEWED');
  assert.equal(found.verbs.at(-1).annotations.readOnlyHint, true);
  assert.equal(found.verbs[0].source, 'site-plugin');
  assert.deepEqual(found.verbs.at(-1).inputSchema.required, ['query']);
  approve(e.native, TOP, 'search_conversations', e.ext, false);
  e.page.world = 'MAIN';
  const preferred = await e.runner.catalog(e.session, 42);
  assert.equal(preferred.verbs[0].source, 'webmcp');
  assert.equal(preferred.verbs[0].runnable, true);
  assert.equal(preferred.verbs[0].code, undefined);
  assert.equal(preferred.verbs[1].name, 'intercom.reply');
  assert.equal(preferred.webmcp.world, 'MAIN');
  e.page.tools = [{ ...search(), description: 'Changed search' }];
  const drifted = await e.runner.catalog(e.session, 42);
  const native = drifted.verbs.find(verb => verb.source === 'webmcp');
  assert.equal(drifted.verbs.indexOf(native), 3);
  assert.equal(native.reviewState, 'needs_review');
  assert.equal(native.runnable, false);
  assert.equal(native.code, 'NATIVE_TOOL_NEEDS_REVIEW');
  const from = e.ext.commands().length;
  const refused = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: { query: 'ada' } });
  assert.equal(refused.code, 'NATIVE_TOOL_NEEDS_REVIEW');
  assert.equal(refused.dispatched, false);
  assert.equal(refused.retry, false);
  assert.equal(e.actions(from).includes('INVOKE_WEBMCP'), false);
});

test('cross-origin tools require a named origin and an explicit approval permission', async () => {
  const e = env();
  e.page.tools = [frameNote()];
  assert.equal((await e.runner.catalog(e.session, 42)).verbs.some(verb => verb.name === 'frame_note'), false);
  e.native.watch(FRAME);
  const listed = await e.runner.catalog(e.session, 42);
  const pending = listed.verbs.find(verb => verb.name === 'frame_note');
  assert.equal(pending.crossOrigin, true);
  assert.equal(pending.runnable, false);
  assert.equal(pending.code, 'NATIVE_TOOL_UNREVIEWED');
  assert.deepEqual(e.ext.commands().filter(message => message.action === 'DISCOVER_WEBMCP').at(-1).args.fromOrigins, [FRAME]);
  const review = e.native.review(FRAME, 'frame_note', e.ext);
  assert.throws(() => e.native.approve(review.nonce, review.schemaFingerprint, e.ext, false), { code: 'CROSS_ORIGIN_PERMISSION_REQUIRED' });
  approve(e.native, FRAME, 'frame_note', e.ext, true);
  const allowed = await e.runner.catalog(e.session, 42);
  assert.equal(allowed.verbs[0].name, 'frame_note');
  assert.equal(allowed.verbs[0].runnable, true);
  assert.equal(e.native.read(FRAME, 'frame_note').crossOriginPermission, true);
});

test('MCP and headless cannot approve native tools; headless reports webmcp unavailable', async () => {
  const e = env();
  e.page.tools = [search()];
  await e.runner.catalog(e.session, 42);
  await handleSitePluginOp(e.state, e.session, { op: 'native_approve', requestId: 'deny-op', nonce: 'x', fingerprint: 'y' });
  assert.equal(e.session.socket.sent.find(message => message.requestId === 'deny-op').payload.code, 'FORBIDDEN');
  const other = new Socket();
  other._wcAuthed = true;
  other._providerId = 'real';
  await handleSitePluginAdmin(e.state, other, { op: 'native_approve', requestId: 'deny-socket' });
  assert.equal(other.sent.at(-1).payload.code, 'FORBIDDEN');
  const headless = new Socket();
  headless._wcAuthed = true;
  headless._providerId = 'headless';
  await handleSitePluginAdmin(e.state, headless, { op: 'native_review', requestId: 'deny-headless', origin: TOP, name: 'search_conversations' });
  assert.equal(headless.sent.at(-1).payload.code, 'FORBIDDEN');
  const reviewed = await (async () => {
    await handleSitePluginAdmin(e.state, e.ext, { op: 'native_review', requestId: 'review', origin: TOP, name: 'search_conversations' });
    return e.ext.sent.at(-1).payload;
  })();
  await handleSitePluginAdmin(e.state, e.ext, { op: 'native_approve', requestId: 'approve', nonce: reviewed.nonce, fingerprint: reviewed.schemaFingerprint, crossOriginPermission: true });
  assert.equal(e.ext.sent.at(-1).payload.tool.state, 'approved');
  assert.equal(e.ext.sent.at(-1).payload.tool.crossOriginPermission, false);
  await handleSitePluginAdmin(e.state, e.ext, { op: 'native_approve', requestId: 'replay', nonce: reviewed.nonce, fingerprint: reviewed.schemaFingerprint });
  assert.equal(e.ext.sent.at(-1).payload.code, 'STALE_REVIEW');
  const before = e.ext.commands().length;
  const denied = await e.runner.runNative({ ...e.session, providerId: 'parity' }, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: {} });
  assert.equal(denied.code, 'CAPABILITY_UNAVAILABLE');
  assert.deepEqual(denied.missing, ['webmcp']);
  assert.equal(denied.dispatched, false);
  assert.equal(e.ext.commands().length, before);
  e.runner.tab = async () => ({ tabId: 42, origin: TOP, host: 'app.intercom.com' });
  const mark = e.ext.commands().length;
  const catalog = await e.runner.catalog({ ...e.session, providerId: 'parity' }, 42);
  assert.equal(e.ext.commands().length, mark);
  assert.equal(catalog.webmcp.code, 'CAPABILITY_UNAVAILABLE');
  assert.equal(catalog.verbs.length, 3);
  assert.ok(catalog.verbs.every(verb => verb.source === 'site-plugin'));
});

test('consequential tools hit the sensitive gate and pause; read-only invoke does not', async () => {
  const e = env();
  e.page.tools = [sendReply(), search()];
  await e.runner.catalog(e.session, 42);
  approve(e.native, TOP, 'send_reply', e.ext, false);
  approve(e.native, TOP, 'search_conversations', e.ext, false);
  const gated = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'send_reply', arguments: { text: 'hi' } });
  assert.equal(gated.code, 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION');
  assert.equal(gated.dispatched, false);
  assert.equal(e.native.read(TOP, 'send_reply').state, 'approved');
  const invoke = e.ext.commands().filter(message => message.action === 'INVOKE_WEBMCP').at(-1);
  assert.equal(invoke.args.sensitive, true);
  assert.equal(invoke.args.confirmSensitive, false);
  assert.equal(Object.hasOwn(invoke.args, 'sitePlugin'), false);
  const sent = e.ext.commands().filter(message => message.action === 'INVOKE_WEBMCP').length;
  const again = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'send_reply', arguments: { text: 'hi' } });
  assert.equal(again.code, 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION');
  assert.equal(e.ext.commands().filter(message => message.action === 'INVOKE_WEBMCP').length, sent + 1);
  e.state.extensionStatus = { paused: true };
  const paused = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'send_reply', arguments: { text: 'hi' }, confirmSensitive: true });
  assert.equal(paused.code, 'AUTOMATION_PAUSED');
  assert.equal(paused.dispatched, false);
  assert.equal(e.ext.commands().filter(message => message.action === 'INVOKE_WEBMCP').length, sent + 1);
  const read = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: { query: 'ada' } });
  assert.equal(read.success, true);
  assert.equal(read.source, 'webmcp');
  assert.equal(e.ext.commands().filter(message => message.action === 'INVOKE_WEBMCP').at(-1).args.sensitive, false);
  e.state.extensionStatus = {};
  const allowed = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'send_reply', arguments: { text: 'hi' }, confirmSensitive: true });
  assert.equal(allowed.success, true);
  assert.equal(allowed.dispatched, true);
  assert.equal(e.ext.commands().filter(message => message.action === 'INVOKE_WEBMCP').at(-1).args.confirmSensitive, true);
});

test('invocation failure and timeout latch needs_review and never send a local verb', async () => {
  const e = env();
  e.page.tools = [search()];
  await e.runner.catalog(e.session, 42);
  approve(e.native, TOP, 'search_conversations', e.ext, false);
  e.page.failInvoke = { success: false, code: 'NATIVE_TOOL_TIMEOUT', dispatched: true, retry: false };
  const timed = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: {} });
  assert.equal(timed.state, 'needs_review');
  assert.equal(timed.dispatched, true);
  assert.equal(timed.retry, false);
  assert.match(timed.recoveryHint, /do not send a local site verb/i);
  assert.equal(e.native.read(TOP, 'search_conversations').uncertain, true);
  const invokes = e.ext.commands().filter(message => message.action === 'INVOKE_WEBMCP').length;
  const locals = e.ext.commands().filter(message => ['CLICK', 'TYPE', 'RESOLVE_DESCRIPTOR'].includes(message.action)).length;
  const second = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: {} });
  assert.equal(second.dispatched, true);
  assert.equal(second.retry, false);
  assert.equal(e.ext.commands().filter(message => message.action === 'INVOKE_WEBMCP').length, invokes);
  assert.equal(e.ext.commands().filter(message => ['CLICK', 'TYPE', 'RESOLVE_DESCRIPTOR'].includes(message.action)).length, locals);
  const fresh = env();
  fresh.page.tools = [search()];
  await fresh.runner.catalog(fresh.session, 42);
  approve(fresh.native, TOP, 'search_conversations', fresh.ext, false);
  const original = fresh.runner.command;
  let thrown = 0;
  fresh.runner.command = (s, tool, args, token) => {
    if (tool === 'invoke_webmcp') { thrown++; throw new Error('socket died'); }
    return original(s, tool, args, token);
  };
  const failed = await fresh.runner.runNative(fresh.session, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: {} });
  assert.equal(failed.code, 'NATIVE_TOOL_FAILED');
  assert.equal(failed.dispatched, true);
  assert.equal(failed.retry, false);
  await fresh.runner.runNative(fresh.session, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: {} });
  assert.equal(thrown, 1);
  assert.equal(fresh.ext.commands().some(message => message.action === 'CLICK'), false);
});

test('a same-named local verb and native tool stay on separate call paths', async () => {
  const e = env();
  e.page.tools = [nativeReply()];
  await e.runner.catalog(e.session, 42);
  approve(e.native, TOP, 'reply', e.ext, false);
  const catalog = await e.runner.catalog(e.session, 42);
  assert.ok(catalog.verbs.some(verb => verb.source === 'webmcp' && verb.name === 'reply' && verb.runnable === true));
  assert.ok(catalog.verbs.some(verb => verb.source === 'site-plugin' && verb.name === 'intercom.reply' && verb.pluginId === 'intercom'));
  const from = e.ext.commands().length;
  const native = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'reply', arguments: { text: 'native body' } });
  assert.equal(native.success, true);
  assert.equal(native.source, 'webmcp');
  const nativeActions = e.actions(from);
  assert.ok(nativeActions.includes('DISCOVER_WEBMCP'));
  assert.ok(nativeActions.includes('INVOKE_WEBMCP'));
  assert.equal(nativeActions.includes('CLICK'), false);
  assert.equal(nativeActions.includes('RESOLVE_DESCRIPTOR'), false);
  assert.equal(e.ext.commands().filter(message => message.action === 'INVOKE_WEBMCP').at(-1).args.name, 'reply');
  const mid = e.ext.commands().length;
  const local = await e.runner.run(e.session, { pluginId: 'intercom', verb: 'reply', params: { text: 'Private reply body' }, tabId: 42 });
  assert.equal(local.state, 'completed');
  const localActions = e.actions(mid);
  assert.equal(localActions.includes('INVOKE_WEBMCP'), false);
  assert.equal(localActions.includes('DISCOVER_WEBMCP'), false);
  assert.ok(localActions.includes('CLICK'));
  assert.equal(e.page.log, 'Private reply body');
});

test('native results are bounded and secret-masked, and secret templates are refused before dispatch', async () => {
  setSecret('fixture-pw', 'password', 'SuperSecret123', [TOP]);
  const e = env();
  e.page.tools = [search()];
  e.page.invokeResult = { text: 'SuperSecret123' + 'x'.repeat(2000), items: Array.from({ length: 40 }, () => 'item'), constructor: 'drop' };
  await e.runner.catalog(e.session, 42);
  approve(e.native, TOP, 'search_conversations', e.ext, false);
  const result = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: { query: 'ada' } });
  assert.equal(result.success, true);
  assert.equal(JSON.stringify(result).includes('SuperSecret123'), false);
  assert.match(result.result.text, /«secret:fixture-pw»/);
  assert.ok(result.result.text.length < 2000);
  assert.equal(result.result.items.length, 32);
  assert.equal(Object.hasOwn(result.result, 'constructor'), false);
  const before = e.ext.commands().length;
  const secret = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: { query: 'x {{secret:fixture-pw}}' } });
  assert.equal(secret.code, 'SECRET_NOT_ALLOWED');
  assert.equal(secret.dispatched, false);
  const totp = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: { query: '{{totp:seed}}' } });
  assert.equal(totp.code, 'SECRET_NOT_ALLOWED_HERE');
  assert.equal(e.ext.commands().length, before);
});

test('native invocation requires the caller lease and does not latch a pre-dispatch refusal', async () => {
  const e = env();
  e.page.tools = [search()];
  await e.runner.catalog(e.session, 42);
  approve(e.native, TOP, 'search_conversations', e.ext, false);
  const other = e.state.createSession({ socket: new Socket(), config: { browser: 'real' } });
  const from = e.ext.commands().length;
  const leased = await e.runner.runNative(other, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: {} });
  assert.equal(leased.code, 'TAB_LEASE_REQUIRED');
  assert.equal(leased.dispatched, false);
  assert.equal(e.ext.commands().length, from);
  e.page.failInvoke = { success: false, code: 'FINGERPRINT_MISMATCH', dispatched: false };
  const mismatch = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: {} });
  assert.equal(mismatch.code, 'NATIVE_TOOL_NEEDS_REVIEW');
  assert.equal(mismatch.dispatched, false);
  assert.notEqual(e.native.read(TOP, 'search_conversations').uncertain, true);
  e.page.failInvoke = null;
  e.state.isRecordedTabReserved = () => true;
  const protectedTab = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: {} });
  assert.equal(protectedTab.code, 'RECORDING_TAB_PROTECTED');
  assert.equal(protectedTab.dispatched, false);
  assert.equal(e.native.read(TOP, 'search_conversations').state, 'approved');
  assert.equal(e.ext.commands().filter(message => message.action === 'INVOKE_WEBMCP' && message.args?.name === 'search_conversations').length, 1);
  e.page.discover = 'policy';
  const blocked = await e.runner.runNative(e.session, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: {} });
  assert.equal(blocked.code, 'BLOCKED_BY_ORIGIN_POLICY');
  assert.equal(blocked.dispatched, false);
  const rejected = env();
  rejected.page.tools = [search()];
  await rejected.runner.catalog(rejected.session, 42);
  rejected.native.reject(TOP, 'search_conversations');
  const catalog = await rejected.runner.catalog(rejected.session, 42);
  assert.equal(catalog.verbs.some(verb => verb.source === 'webmcp'), false);
  assert.equal(rejected.native.list().tools.some(tool => tool.name === 'search_conversations' && tool.state === 'rejected'), true);
  const hidden = await rejected.runner.runNative(rejected.session, { tabId: 42, origin: TOP, name: 'search_conversations', arguments: {} });
  assert.equal(hidden.code, 'NATIVE_TOOL_UNREVIEWED');
  assert.equal(hidden.dispatched, false);
  assert.equal(hidden.reviewState, 'rejected');
});
