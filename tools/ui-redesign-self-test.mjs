#!/usr/bin/env node
// Isolated UI test for the redesigned side panel, popup and options page. It serves
// packaged extension files into a throwaway headless Chrome profile and replaces
// chrome.* with local fakes. No broker, extension profile, account or real browser
// session is touched. The fake background applies the same gesture rule as
// background.js (trusted activation, at most 1500 ms old) so a dialog that sent an
// admin request from the wrong moment would be refused here.
import assert from 'node:assert/strict';
import { chromium } from '../headless-provider/node_modules/playwright-core/index.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-ui-redesign-'));
const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-ui-redesign-shots-'));
const executablePath = process.env.BROWSERCTRL_TEST_BROWSER || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const context = await chromium.launchPersistentContext(profileDir, { executablePath, headless: true, viewport: { width: 400, height: 900 } });

const fixture = () => {
  const now = Date.now();
  const calls = [];
  const el = (description, signals, extra = {}) => ({ description, container: null, signals, ...extra });
  const definition = {
    id: 'intercom-notes', title: 'Intercom: internal notes', siteScope: ['https://app.intercom.com'],
    elements: {
      shell: el('Composer shell', [{ kind: 'attribute', name: 'data-testid', value: 'composer-shell', required: true }], { anchor: true }),
      area: el('Composer area', [{ kind: 'attribute', name: 'data-testid', value: 'composer-area', required: true }], { anchor: true, container: 'shell' }),
      box: el('Message box', [{ kind: 'structural', role: 'textbox', required: true }], { container: 'area' }),
      add: el('Add note', [{ kind: 'role_name', role: 'button', name: 'Add note to conversation', required: true }], { container: 'shell' })
    },
    verbs: {
      add_note: {
        description: 'Add a private note to the open conversation.', params: { text: { type: 'string', description: 'Note text', required: true } }, sensitive: true,
        identityElements: [], guards: [], postconditions: [],
        steps: [
          { key: 'type', tool: 'type_text', element: 'box', args: { text: { param: 'text' }, mode: 'replace' }, sensitive: false, after: [] },
          { key: 'send', tool: 'click_element', element: 'add', args: {}, sensitive: true, before: [], after: [] }
        ]
      }
    }
  };
  const previous = JSON.parse(JSON.stringify(definition));
  previous.verbs = {};
  previous.elements = { shell: definition.elements.shell };
  let pending = [{ pluginId: 'intercom-notes', revision: 3, status: 'proposed', stack: { base: 1, revisions: [2] } }, { pluginId: 'intercom-notes', revision: 2, status: 'superseded' }];
  const plugins = () => [{ id: 'intercom-notes', revision: 3, active: { revision: 1 }, proposals: [{ revision: 1, status: 'approved' }, { revision: 2, status: 'proposed' }, { revision: 3, status: 'proposed' }], history: [
    { revision: 1, decision: 'approved', source: 'agent', at: new Date(now - 86400000).toISOString() },
    { revision: 2, decision: 'proposed', source: 'agent', reason: 'First draft <b>bold</b>', at: new Date(now - 720000).toISOString() },
    { revision: 3, decision: 'proposed', source: 'agent', reason: 'Add a way to leave a note', at: new Date(now - 600000).toISOString() }] }];
  let sessions = [
    { sessionId: 's1', label: 'Claude Code', state: 'attached', providerId: 'real', lastActivityAt: now - 5000, clientInfo: { name: 'claude-code' } },
    { sessionId: 's2', label: '<img src=x onerror=window.__xss=1>', state: 'detached', resumeDeadline: now + 272000, providerId: 'real', lastActivityAt: now - 90000, clientInfo: {} }
  ];
  let leases = [{ tabId: 11, sessionId: 's1' }, { tabId: 12, sessionId: 's1' }, { tabId: 13, sessionId: 's2' }];
  const tabs = [{ id: 11, title: 'Inbox - Intercom', url: 'https://app.intercom.com/a' }, { id: 12, title: 'Contacts - Intercom', url: 'https://app.intercom.com/c' }, { id: 13, title: 'Docs', url: 'https://docs.example/x' }];
  const state = () => ({ connectionState: 'ONLINE', paused: false, extensionVersion: '2.54.9', endpoint: 'ws://127.0.0.1:8081', serverPid: 4242, serverVersion: '2.54.9', lastServerPing: Date.now() - 2000, commandsHandled: 318, security: { gateMode: 'ask', summary: 'Agents can use only 4 websites.', siteAccessMode: 'allowlist', allowlistCount: 4, blockedCount: 0 }, broker: { sessions, leases }, telemetry: { enabled: false } });
  // Same rule as sitePluginAdminAllowed / sessionAdminAllowed in background.js.
  const gestureOk = (message) => message.userActivation === true && Number.isFinite(message.activatedAt) && Date.now() >= message.activatedAt && Date.now() - message.activatedAt <= 1500;
  const rec = { active: null, list: [] };
  const local = {};
  const respond = (message) => {
    if (message.type === 'BROWSERCTRL_GET_STATE') return state();
    if (message.type === 'BROWSERCTRL_SET_PAUSED') return { ...state(), paused: message.paused === true };
    if (message.type === 'BROWSERCTRL_REC_STATUS') return { recordings: rec.list, active: rec.active };
    if (message.type === 'BROWSERCTRL_REC_START') { if (rec.active) return { success: false, error: 'Already recording.' }; rec.active = { name: message.name || 'Untitled', eventCount: 0, includedTabIds: [11], isolation: {} }; return { success: true }; }
    if (message.type === 'BROWSERCTRL_REC_STOP') { if (!rec.active) return { success: false, error: 'Nothing is recording.' }; rec.list.unshift({ name: rec.active.name, eventCount: rec.active.eventCount }); rec.active = null; return { success: true }; }
    if (message.type === 'BROWSERCTRL_REC_INCLUDE_ACTIVE' || message.type === 'BROWSERCTRL_REC_EXCLUDE_ACTIVE') {
      if (!rec.active) return { success: false, error: 'Not recording.' };
      const id = 12;
      rec.active.includedTabIds = message.type === 'BROWSERCTRL_REC_INCLUDE_ACTIVE' ? [...new Set([...rec.active.includedTabIds, id])] : rec.active.includedTabIds.filter((x) => x !== id);
      return { success: true };
    }
    if (message.type === 'BROWSERCTRL_REC_SHOTS_PREF') { local.browserctrlRecShots = message.enabled === true; return { ok: true }; }
    if (message.type === 'BROWSERCTRL_REC_KEYS_PREF') { local.browserctrlRecKeys = message.enabled === true; return { ok: true }; }
    if (message.type === 'BROWSERCTRL_FLOW_ADMIN' && message.op === 'storage') return message.operation === 'status' ? { success: true, effective: { recordings: '/r' }, configured: { recordings: '/r', flows: '/f', automations: '/a', plugins: '/p' }, restartRequired: false } : { success: true, recordings: [] };
    if (message.type === 'BROWSERCTRL_FLOW_ADMIN') return message.op === 'list' ? { success: true, flows: [] } : message.op === 'automation' ? { success: true, runs: [] } : { success: true };
    if (message.type === 'SITE_PLUGIN_ADMIN' || message.type === 'SESSION_ADMIN') {
      if (!gestureOk(message)) return { success: false, code: 'FORBIDDEN' };
      if (message.type === 'SESSION_ADMIN') {
        if (message.op === 'list') return { success: true, sessions: sessions.map((s) => ({ sessionId: s.sessionId, label: s.label, clientInfo: s.clientInfo, providerId: 'real', state: s.state === 'attached' ? 'connected' : 'detached', ...(s.resumeDeadline ? { resumeExpiresAt: s.resumeDeadline } : {}), lastActivityAt: s.lastActivityAt, inFlight: s.sessionId === 's1', tabs: leases.filter((l) => l.sessionId === s.sessionId).map((l) => ({ tabId: l.tabId, providerId: 'real' })) })) };
        if (message.op === 'end') { sessions = sessions.filter((s) => s.sessionId !== message.sessionId); leases = leases.filter((l) => l.sessionId !== message.sessionId); return { success: true, ended: true }; }
        if (message.op === 'release_tab') { leases = leases.filter((l) => l.tabId !== message.tabId); return { success: true, released: true }; }
        if (message.op === 'release_tabs') { leases = leases.filter((l) => l.sessionId !== message.sessionId); return { success: true, released: 2 }; }
      }
      if (message.op === 'list_pending') return { success: true, pending, plugins: plugins() };
      if (message.op === 'native_list') return { success: true, tools: [{ origin: 'https://frames.example', topOrigin: 'https://frames.example', name: 'export_frame', description: 'Export a frame', state: 'needs_review', schemaFingerprint: 'abcdef0123456789', annotations: { consequentialHint: true }, inputSchema: { type: 'object' }, approvedSnapshot: { description: 'a', inputSchema: {}, annotations: {} }, observedSnapshot: { description: 'b', inputSchema: {}, annotations: {} } }], watchedOrigins: [] };
      if (message.op === 'review' && message.revision === 1) return { success: true, definition: previous, previousDefinition: previous, diffBaseRevision: 1, revision: 1, digest: 'sha256:0001', nonce: 'nonce-0', expiresAt: Date.now() + 60000, local: { revision: 3, active: { revision: 1 }, proposals: [{ revision: 1, status: 'approved' }], history: [] }, proposal: { provenance: { source: 'agent' } } };
      if (message.op === 'review') return { success: true, definition, previousDefinition: previous, diffBaseRevision: 1, revision: 3, digest: 'sha256:9f2ce41a', nonce: 'nonce-1', expiresAt: Date.now() + (globalThis.__reviewMs ?? 60000), local: { revision: 3, active: { revision: 1 }, proposals: plugins()[0].proposals.map((p) => p.revision === 3 ? { ...p, status: 'proposed' } : p), history: plugins()[0].history }, proposal: { stack: { base: 1, revisions: [2] }, provenance: { source: 'agent', reason: 'Add a way to leave a note', parentRevision: 2 } } };
      if (message.op === 'approve' || message.op === 'reject') { pending = []; return { success: true }; }
      return { success: true };
    }
    return { success: true };
  };
  const send = (message, callback) => {
    calls.push(JSON.parse(JSON.stringify(message)));
    const response = respond(message);
    if (callback) { queueMicrotask(() => callback(response)); return; }
    return Promise.resolve(response);
  };
  globalThis.__calls = calls;
  globalThis.__rec = rec;
  globalThis.__setPending = (value) => { pending = value; };
  globalThis.__local = local;
  globalThis.chrome = {
    runtime: { lastError: null, getURL: (name) => `https://panel.test/${name}`, openOptionsPage() { globalThis.__optionsOpened = true; }, sendMessage: send, onMessage: { addListener() {} } },
    tabs: { query: (q, cb) => { if (cb) { queueMicrotask(() => cb(tabs)); return; } return Promise.resolve(tabs); }, create: async (value) => { globalThis.__created = value; return {}; } },
    windows: { getCurrent: async () => ({ id: 1 }) },
    storage: { local: {
      get: (keys, callback) => { const out = {}; for (const key of [].concat(keys || [])) if (key in local) out[key] = local[key]; if (callback) { queueMicrotask(() => callback(out)); return; } return Promise.resolve(out); },
      set: (value, callback) => { Object.assign(local, JSON.parse(JSON.stringify(value))); if (callback) { queueMicrotask(() => callback()); return; } return Promise.resolve(); }
    }, onChanged: { addListener() {} } }
  };
};

try {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('https://panel.test/**', (route) => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'sidepanel.html';
    if (!/^[a-z0-9/_.-]+$/i.test(name) || name.includes('..')) return route.abort();
    const file = path.join(root, 'extension', name);
    if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: 'missing' });
    const contentType = name.endsWith('.html') ? 'text/html' : name.endsWith('.js') ? 'application/javascript' : name.endsWith('.css') ? 'text/css' : name.endsWith('.json') ? 'application/json' : 'image/png';
    // Mirror the packaged CSP: no inline script, no remote anything.
    return route.fulfill({ body: fs.readFileSync(file), contentType, headers: name.endsWith('.html') ? { 'Content-Security-Policy': "script-src 'self'; object-src 'self'" } : {} });
  });
  await page.addInitScript(fixture);
  const calls = () => page.evaluate(() => globalThis.__calls);
  const lastCall = async (predicate) => [...(await calls())].reverse().find(predicate);

  // ---- Side panel: Home -------------------------------------------------------
  await page.goto('https://panel.test/sidepanel.html');
  await page.locator('#home-title').waitFor();
  await page.waitForFunction(() => /agents? active/.test(document.querySelector('#home-title').textContent));
  assert.equal(await page.locator('#home-title').textContent(), '1 agent active');
  assert.equal(await page.locator('#home-nav').getAttribute('aria-current'), 'page');
  assert.match(await page.locator('#connection').textContent(), /Connected/);
  // The count is learned from the first trusted click, never invented.
  assert.equal(await page.locator('#review-count').isHidden(), true);
  await page.locator('#home-nav').click();
  await page.waitForFunction(() => !document.querySelector('#review-count').hidden);
  assert.equal(await page.locator('#review-count').getAttribute('aria-label'), '1 waiting');
  assert.equal(await page.locator('#home-needs').getByRole('button', { name: 'Review changes' }).count(), 1);
  assert.match(await page.locator('#home-agents').textContent(), /2 tabs/);
  assert.equal(await page.evaluate(() => globalThis.__xss), undefined, 'agent-supplied labels never become markup');
  await page.screenshot({ path: path.join(artifactDir, 'sidepanel-home.png'), fullPage: true });

  // ---- Reviews: open, read, acknowledge, approve ----------------------------------
  await page.locator('#home-needs').getByRole('button', { name: 'Review changes' }).click();
  await page.locator('#review-title').waitFor();
  assert.equal(await page.locator('#plugins-nav').getAttribute('aria-current'), 'page');
  const review = page.locator('#plugin-review');
  const text = await review.textContent();
  assert.match(text, /What this will let agents do/);
  assert.match(text, /Where it works/);
  assert.match(text, /app\.intercom\.com, every page on that website/);
  assert.match(text, /Less certain: 3 controls are found by a weaker clue/);
  assert.match(text, /2 drafts in a row/);
  assert.equal(await review.locator('.steps li.risky').count(), 1, 'exactly the send step is highlighted');
  assert.match(await review.locator('.steps li.risky').textContent(), /Add note/);
  assert.match(await page.locator('.review-footer').textContent(), /valid for another \d:\d\d/);
  const approve = page.getByRole('button', { name: 'Approve and allow sending' });
  assert.equal(await approve.isDisabled(), true, 'warnings must be acknowledged first');
  await page.locator('#review-ack').check();
  assert.equal(await approve.isDisabled(), false);
  await page.screenshot({ path: path.join(artifactDir, 'sidepanel-review.png'), fullPage: true });

  // Reject goes through a dialog; the admin request comes from the confirm click.
  await page.getByRole('button', { name: 'Reject all 2' }).click();
  const dialog = page.locator('dialog[open]');
  await dialog.waitFor();
  assert.match(await dialog.textContent(), /stays on and nothing else changes/);
  await page.screenshot({ path: path.join(artifactDir, 'sidepanel-reject-dialog.png') });
  await page.waitForTimeout(1800); // longer than the 1500 ms gesture window: the confirm click is its own gesture
  await dialog.getByRole('button', { name: 'Reject all 2' }).click();
  await page.waitForFunction(() => !document.querySelector('dialog'));
  const reject = await lastCall((c) => c.type === 'SITE_PLUGIN_ADMIN' && c.op === 'reject');
  assert.ok(reject, 'reject was sent');
  assert.equal(reject.userActivation, true);
  assert.equal(reject.pluginId, 'intercom-notes');
  assert.equal('confirmSensitive' in reject, false);
  assert.match(await page.locator('#bc-status').textContent(), /Rejected all 2 drafts/);
  assert.equal(await page.locator('#plugin-review').isHidden(), true);

  // A review that times out: Approve disables and Reopen review takes its place.
  await page.evaluate(() => { globalThis.__calls.length = 0; globalThis.__reviewMs = 1800; globalThis.__setPending([{ pluginId: 'intercom-notes', revision: 3, status: 'proposed', stack: { base: 1, revisions: [2] } }]); });
  await page.locator('#plugins-nav').click();
  await page.locator('#plugin-pending').getByRole('button', { name: 'Review changes' }).click();
  await page.locator('#review-title').waitFor();
  await page.locator('#review-ack').check();
  await page.waitForFunction(() => /timed out/.test(document.querySelector('.review-footer').textContent), null, { timeout: 6000 });
  assert.equal(await page.getByRole('button', { name: 'Approve and allow sending' }).isDisabled(), true);
  await page.evaluate(() => { globalThis.__reviewMs = 60000; });
  await page.getByRole('button', { name: 'Reopen review' }).click();
  await page.waitForFunction(() => /valid for another/.test(document.querySelector('.review-footer').textContent));
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'review-title', 'focus moves to the review heading');
  assert.equal(await page.getByRole('button', { name: 'Approve and allow sending' }).isDisabled(), true, 'a reopened review needs the acknowledgement again');

  // Approve: the click itself carries a fresh trusted activation, nonce and fingerprint.
  await page.locator('#review-ack').check();
  await page.waitForTimeout(1700);
  await page.getByRole('button', { name: 'Approve and allow sending' }).click();
  await page.waitForFunction(() => /Approved\. Agents can now use Intercom: internal notes/.test(document.querySelector('#bc-status').textContent));
  const approved = await lastCall((c) => c.type === 'SITE_PLUGIN_ADMIN' && c.op === 'approve');
  assert.equal(approved.userActivation, true);
  assert.equal(approved.nonce, 'nonce-1');
  assert.equal(approved.digest, 'sha256:9f2ce41a');
  assert.equal('confirmSensitive' in approved, false);
  assert.equal(await page.locator('#review-count').isHidden(), true, 'the badge clears once nothing is waiting');

  // An approved plugin can be turned off from its own review view.
  await page.locator('#plugin-active').getByRole('button', { name: 'Open' }).click();
  await page.locator('#review-title').waitFor();
  await page.screenshot({ path: path.join(artifactDir, 'sidepanel-active.png'), fullPage: true });
  await page.getByRole('button', { name: 'Turn plugin off' }).click();
  await page.waitForFunction(() => /is turned off/.test(document.querySelector('#bc-status').textContent));
  const disabled = await lastCall((c) => c.type === 'SITE_PLUGIN_ADMIN' && c.op === 'disable');
  assert.equal(disabled.userActivation, true);
  assert.deepEqual(errors, []);

  // ---- Agents: take back and disconnect ---------------------------------------------
  await page.locator('#sessions-nav').click();
  await page.waitForFunction(() => document.querySelectorAll('#session-list article').length === 2);
  const cards = page.locator('#session-list article');
  assert.match(await cards.nth(0).textContent(), /Holding 2 tabs/);
  assert.match(await cards.nth(0).textContent(), /Inbox - Intercom/);
  assert.match(await cards.nth(1).textContent(), /Can rejoin for \d:\d\d/);
  assert.equal(await page.evaluate(() => globalThis.__xss), undefined);
  await page.screenshot({ path: path.join(artifactDir, 'sidepanel-agents.png'), fullPage: true });
  await cards.nth(0).getByRole('button', { name: 'Take back' }).first().click();
  await page.waitForFunction(() => /Took back 1 tab/.test(document.querySelector('#bc-status').textContent));
  const release = await lastCall((c) => c.type === 'SESSION_ADMIN' && c.op === 'release_tab');
  assert.equal(release.userActivation, true);
  assert.equal(release.tabId, 11);

  await page.getByRole('button', { name: 'Disconnect agent' }).first().click();
  const endDialog = page.locator('dialog[open]');
  await endDialog.waitFor();
  assert.match(await endDialog.textContent(), /cannot rejoin/);
  assert.equal(await endDialog.getByRole('button', { name: 'Keep it connected' }).evaluate((b) => b === document.activeElement), true, 'focus starts on the safe button');
  assert.equal((await calls()).some((c) => c.type === 'SESSION_ADMIN' && c.op === 'end'), false, 'opening the dialog sends nothing');
  await page.waitForTimeout(1700);
  await endDialog.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await page.waitForFunction(() => /Disconnected Claude Code/.test(document.querySelector('#bc-status').textContent));
  const end = await lastCall((c) => c.type === 'SESSION_ADMIN' && c.op === 'end');
  assert.equal(end.userActivation, true);
  assert.equal(end.sessionId, 's1');
  assert.equal('confirmSensitive' in end, false);

  // Escape is the safe choice.
  await page.getByRole('button', { name: 'End for good' }).click();
  await page.locator('dialog[open]').waitFor();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog'));
  assert.equal((await calls()).filter((c) => c.type === 'SESSION_ADMIN' && c.op === 'end').length, 1);

  // Panel fits narrow widths.
  await page.setViewportSize({ width: 320, height: 800 });
  for (const nav of ['#home-nav', '#plugins-nav', '#sessions-nav', '#workflows-nav']) {
    await page.locator(nav).click();
    assert.deepEqual(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth ? [...document.querySelectorAll('body *')].filter((el) => el.getBoundingClientRect().right > innerWidth + 1).slice(0, 6).map((el) => `${el.tagName}#${el.id}.${el.className?.baseVal ?? el.className}`) : []), [], `${nav} fits 320px`);
  }
  assert.deepEqual(errors, []);

  // ---- Side panel: Teach by recording ---------------------------------------------
  await page.setViewportSize({ width: 400, height: 900 });
  await page.locator('#home-nav').click();
  assert.equal(await page.locator('#home-teach-text').textContent(), 'Not recording');
  assert.equal(await page.locator('#home-teach-btn').textContent(), 'Teach by recording');
  await page.locator('#home-teach-btn').click();
  await page.locator('#workflows').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#teach-form').isVisible(), true, 'Home button jumps to the Workflows card and asks for a name');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'teach-name');
  assert.equal((await calls()).some((c) => c.type === 'prompt'), false);
  await page.locator('#teach-cancel').click();
  assert.equal(await page.locator('#teach-form').isHidden(), true);
  // Options persist through the same background messages the popup uses.
  await page.locator('#teach-options summary').click();
  await page.getByLabel('Save page snapshots').check();
  await page.getByLabel('Record keyboard shortcuts').check();
  assert.equal((await lastCall((c) => c.type === 'BROWSERCTRL_REC_SHOTS_PREF')).enabled, true);
  assert.equal((await lastCall((c) => c.type === 'BROWSERCTRL_REC_KEYS_PREF')).enabled, true);
  assert.deepEqual(await page.evaluate(() => [globalThis.__local.browserctrlRecShots, globalThis.__local.browserctrlRecKeys]), [true, true]);
  await page.getByLabel('Record keyboard shortcuts').uncheck();
  assert.equal((await lastCall((c) => c.type === 'BROWSERCTRL_REC_KEYS_PREF')).enabled, false);
  // Start with a name typed inline; a hostile name stays text.
  await page.locator('#teach-toggle').click();
  await page.locator('#teach-name').fill('<img src=x onerror=window.__xss=1> Intercom sync');
  await page.getByRole('button', { name: 'Start recording' }).click();
  await page.waitForFunction(() => /^recording "/.test(document.querySelector('#teach-status').textContent));
  assert.equal((await lastCall((c) => c.type === 'BROWSERCTRL_REC_START')).name, '<img src=x onerror=window.__xss=1> Intercom sync');
  assert.equal(await page.locator('#teach-toggle-label').textContent(), 'Stop recording');
  assert.equal(await page.locator('#teach-count').textContent(), '0');
  assert.equal(await page.locator('#teach-scope').textContent(), '1');
  assert.equal(await page.locator('#teach-card img').count(), 0);
  assert.equal(await page.evaluate(() => globalThis.__xss), undefined);
  assert.match(await page.locator('#teach-tab').textContent(), /Inbox - Intercom/);
  // Include / leave out target the panel's own window.
  await page.getByRole('button', { name: 'Include this tab' }).click();
  await page.waitForFunction(() => document.querySelector('#teach-scope').textContent === '2');
  assert.equal(typeof (await lastCall((c) => c.type === 'BROWSERCTRL_REC_INCLUDE_ACTIVE')).windowId, 'number');
  await page.getByRole('button', { name: 'Leave this tab out' }).click();
  await page.waitForFunction(() => document.querySelector('#teach-scope').textContent === '1');
  assert.equal(typeof (await lastCall((c) => c.type === 'BROWSERCTRL_REC_EXCLUDE_ACTIVE')).windowId, 'number');
  await page.screenshot({ path: path.join(artifactDir, 'sidepanel-teach-recording.png'), fullPage: true });
  // Home shows the live recording row; events arriving elsewhere appear without interaction.
  await page.evaluate(() => { globalThis.__rec.active.eventCount = 12; });
  await page.locator('#home-nav').click();
  await page.waitForFunction(() => /^Recording "<img src=x onerror=window.__xss=1> Intercom sync" · 12 steps$/.test(document.querySelector('#home-teach-text').textContent), null, { timeout: 8000 });
  assert.equal(await page.locator('#home-teach-btn').textContent(), 'Stop');
  assert.equal(await page.locator('#home img').count(), 0, 'a recording name never becomes markup');
  await page.locator('#home-teach-btn').click();
  await page.waitForFunction(() => document.querySelector('#home-teach-text').textContent === 'Not recording');
  assert.equal(await page.evaluate(() => globalThis.__rec.list[0].eventCount), 12);
  await page.locator('#workflows-nav').click();
  assert.match(await page.locator('#teach-status').textContent(), /^last: ".*" · 12 events$/);
  assert.equal(await page.locator('#teach-scope-actions').isHidden(), true);
  await page.screenshot({ path: path.join(artifactDir, 'sidepanel-teach-idle.png'), fullPage: true });
  // Narrow width, light and dark.
  await page.setViewportSize({ width: 320, height: 800 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: path.join(artifactDir, 'sidepanel-teach-dark.png'), fullPage: true });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 400, height: 900 });
  assert.deepEqual(errors, []);
  const panelRec = await page.evaluate(() => ({ rec: globalThis.__rec, local: globalThis.__local }));

  // ---- Popup -----------------------------------------------------------------------
  const popup = await context.newPage();
  const popupErrors = [];
  popup.on('pageerror', (error) => popupErrors.push(error.message));
  await popup.addInitScript(fixture);
  await popup.route('https://panel.test/**', (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    const file = path.join(root, 'extension', name);
    if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: 'missing' });
    const contentType = name.endsWith('.html') ? 'text/html' : name.endsWith('.js') ? 'application/javascript' : name.endsWith('.css') ? 'text/css' : 'image/png';
    return route.fulfill({ body: fs.readFileSync(file), contentType, headers: name.endsWith('.html') ? { 'Content-Security-Policy': "script-src 'self'; object-src 'self'" } : {} });
  });
  await popup.setViewportSize({ width: 360, height: 640 });
  await popup.goto('https://panel.test/popup.html');
  await popup.waitForFunction(() => /Everything is working/.test(document.querySelector('h1')?.textContent || ''));
  assert.match(await popup.locator('#state').textContent(), /Connected/);
  await popup.screenshot({ path: path.join(artifactDir, 'popup-connected.png'), fullPage: true });
  // Popup and side panel agree: the popup sees what the panel started and vice versa.
  await popup.evaluate((state) => { Object.assign(globalThis.__rec, state.rec); Object.assign(globalThis.__local, state.local); }, panelRec);
  await popup.waitForFunction(() => /^last: ".*" · 12 events$/.test(document.querySelector('#rec-status').textContent));
  await popup.evaluate(() => { globalThis.__rec.active = { name: 'From popup', eventCount: 3, includedTabIds: [11], isolation: {} }; });
  await popup.waitForFunction(() => document.querySelector('#rec-status').textContent === 'recording "From popup"');
  await page.evaluate((active) => { globalThis.__rec.active = active; }, await popup.evaluate(() => globalThis.__rec.active));
  await page.locator('#home-nav').click();
  await page.waitForFunction(() => document.querySelector('#home-teach-text').textContent === 'Recording "From popup" · 3 steps', null, { timeout: 8000 });
  await page.evaluate(() => { globalThis.__rec.active = null; });
  await page.waitForFunction(() => document.querySelector('#home-teach-text').textContent === 'Not recording', null, { timeout: 8000 });
  // The popup stays text-only and has the same shared glue.
  assert.equal(await popup.locator('#rec-options input').count(), 2);
  await popup.getByRole('button', { name: 'Pause all agents' }).click();
  await popup.waitForFunction(() => /Agents are paused/.test(document.querySelector('h1').textContent));
  assert.ok((await popup.evaluate(() => globalThis.__calls)).some((c) => c.type === 'BROWSERCTRL_SET_PAUSED' && c.paused === true));
  assert.equal(await popup.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(popupErrors, []);

  // ---- Options -----------------------------------------------------------------------
  const options = await context.newPage();
  const optionsErrors = [];
  options.on('pageerror', (error) => optionsErrors.push(error.message));
  await options.addInitScript(fixture);
  await options.route('https://panel.test/**', (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    const file = path.join(root, 'extension', name);
    if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: 'missing' });
    const contentType = name.endsWith('.html') ? 'text/html' : name.endsWith('.js') ? 'application/javascript' : name.endsWith('.css') ? 'text/css' : 'image/png';
    return route.fulfill({ body: fs.readFileSync(file), contentType, headers: name.endsWith('.html') ? { 'Content-Security-Policy': "script-src 'self'; object-src 'self'" } : {} });
  });
  await options.setViewportSize({ width: 1000, height: 900 });
  await options.goto('https://panel.test/options.html');
  await options.locator('#site-access').waitFor();
  assert.equal(await options.locator('#unsaved-bar').isHidden(), true, 'no unsaved bar until something changes');
  await options.screenshot({ path: path.join(artifactDir, 'options.png'), fullPage: true });
  assert.deepEqual(optionsErrors, []);

  console.log('PASS redesigned UI: Home/Reviews/Agents/Teach by recording/popup/options, gesture-per-click admin requests, dialogs, narrow layouts');
  if (process.env.BROWSERCTRL_KEEP_TEST_ARTIFACTS === '1') console.log('Screenshots: ' + artifactDir);
} finally {
  await context.close();
  fs.rmSync(profileDir, { recursive: true, force: true });
  if (process.env.BROWSERCTRL_KEEP_TEST_ARTIFACTS !== '1') fs.rmSync(artifactDir, { recursive: true, force: true });
}
