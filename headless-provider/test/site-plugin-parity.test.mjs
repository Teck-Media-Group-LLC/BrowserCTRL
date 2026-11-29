// Offline only: local 127.0.0.1 fixture server and a throwaway headless browser; never the operator's browser or broker.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { discoverBrowserExecutable } from '../src/browserDiscovery.js';
import { SessionContextManager } from '../src/contextManager.js';
import { HeadlessExecutor } from '../src/executor.js';
import { pageSitePlugin } from '../src/sitePluginPage.js';
import { SitePluginStore } from '../../broker/src/sitePluginStore.js';
import { SitePluginRunner, compileDescriptor } from '../../broker/src/sitePluginRunner.js';
import { BrokerState } from '../../broker/src/state.js';
import { attachExtensionServer } from '../../broker/src/extensionLink.js';
import { executeAutomationCommand } from '../../broker/src/clientLink.js';
import { CredentialStores } from '../../broker/src/credentialStores.js';

const fixturesDir = path.dirname(fileURLToPath(new URL('../../tools/fixtures/site-plugins/intercom.plugin.json', import.meta.url)));
const FULL = ['resolve_descriptor', 'capture_descriptor', 'inspect_descriptor', 'page_identity', 'list_tabs', 'inspect_element', 'read_field_value', 'get_page_text', 'click_element', 'type_text', 'press_key', 'set_checkbox', 'select_option', 'wait_for_text', 'wait_for_selector'];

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

function detail(run) {
  return JSON.stringify({ code: run.code, state: run.state, error: run.error, element: run.element, resolutionCode: run.resolutionCode, hint: run.repair?.hint, dispatched: run.dispatched });
}

test('headless browser matches extension site-plugin outcomes on the Intercom fixture', { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-site-plugin-parity-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  process.env.BROWSERCTRL_HOME = home;
  let server;
  let context;
  let manager;
  try {
    let executable;
    try { executable = discoverBrowserExecutable(); }
    catch (error) {
      t.skip(`No Chrome/Chromium executable discovered (${error.message})`);
      return;
    }

    const html = fs.readFileSync(path.join(fixturesDir, 'intercom-fixture.html'), 'utf8');
    const bob = html.match(/data-testid="conversation-row">([^<]*Bob[^<]*)</)[1];
    assert.ok(bob && bob.includes('Bob'), 'fixture row text');
    server = http.createServer((request, response) => {
      let name = '';
      try { name = new URL(request.url || '/', 'http://127.0.0.1').pathname.replace(/^\/+/, ''); }
      catch { name = ''; }
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.html$/.test(name)) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('not found');
        return;
      }
      const file = path.join(fixturesDir, name);
      if (path.basename(file) !== name) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('not found');
        return;
      }
      try {
        const body = fs.readFileSync(file);
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(body);
      } catch {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('not found');
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const origin = `http://127.0.0.1:${port}`;

    const userDataDir = path.join(root, 'chrome-profile');
    context = await chromium.launchPersistentContext(userDataDir, {
      executablePath: executable,
      headless: true,
      viewport: { width: 1280, height: 720 },
      args: ['--disable-background-networking', '--disable-component-update'],
    });
    context.setDefaultTimeout(10_000);
    context.setDefaultNavigationTimeout(10_000);
    await context.route('**/*', route => {
      const target = route.request().url();
      if (target === 'about:blank' || target.startsWith('data:')) return route.continue();
      let hostname = '';
      try { hostname = new URL(target).hostname; } catch { return route.abort(); }
      if (hostname === '127.0.0.1' || hostname === 'localhost') return route.continue();
      return route.abort();
    });

    const state = new BrokerState({});
    const providers = new EventEmitter();
    attachExtensionServer(providers, state, { extensionToken: 'fixture' });
    const real = new Socket();
    providers.emit('connection', real, { headers: {}, socket: { remoteAddress: '127.0.0.1', remotePort: 0 } });
    real.receive({ type: 'CLIENT_HELLO', pairingToken: 'fixture', provider: { providerType: 'webextension', supportedTools: FULL } });
    const head = new Socket();
    providers.emit('connection', head, { headers: {}, socket: { remoteAddress: '127.0.0.1', remotePort: 0 } });
    head.receive({ type: 'CLIENT_HELLO', pairingToken: 'fixture', provider: { providerType: 'playwright', providerId: 'parity', executionMode: 'headless', protocolVersion: 2, features: { sessionLifecycle: true }, supportedTools: FULL } });
    real.handler = async () => ({ success: false, code: 'UNEXPECTED_REAL_COMMAND', dispatched: false });
    const session = state.createSession({ config: { browser: 'parity' }, socket: new Socket() });
    session.executionContextId = 'ctx-parity';
    const stores = new CredentialStores(home);
    const prepared = { get: async () => ({ newContext: async () => context }) };
    manager = new SessionContextManager(prepared, { explicitLifecycle: true, stores, capabilities: { supportedTools: FULL } });
    const executor = new HeadlessExecutor(manager);
    head.handler = message => executor.execute(message);
    const opened = await executor.execute({ action: 'SESSION_OPEN', args: {}, brokerSession: { sessionId: session.sessionId, executionContextId: 'ctx-parity' } });
    assert.equal(opened.success, true, JSON.stringify(opened));

    const fixture = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'intercom.plugin.json'), 'utf8'));
    const remote = structuredClone(fixture);
    remote.id = 'remote';
    const definition = structuredClone(fixture);
    definition.siteScope = [origin];
    definition.elements.delete_account = {
      description: 'Delete the customer account',
      container: 'conversation',
      signals: [
        { kind: 'role_name', role: 'button', name: 'Delete account', required: true },
        { kind: 'attribute', name: 'data-testid', value: 'delete-account' },
        { kind: 'text', value: 'Delete account' },
      ],
      cssFallback: '[data-testid="delete-account"]',
    };
    definition.verbs.delete_account = {
      description: 'Delete the account shown in the conversation.',
      params: {},
      sensitive: true,
      identityElements: ['conversation_identity'],
      guards: [{ tool: 'read_field_value', element: 'composer', path: 'value', op: 'equals', value: '' }],
      steps: [{
        key: 'delete_account', tool: 'click_element', element: 'delete_account', args: {}, sensitive: true,
        after: [{ tool: 'read_field_value', element: 'conversation_identity', path: 'value', op: 'exists' }],
      }],
      postconditions: [{ tool: 'read_field_value', element: 'conversation_identity', path: 'value', op: 'exists' }],
    };
    const shape = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'intercom-real-shape.plugin.json'), 'utf8'));
    shape.siteScope = [origin];
    const store = new SitePluginStore({
      dir: path.join(home, 'site-plugins'),
      onCatalogChange: () => { state.sitePluginCatalogRevision = (state.sitePluginCatalogRevision || 0) + 1; },
    });
    state.sitePluginStore = store;
    const runner = new SitePluginRunner({ state, store, command: (s, tool, args, token) => executeAutomationCommand(state, s, tool, args, token) });
    state.sitePlugins = runner;
    for (const plugin of [definition, remote, shape]) {
      store.propose(plugin);
      const review = store.review(plugin.id, 1, real);
      store.approve(review.nonce, review.digest, real);
    }
    assert.match(pageSitePlugin.toString(), /function pluginRank/);
    assert.match(pageSitePlugin.toString(), /attribute: 50/);

    const openTab = async name => {
      const created = await executor.execute({
        action: 'CREATE_TAB',
        args: { url: `${origin}/${name}`, timeoutMs: 10_000 },
        brokerSession: { sessionId: session.sessionId, executionContextId: 'ctx-parity' },
      });
      assert.equal(created.success, true, JSON.stringify(created));
      session.knownTabIds.add(created.tabId);
      const leased = state.leaseTab({ sessionId: session.sessionId, tabId: created.tabId, explicit: true });
      assert.equal(leased.ok, true, JSON.stringify(leased));
      return { tabId: created.tabId, handle: state.tabHandle(session, created.tabId), page: manager.pages.get(created.tabId).page };
    };
    const beats = () => state.markProviderHeartbeat('parity', { state: 'ONLINE' }, 'parity-test');
    const clicks = () => head.commands().filter(message => message.action === 'CLICK').length;
    const menuHidden = page => page.locator('#modes').evaluate(node => node.hidden === true);
    const textOf = (page, testid) => page.locator(`[data-testid="${testid}"]`).innerText();
    const run = (verb, params, handle, pluginId = 'intercom') => {
      beats();
      return runner.run(session, { pluginId, verb, params, tabId: handle });
    };

    const clean = await openTab('intercom-fixture.html');
    const compiled = compileDescriptor(store.active('intercom').definition, 'inbox', {});
    const resolved = await executor.execute({
      action: 'RESOLVE_DESCRIPTOR',
      args: { ...compiled, tabId: clean.tabId },
      brokerSession: { sessionId: session.sessionId, executionContextId: 'ctx-parity' },
    });
    assert.equal(resolved.success, true, JSON.stringify(resolved));
    assert.equal(resolved.frameId, 0);
    assert.ok(resolved.score >= 70);
    assert.ok(resolved.families.includes('attribute'));
    assert.ok(resolved.families.includes('role_name'));
    assert.match(resolved.elementId, /^scoped-[a-f0-9]{32}$/);
    executor.pluginHandles.get(resolved.elementId).executionContextId = 'ctx-other';
    const foreign = await executor.execute({
      action: 'CLICK',
      args: { id: resolved.elementId, frameId: 0, sitePlugin: { documentId: resolved.documentId, frameId: 0, origin, siteScope: [origin], frameScope: [origin] } },
      brokerSession: { sessionId: session.sessionId, executionContextId: 'ctx-parity' },
    });
    assert.equal(foreign.code, 'CROSS_CONTEXT_HANDLE');
    assert.equal(foreign.dispatched, false);
    assert.equal(await menuHidden(clean.page), true);

    beats();
    const catalog = await runner.catalog(session, clean.handle);
    assert.equal(catalog.provider, 'parity');
    assert.deepEqual(catalog.verbs.map(verb => `${verb.pluginId}.${verb.verb}`).sort(), ['intercom-shape.add_note', 'intercom-shape.reply', 'intercom.add_note', 'intercom.delete_account', 'intercom.open_conversation', 'intercom.reply']);
    assert.ok(catalog.verbs.every(verb => verb.availability.available === true));

    const reply = await run('reply', { text: 'Private reply body' }, clean.handle);
    assert.equal(reply.state, 'completed', detail(reply));
    const note = await run('add_note', { text: 'Private internal note' }, clean.handle);
    assert.equal(note.state, 'completed', detail(note));
    assert.match(await textOf(clean.page, 'reply-log'), /Private reply body/);
    assert.match(await textOf(clean.page, 'note-log'), /Private internal note/);
    const openedConversation = await run('open_conversation', { query: bob }, clean.handle);
    assert.equal(openedConversation.state, 'completed', detail(openedConversation));
    assert.equal((await textOf(clean.page, 'conversation-identity')).replace(/\s+/g, ' ').trim(), bob);
    assert.equal(session.activeCommands, 0);
    assert.equal(store.active('intercom').revision, 1);

    const drifted = await openTab('intercom-drifted.html');
    const driftClicks = clicks();
    const drift = await run('reply', { text: 'should not send' }, drifted.handle);
    assert.equal(drift.code, 'SITE_ELEMENT_DRIFT', detail(drift));
    assert.equal(drift.state, 'blocked');
    assert.equal(drift.resolutionCode, 'ELEMENT_NOT_FOUND');
    assert.equal(drift.element, 'composer');
    assert.match(drift.repair.hint, /propose_site_element/);
    assert.equal(clicks(), driftClicks);
    assert.equal(await menuHidden(drifted.page), true);
    assert.equal(store.active('intercom').revision, 1);

    const ambiguous = await openTab('intercom-fixture.html');
    await ambiguous.page.locator('[data-testid="conversation-identity"]').evaluate(node => node.insertAdjacentHTML('afterend', node.outerHTML));
    const ambiguousClicks = clicks();
    const ambiguity = await run('reply', { text: 'should not send' }, ambiguous.handle);
    assert.equal(ambiguity.code, 'SITE_ELEMENT_DRIFT', detail(ambiguity));
    assert.equal(ambiguity.state, 'blocked');
    assert.equal(ambiguity.resolutionCode, 'ELEMENT_AMBIGUOUS');
    assert.equal(ambiguity.element, 'conversation_identity');
    assert.equal(clicks(), ambiguousClicks);
    assert.equal(await menuHidden(ambiguous.page), true);

    const wrongMode = await openTab('intercom-fixture.html');
    await wrongMode.page.locator('[data-testid="composer-mode-reply"]').evaluate(node => {
      node.onclick = () => { document.querySelector('[data-testid="composer-mode"]').textContent = 'Note'; };
    });
    const modeClicks = clicks();
    const mode = await run('reply', { text: 'should not send' }, wrongMode.handle);
    assert.equal(mode.code, 'CHECK_FAILED', detail(mode));
    assert.equal(mode.state, 'needs_review');
    assert.equal(clicks() - modeClicks, 2);
    assert.equal((await textOf(wrongMode.page, 'composer-mode')).trim(), 'Note');
    assert.equal((await textOf(wrongMode.page, 'reply-log')).trim(), '');

    const wrongRecord = await openTab('intercom-fixture.html');
    await wrongRecord.page.locator('[data-testid="composer-mode"]').evaluate(node => {
      node.addEventListener('click', () => {
        document.querySelector('[data-testid="conversation-identity"]').textContent = 'Other record';
      }, true);
    });
    const recordClicks = clicks();
    const record = await run('reply', { text: 'should not send' }, wrongRecord.handle);
    assert.equal(record.code, 'IDENTITY_CHANGED', detail(record));
    assert.equal(record.state, 'blocked');
    assert.equal(clicks() - recordClicks, 1);
    assert.equal(await wrongRecord.page.locator('[data-testid="composer-text-area"]').inputValue(), '');
    assert.equal((await textOf(wrongRecord.page, 'reply-log')).trim(), '');

    const wrongOrigin = await openTab('intercom-fixture.html');
    const originClicks = clicks();
    const refused = await run('reply', { text: 'should not send' }, wrongOrigin.handle, 'remote');
    assert.equal(refused.code, 'SITE_SCOPE_MISMATCH', detail(refused));
    assert.equal(refused.state, 'blocked');
    assert.equal(clicks(), originClicks);
    assert.equal(await menuHidden(wrongOrigin.page), true);

    const draft = await openTab('intercom-fixture.html');
    await draft.page.locator('[data-testid="composer-text-area"]').fill('Draft');
    const draftClicks = clicks();
    const empty = await run('reply', { text: 'should not send' }, draft.handle);
    assert.equal(empty.code, 'CHECK_FAILED', detail(empty));
    assert.equal(empty.state, 'blocked');
    assert.equal(clicks(), draftClicks);
    assert.equal(await menuHidden(draft.page), true);

    const sensitivePage = await openTab('intercom-fixture.html');
    await sensitivePage.page.locator('[data-testid="conversation"]').evaluate(node => {
      const button = document.createElement('button');
      button.setAttribute('aria-label', 'Delete account');
      button.setAttribute('data-testid', 'delete-account');
      button.textContent = 'Delete account';
      button.dataset.fired = 'no';
      button.onclick = () => { button.dataset.fired = 'yes'; };
      node.appendChild(button);
    });
    const sensitive = await run('delete_account', {}, sensitivePage.handle);
    assert.equal(sensitive.code, 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION', detail(sensitive));
    assert.equal(sensitive.state, 'blocked');
    assert.equal(sensitive.dispatched, false);
    assert.equal(await sensitivePage.page.locator('[data-testid="delete-account"]').getAttribute('data-fired'), 'no');
    assert.ok(head.commands().every(message => !Object.hasOwn(message.args || {}, 'confirmSensitive') && !Object.hasOwn(message, 'confirmSensitive')));
    assert.equal(real.commands().length, 0);
    assert.ok(head.commands().filter(message => message.type === 'COMMAND').every(message => message.brokerSession.providerId === 'parity' && message.brokerSession.executionContextId === 'ctx-parity'));
    assert.equal(session.activeCommands, 0);

    const shapeTab = await openTab('intercom-real-shape.html');
    const shapeDef = store.active('intercom-shape').definition;
    const resolveShape = name => {
      const compiled = compileDescriptor(shapeDef, name, {});
      return executor.execute({
        action: 'RESOLVE_DESCRIPTOR',
        args: { ...compiled, tabId: shapeTab.tabId },
        brokerSession: { sessionId: session.sessionId, executionContextId: 'ctx-parity' },
      });
    };
    const composerResolved = await resolveShape('composer');
    assert.equal(composerResolved.success, true, JSON.stringify(composerResolved));
    assert.ok(composerResolved.score >= 90);
    assert.ok(composerResolved.families.includes('structural'));
    assert.ok(composerResolved.families.includes('attribute'));
    const triggerReply = await resolveShape('mode_trigger');
    assert.equal(triggerReply.success, true, JSON.stringify(triggerReply));
    assert.ok(triggerReply.families.includes('structural'));
    assert.ok(triggerReply.families.includes('attribute'));
    await shapeTab.page.locator('#mode').evaluate(node => { node.textContent = 'Note'; });
    const triggerNote = await resolveShape('mode_trigger');
    assert.equal(triggerNote.success, true, JSON.stringify(triggerNote));
    await shapeTab.page.locator('#mode').evaluate(node => { node.textContent = 'Reply'; });
    const shapeReply = await run('reply', { text: 'Private reply body' }, shapeTab.handle, 'intercom-shape');
    assert.equal(shapeReply.state, 'completed', detail(shapeReply));
    const shapeNote = await run('add_note', { text: 'Private internal note' }, shapeTab.handle, 'intercom-shape');
    assert.equal(shapeNote.state, 'completed', detail(shapeNote));
    assert.match(await textOf(shapeTab.page, 'thread-log'), /Private reply body/);
    assert.match(await textOf(shapeTab.page, 'thread-log'), /Private internal note/);
    assert.equal((await shapeTab.page.locator('#composer').innerText()).trim(), '');
    assert.equal((await shapeTab.page.locator('#mode').innerText()).trim(), 'Note');

    const duplicate = await openTab('intercom-real-shape.html');
    await duplicate.page.locator('[data-testid="composer-orchestrator"]').evaluate(node => {
      const area = node.querySelector('[data-testid="composer-editor-area"]');
      node.appendChild(area.cloneNode(true));
    });
    const duplicateClicks = clicks();
    const duplicateRun = await run('reply', { text: 'should not send' }, duplicate.handle, 'intercom-shape');
    assert.equal(duplicateRun.code, 'SITE_ELEMENT_DRIFT', detail(duplicateRun));
    assert.equal(duplicateRun.state, 'blocked');
    assert.equal(duplicateRun.resolutionCode, 'ELEMENT_AMBIGUOUS');
    assert.equal(duplicateRun.element, 'composer');
    assert.equal(clicks(), duplicateClicks);

    const renamed = await openTab('intercom-real-shape-drifted.html');
    const renamedClicks = clicks();
    const renamedRun = await run('reply', { text: 'should not send' }, renamed.handle, 'intercom-shape');
    assert.equal(renamedRun.code, 'SITE_ELEMENT_DRIFT', detail(renamedRun));
    assert.equal(renamedRun.state, 'blocked');
    assert.equal(renamedRun.resolutionCode, 'ELEMENT_NOT_FOUND');
    assert.equal(renamedRun.element, 'composer');
    assert.equal(clicks(), renamedClicks);
    assert.equal(store.active('intercom-shape').revision, 1);
  } finally {
    try { await manager?.close(); } catch { /* the persistent context close is the browser shutdown */ }
    try { await context?.close(); } catch { /* already closed with the manager */ }
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
