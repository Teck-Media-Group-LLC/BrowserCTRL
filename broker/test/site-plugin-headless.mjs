// Offline only: temporary storage and EventEmitter sockets. No ports, browsers, or ~/.browserctrl.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { SitePluginStore } from '../src/sitePluginStore.js';
import { SitePluginRunner } from '../src/sitePluginRunner.js';
import { BrokerState } from '../src/state.js';
import { attachExtensionServer, handleSitePluginAdmin } from '../src/extensionLink.js';
import { executeAutomationCommand, handleSitePluginOp } from '../src/clientLink.js';
import { setSecret } from '../src/secrets.js';
import { toolListChangeNotifier } from '../../mcp-server/src/providerTools.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-site-plugin-headless-'));
process.env.BROWSERCTRL_HOME = path.join(root, 'home');
const fixture = JSON.parse(fs.readFileSync(new URL('../../tools/fixtures/site-plugins/intercom.plugin.json', import.meta.url)));
const FULL = ['resolve_descriptor', 'capture_descriptor', 'inspect_descriptor', 'page_identity', 'list_tabs', 'inspect_element', 'read_field_value', 'get_page_text', 'click_element', 'type_text', 'press_key', 'set_checkbox', 'select_option', 'wait_for_text', 'wait_for_selector'];
const clone = value => structuredClone(value);

class Socket extends EventEmitter {
  readyState = 1;
  sent = [];
  handler = null;
  send(raw) {
    const message = JSON.parse(raw);
    this.sent.push(message);
    if (message.type === 'COMMAND' && this.handler) queueMicrotask(async () => {
      try {
        const result = await this.handler(message);
        this.receive({ type: 'RESULT', requestId: message.requestId, payload: result });
      } catch (error) {
        this.receive({ type: 'RESULT', requestId: message.requestId, payload: { success: false, code: error.code || 'EXTENSION_DISCONNECTED', error: error.message } });
      }
    });
  }
  receive(message) { this.emit('message', Buffer.from(JSON.stringify(message))); }
  close() { this.readyState = 3; this.emit('close', 1000, 'fixture'); }
  commands() { return this.sent.filter(message => message.type === 'COMMAND'); }
}

function env({ tools = FULL, definition = fixture } = {}) {
  const state = new BrokerState({});
  const providers = new EventEmitter();
  attachExtensionServer(providers, state, { extensionToken: 'fixture' });
  const real = new Socket();
  providers.emit('connection', real, { headers: {}, socket: { remoteAddress: 'fake', remotePort: 0 } });
  real.receive({ type: 'CLIENT_HELLO', pairingToken: 'fixture', provider: { providerType: 'webextension', supportedTools: FULL } });
  const head = new Socket();
  providers.emit('connection', head, { headers: {}, socket: { remoteAddress: 'fake', remotePort: 0 } });
  head.receive({ type: 'CLIENT_HELLO', pairingToken: 'fixture', provider: { providerType: 'playwright', providerId: 'parity', executionMode: 'headless', supportedTools: tools } });
  const session = state.createSession({ config: { browser: 'parity' }, socket: new Socket() });
  session.executionContextId = 'ctx-parity';
  session.knownTabIds.add(7);
  assert.equal(state.leaseTab({ sessionId: session.sessionId, tabId: 7, explicit: true }).ok, true);
  const handle = state.tabHandle(session, 7);
  const store = new SitePluginStore({
    dir: path.join(root, crypto.randomUUID()),
    onCatalogChange: () => { state.sitePluginCatalogRevision = (state.sitePluginCatalogRevision || 0) + 1; },
  });
  state.sitePluginStore = store;
  store.propose(definition);
  const review = store.review(definition.id, 1, real);
  store.approve(review.nonce, review.digest, real);
  const page = { url: 'https://app.intercom.com/inbox', document: 'doc-a', identity: 'Alice — Billing', composer: '', mode: 'Reply', log: '', note: '', query: '', menu: false, shiftOnList: false, dropOnList: false, pauseClick: false, sensitiveClick: false, shiftOnClick: false };
  const captured = () => ({ success: true, element: clone(fixture.elements.inbox), origin: 'https://app.intercom.com', documentId: page.document, frameId: 0 });
  head.handler = async message => {
    if (page.hook) { const hooked = await page.hook(message); if (hooked) return hooked; }
    if (page.shiftOnList && message.action === 'LIST_TABS') session.executionContextId = 'ctx-shifted';
    if (page.dropOnList && message.action === 'LIST_TABS') head.readyState = 3;
    const name = message.args?.id?.replace(/^handle-/, '');
    if (message.action === 'LIST_TABS') return { success: true, tabs: [{ id: 7, url: page.url }] };
    if (message.action === 'CAPTURE_DESCRIPTOR') return captured();
    if (message.action === 'RESOLVE_DESCRIPTOR') {
      const element = message.args.descriptor.element.name;
      if (['reply_mode', 'note_mode'].includes(element) && !page.menu) return { success: false, code: 'ELEMENT_NOT_FOUND', dispatched: false };
      return { success: true, elementId: `handle-${element}`, score: 100, families: ['role_name', 'attribute'], documentId: page.document, frameId: 0 };
    }
    if (message.args?.sitePlugin && message.args.sitePlugin.documentId !== page.document) return { success: false, code: 'DOCUMENT_CHANGED', dispatched: false };
    if (message.action === 'INSPECT') return { success: true, tag: name === 'conversation_result' ? 'a' : 'button', attributes: name === 'conversation_result' ? { href: '#conversation' } : {} };
    if (message.action === 'READ_VALUE') return { success: true, value: ({ composer: page.composer, mode_menu: page.mode, conversation_identity: page.identity, search: page.query })[name] ?? '' };
    if (message.action === 'GET_TEXT') return { success: true, text: message.args.selector.includes('reply_log') ? page.log : page.note, truncated: false, totalCharsExact: true };
    if (message.action === 'TYPE') {
      if (name === 'composer') page.composer = message.args.text;
      else page.query = message.args.text;
      return { success: true };
    }
    if (message.action === 'CLICK') {
      if (page.pauseClick) return { success: false, code: 'AUTOMATION_PAUSED', dispatched: false };
      if (page.sensitiveClick) return { success: false, code: 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION', dispatched: false, error: 'Refusing sensitive click' };
      if (page.shiftOnClick && name === 'mode_menu') session.executionContextId = 'ctx-shifted';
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
  real.handler = async message => (message.action === 'CAPTURE_DESCRIPTOR' ? captured() : { success: false, code: 'UNEXPECTED_REAL_COMMAND', dispatched: false });
  const runner = new SitePluginRunner({ state, store, command: (s, tool, args, token) => executeAutomationCommand(state, s, tool, args, token) });
  state.sitePlugins = runner;
  return { state, store, runner, session, head, real, page, handle };
}

const clicks = env => env.head.commands().filter(message => message.action === 'CLICK');
const reply = (env, params = { text: 'Private reply body' }) => env.runner.run(env.session, { pluginId: 'intercom', verb: 'reply', params, tabId: env.handle });

test('missing and excluded tools block before any browser command', async () => {
  const tools = FULL.filter(tool => tool !== 'click_element').concat(['evaluate_script', 'upload_file']);
  const e = env({ tools });
  const synthetic = e.runner.availability(e.session, { steps: [{ tool: 'evaluate_script' }, { tool: 'upload_file' }, { tool: 'click_element' }], guards: [], postconditions: [] });
  assert.equal(synthetic.available, false);
  assert.equal(synthetic.code, 'CAPABILITY_UNAVAILABLE');
  for (const tool of ['evaluate_script', 'upload_file', 'click_element']) assert.ok(synthetic.missing.includes(tool));
  const before = e.head.commands().length;
  const run = await reply(e, { text: 'x' });
  assert.equal(run.code, 'CAPABILITY_UNAVAILABLE');
  assert.equal(run.state, 'blocked');
  assert.ok(run.missing.includes('click_element'));
  assert.equal(e.head.commands().length, before);
  assert.equal(e.session.activeCommands, 0);
  assert.equal(clicks(e).length, 0);
});

test('catalog reports the session provider and filters capability and origin', async () => {
  const e = env();
  const catalog = await e.runner.catalog(e.session, e.handle);
  assert.equal(catalog.provider, 'parity');
  assert.equal(catalog.verbs.length, 3);
  assert.ok(catalog.verbs.every(verb => verb.availability.available));
  e.session.capabilities = { supportedTools: ['list_tabs'] };
  const narrowed = await e.runner.catalog(e.session, e.handle);
  assert.ok(narrowed.verbs.every(verb => verb.availability.code === 'CAPABILITY_UNAVAILABLE' && verb.availability.missing.includes('resolve_descriptor')));
  e.page.url = 'https://elsewhere.com';
  assert.equal((await e.runner.catalog(e.session, e.handle)).verbs.length, 0);
});

test('headless capture proposes as agent and the picker stays on the real socket', async () => {
  const e = env();
  const proposed = await e.runner.op('propose_site_element', { pluginId: 'intercom', name: 'captured_box', baseRevision: 1, tabId: e.handle, elementId: 'el-1', reason: 'seen' }, e.session);
  assert.equal(proposed.provenance.source, 'agent');
  assert.equal(proposed.revision, 2);
  assert.equal(e.store.active('intercom').revision, 1);
  assert.equal(e.head.commands().filter(message => message.action === 'CAPTURE_DESCRIPTOR').length, 1);
  const headCommands = e.head.commands().length;
  await handleSitePluginAdmin(e.state, e.real, { op: 'propose_picked', requestId: 'pick', pluginId: 'intercom', name: 'picked_box', baseRevision: 2, tabId: 7, elementId: 'el-2', reason: 'Picked in the side panel' });
  const picked = e.real.sent.find(message => message.requestId === 'pick');
  assert.equal(picked.payload.provenance.source, 'picker');
  assert.equal(e.real.commands().every(message => message.brokerSession.providerId === 'real'), true);
  assert.equal(e.head.commands().length, headCommands);
  assert.equal(e.store.active('intercom').revision, 1);
});

test('execution context change blocks before mutation and is not replayed', async () => {
  const e = env();
  e.page.shiftOnList = true;
  const before = e.head.commands().length;
  const run = await reply(e);
  assert.equal(run.code, 'PROVIDER_CHANGED');
  assert.equal(run.state, 'blocked');
  assert.equal(clicks(e).length, 0);
  const after = e.head.commands().length;
  assert.ok(after > before);
  await e.runner.op('get_site_verb_run', { runId: run.runId }, e.session);
  assert.equal(e.head.commands().length, after);
});

test('execution context change during a click needs review and is not replayed', async () => {
  const e = env();
  e.page.shiftOnClick = true;
  const run = await reply(e);
  assert.equal(run.code, 'PROVIDER_CHANGED');
  assert.equal(run.state, 'needs_review');
  assert.equal(clicks(e).length, 1);
  const after = e.head.commands().length;
  await e.runner.op('get_site_verb_run', { runId: run.runId }, e.session);
  assert.equal(e.head.commands().length, after);
  assert.equal(e.page.log, '');
});

test('disconnect without a generation bump is provider unavailable and does not click', async () => {
  const e = env();
  e.page.dropOnList = true;
  const run = await reply(e);
  assert.equal(run.code, 'PROVIDER_UNAVAILABLE');
  assert.equal(run.state, 'blocked');
  assert.equal(clicks(e).length, 0);
});

test('scope, pause, sensitive, and empty-composer guards match on headless', async () => {
  const scope = env();
  scope.page.url = 'https://elsewhere.com';
  const refused = await reply(scope);
  assert.equal(refused.code, 'SITE_SCOPE_MISMATCH');
  assert.equal(refused.state, 'blocked');
  assert.equal(clicks(scope).length, 0);

  const paused = env();
  paused.page.pauseClick = true;
  const pause = await reply(paused);
  assert.equal(pause.code, 'AUTOMATION_PAUSED');
  assert.equal(pause.state, 'blocked');
  assert.notEqual(pause.state, 'needs_review');

  const sensitive = env();
  sensitive.page.sensitiveClick = true;
  const confirmation = await reply(sensitive);
  assert.equal(confirmation.code, 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION');
  assert.equal(confirmation.state, 'blocked');
  assert.equal(confirmation.dispatched, false);
  assert.ok(sensitive.head.commands().every(message => !Object.hasOwn(message.args || {}, 'confirmSensitive') && !Object.hasOwn(message, 'confirmSensitive')));

  const draft = env();
  draft.page.composer = 'Draft';
  const empty = await reply(draft);
  assert.equal(empty.code, 'CHECK_FAILED');
  assert.equal(empty.state, 'blocked');
  assert.equal(clicks(draft).length, 0);
});

test('secret templates are substituted only on the provider wire and stay out of the journal', async () => {
  const definition = clone(fixture);
  const step = definition.verbs.reply.steps.find(item => item.key === 'type_reply');
  step.args.text = '{{secret:parity-pw}}';
  step.after = [{ tool: 'read_field_value', element: 'composer', path: 'value', op: 'exists' }];
  // Composer evidence is the masked secret, so send checks cannot expect the unused param.
  const send = definition.verbs.reply.steps.find(item => item.key === 'send_reply');
  send.before = send.before.map(check => (
    check.element === 'composer' && check.op === 'equals'
      ? { tool: 'read_field_value', element: 'composer', path: 'value', op: 'exists' }
      : check
  ));
  send.after = send.after.map(check => (
    check.op === 'newIncludes'
      ? { tool: 'get_page_text', element: 'reply_log', path: 'text', op: 'exists' }
      : check
  ));
  definition.verbs.reply.postconditions = [
    { tool: 'get_page_text', element: 'reply_log', path: 'text', op: 'exists' },
    { tool: 'read_field_value', element: 'composer', path: 'value', op: 'equals', value: '' },
  ];
  setSecret('parity-pw', 'password', 's3cret-value', ['https://app.intercom.com']);
  const e = env({ definition });
  const run = await reply(e, { text: 'unused-body' });
  assert.equal(run.state, 'completed', JSON.stringify({ code: run.code, error: run.error, state: run.state }));
  const typed = e.head.commands().find(message => message.action === 'TYPE' && message.args?.text);
  assert.equal(typed.args.text, 's3cret-value');
  assert.ok(typed.args._secretGuards.some(guard => guard.name === 'parity-pw' && guard.origins.includes('https://app.intercom.com')));
  const journal = e.store.getRun(run.runId);
  assert.equal(JSON.stringify(run).includes('s3cret-value'), false);
  assert.equal(JSON.stringify(journal).includes('s3cret-value'), false);
});

test('headless and MCP cannot approve or enable a plugin', async () => {
  const e = env();
  await assert.rejects(() => e.runner.op('approve', { pluginId: 'intercom' }, e.session), { code: 'FORBIDDEN' });
  await handleSitePluginOp(e.state, e.session, { op: 'approve', requestId: 'mcp' });
  assert.equal(e.session.socket.sent.at(-1).payload.code, 'FORBIDDEN');
  e.head.receive({ type: 'SITE_PLUGIN_ADMIN', op: 'approve', requestId: 'head' });
  assert.equal(e.head.sent.find(message => message.requestId === 'head').payload.code, 'FORBIDDEN');
  await handleSitePluginAdmin(e.state, e.head, { op: 're_enable', requestId: 'again' });
  assert.equal(e.head.sent.find(message => message.requestId === 'again').payload.code, 'FORBIDDEN');
  assert.equal(e.store.active('intercom').revision, 1);
});

test('approve and disable revisions, capability, and provider each change the notifier key', async () => {
  const e = env();
  assert.equal(e.state.sitePluginCatalogRevision, 1);
  const events = [];
  const notify = toolListChangeNotifier(event => events.push(event));
  const provider = { providerType: 'playwright', supportedTools: FULL };
  const status = (revision, extra = {}) => ({ providerId: 'parity', bindingRevision: 1, sitePluginCatalogRevision: revision, extension: { status: { provider } }, ...extra });
  notify(status(0));
  notify(status(e.state.sitePluginCatalogRevision));
  e.store.disable('intercom');
  notify(status(e.state.sitePluginCatalogRevision));
  provider.supportedTools = ['list_tabs'];
  notify(status(e.state.sitePluginCatalogRevision));
  notify(status(e.state.sitePluginCatalogRevision, { providerId: 'other' }));
  assert.equal(e.state.sitePluginCatalogRevision, 2);
  assert.equal(events.length, 4);
  assert.ok(events.every(event => event.method === 'notifications/tools/list_changed'));
});

test('headless execution waits for an element that appears after 800 ms', { timeout: 20000 }, async () => {
  const element = (description, role, name, id, container = null) => ({
    description, container,
    signals: [{ kind: 'role_name', role, name }, { kind: 'attribute', name: 'data-testid', value: id }],
    cssFallback: `[data-testid="${id}"]`
  });
  const definition = {
    format: 'browserctrl-site-plugin', schemaVersion: 1, id: 'layout', version: '1.0.0', title: 'Layout fixture',
    siteScope: ['https://app.intercom.com'], ranking: 'v1',
    elements: {
      page: element('Page', 'region', 'Page', 'page'),
      results: element('Results', 'list', 'Results', 'results', 'page')
    },
    verbs: {
      search: {
        description: 'Open a late result',
        params: {}, sensitive: false, identityElements: [], guards: [],
        steps: [{ key: 'open_results', tool: 'click_element', element: 'results', args: {}, sensitive: false, after: [{ tool: 'resolve_target', element: 'page', path: 'unique', op: 'equals', value: true }] }],
        postconditions: [{ tool: 'resolve_target', element: 'page', path: 'unique', op: 'equals', value: true }]
      }
    }
  };
  const e = env({ definition });
  const started = Date.now();
  let seenAt = 0;
  e.page.hook = message => {
    if (message.action !== 'RESOLVE_DESCRIPTOR' || message.args?.descriptor?.element?.name !== 'results') return null;
    if (!seenAt) seenAt = Date.now();
    return Date.now() - seenAt < 800 ? { success: false, code: 'ELEMENT_NOT_FOUND', dispatched: false } : null;
  };
  const run = await e.runner.run(e.session, { pluginId: 'layout', verb: 'search', params: {}, tabId: e.handle });
  assert.equal(run.state, 'completed', JSON.stringify({ code: run.code, error: run.error }));
  assert.equal(clicks(e).length, 1);
  assert.ok(Date.now() - started >= 700 && Date.now() - started < 2500, String(Date.now() - started));
  assert.ok(run.events.some(event => event.phase === 'wait' && event.stepKey === 'open_results' && event.waitedMs >= 700));
});
