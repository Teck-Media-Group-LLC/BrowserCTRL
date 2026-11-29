#!/usr/bin/env node
// Isolated options-page test. It serves only packaged extension assets into a
// temporary headless Chrome profile and replaces chrome.* with local fakes.
// No broker, extension profile, account, or filesystem storage is touched.
import assert from 'node:assert/strict';
import { chromium } from '../headless-provider/node_modules/playwright-core/index.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-storage-ui-profile-'));
const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-storage-ui-artifacts-'));
const executablePath = process.env.BROWSERCTRL_TEST_BROWSER || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const context = await chromium.launchPersistentContext(profileDir, { executablePath, headless: true, viewport: { width: 720, height: 1100 } });

try {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('dialog', async (dialog) => { await dialog.accept(); });

  // Confirmations are in-page dialogs (no window.confirm). The confirm button is the second one.
  const confirmDialog = async () => { const dialog = page.locator('dialog[open]'); await dialog.waitFor(); await dialog.locator('.btn-row .btn').last().click(); await page.waitForFunction(() => !document.querySelector('dialog')); };
  await page.route('https://panel.test/**', (route) => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'options.html';
    if (!/^[a-z0-9/_.-]+$/i.test(name) || name.includes('..')) return route.abort();
    const file = path.join(root, 'extension', name);
    const contentType = name.endsWith('.html') ? 'text/html'
      : name.endsWith('.js') ? 'application/javascript'
        : name.endsWith('.css') ? 'text/css'
          : name.endsWith('.json') ? 'application/json' : 'image/png';
    return route.fulfill({ body: fs.readFileSync(file), contentType });
  });

  await page.addInitScript(() => {
    const calls = [];
    const effective = { recordings: '/effective/recordings', flows: '/effective/flows', automations: '/effective/automations', plugins: '/effective/plugins' };
    let configured = { recordings: '/configured/recordings', flows: '/configured/flows', automations: '/configured/automations', plugins: '/configured/plugins' };
    let archives = [{ id: 'archive-1', name: 'Archive one', events: 4 }];
    let localRecordings = [{ recordingId: 'local-1', name: 'Completed local recording', stoppedAt: '2026-09-19T12:00:00.000Z' }];
    let archivedFlows = [{ name: 'archived-flow', description: 'Archived test flow', steps: 2, archivedOnly: true, lastArchivedAt: '2026-09-19T12:00:00.000Z' }];
    const local = {};
    const responseFor = (message) => {
      if (message.type === 'BROWSERCTRL_STORAGE_READY') return { ok: true };
      if (message.type === 'BROWSERCTRL_REC_STATUS') return { recordings: localRecordings };
      if (message.type === 'BROWSERCTRL_RESET_DEV_USAGE') return { ok: true, usage: {} };
      if (message.type !== 'BROWSERCTRL_FLOW_ADMIN') return { success: true };
      if (message.op === 'list') return { success: true, edition: 'standalone', count: 0, archivedCount: archivedFlows.length, flows: [], archivedFlows };
      if (message.op === 'trash-history') {
        archivedFlows = archivedFlows.filter((flow) => flow.name !== message.name);
        return { success: true, trashed: message.name, trashPath: '/configured/flows/.trash/archived-flow' };
      }
      if (message.op === 'storage') {
        if (message.operation === 'status') return { success: true, effective, configured, restartRequired: true };
        if (message.operation === 'configure') {
          configured = message.paths;
          return { success: true, effective, configured, restartRequired: true };
        }
        if (message.operation === 'list-recordings') return { success: true, directory: configured.recordings, recordings: archives };
        if (message.operation === 'get-recording') return { success: true, recording: { id: message.recordingId, name: 'Archive one', stoppedAt: '2026-09-19T12:00:00.000Z', events: [] } };
        if (message.operation === 'trash-recording') {
          archives = archives.filter((record) => record.id !== message.recordingId);
          return { success: true, trashed: message.recordingId, recoverablePath: '/configured/recordings/.trash/archive-1.recording.json' };
        }
      }
      if (message.op === 'archive-local-recording') return { success: true, recordingId: message.recordingId };
      if (message.op === 'remove-recording-cache') {
        localRecordings = localRecordings.filter((record) => record.recordingId !== message.recordingId);
        return { success: true, recordingId: message.recordingId };
      }
      return { success: true };
    };
    const sendMessage = (message, callback) => {
      calls.push(JSON.parse(JSON.stringify(message)));
      const response = responseFor(message);
      if (callback) { queueMicrotask(() => callback(response)); return; }
      return Promise.resolve(response);
    };
    globalThis.__storageUiCalls = calls;
    globalThis.chrome = {
      runtime: { lastError: null, getURL: (name) => `https://panel.test/${name}`, openOptionsPage() {}, sendMessage },
      storage: {
        local: {
          get: (_keys, callback) => queueMicrotask(() => callback(local)),
          set: (value, callback) => { Object.assign(local, value); queueMicrotask(() => callback?.()); }
        }
      }
    };
  });

  await page.goto('https://panel.test/options.html');
  await page.locator('#storage-recordings').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#storage-recordings')?.value === '/configured/recordings');
  assert.equal(await page.locator('#storage-flows').inputValue(), '/configured/flows');
  assert.equal(await page.locator('#storage-automations').inputValue(), '/configured/automations');
  assert.equal(await page.locator('#storage-plugins').inputValue(), '/configured/plugins');
  assert.match(await page.locator('#storage-state').textContent(), /Restart your agent app to apply\. Currently using:/);
  assert.match(await page.locator('#storage-state').textContent(), /effective\/flows/);

  await page.locator('#storage-recordings').fill('/new/recordings');
  await page.locator('#storage-flows').fill('/new/flows');
  await page.locator('#storage-automations').fill('/new/automations');
  await page.locator('#storage-plugins').fill('/new/plugins');
  await page.locator('#save-storage').click();
  await confirmDialog();
  await page.waitForFunction(() => globalThis.__storageUiCalls.some((call) => call.type === 'BROWSERCTRL_FLOW_ADMIN' && call.op === 'storage' && call.operation === 'configure'));
  const calls = () => page.evaluate(() => globalThis.__storageUiCalls);
  let configure = (await calls()).find((call) => call.type === 'BROWSERCTRL_FLOW_ADMIN' && call.op === 'storage' && call.operation === 'configure');
  assert.deepEqual(configure, { type: 'BROWSERCTRL_FLOW_ADMIN', op: 'storage', operation: 'configure', paths: { recordings: '/new/recordings', flows: '/new/flows', automations: '/new/automations', plugins: '/new/plugins' }, confirmSensitive: true });
  await page.waitForFunction(() => document.querySelector('#storage-state')?.textContent.includes('Restart your agent app to apply'));
  assert.match(await page.locator('#storage-state').textContent(), /effective\/automations/);

  // Export deliberately remains local to the UI; verify it first obtains the
  // archived record through the broker route, then test recoverable trash.
  // The archive and workflow lists live in disclosures now.
  await page.locator('summary', { hasText: /^Recordings$/ }).click();
  await page.locator('#recording-archives').getByRole('button', { name: 'Export', exact: true }).click();
  await page.waitForFunction(() => globalThis.__storageUiCalls.some((call) => call.operation === 'get-recording' && call.recordingId === 'archive-1'));
  await page.locator('#recording-archives').getByRole('button', { name: 'Trash archive', exact: true }).click();
  await confirmDialog();
  await page.waitForFunction(() => globalThis.__storageUiCalls.some((call) => call.operation === 'trash-recording' && call.recordingId === 'archive-1'));
  let trashArchive = (await calls()).find((call) => call.operation === 'trash-recording');
  assert.equal(trashArchive.confirmSensitive, true);

  await page.locator('#local-recordings').getByRole('button', { name: 'Archive to folder', exact: true }).click();
  await page.waitForFunction(() => globalThis.__storageUiCalls.some((call) => call.op === 'archive-local-recording' && call.recordingId === 'local-1'));
  await page.locator('#local-recordings').getByRole('button', { name: 'Remove cached copy', exact: true }).click();
  await confirmDialog();
  await page.waitForFunction(() => globalThis.__storageUiCalls.some((call) => call.op === 'remove-recording-cache' && call.recordingId === 'local-1'));
  const removeCache = (await calls()).find((call) => call.op === 'remove-recording-cache');
  assert.equal(removeCache.confirmSensitive, true);

  await page.locator('summary', { hasText: /^Saved workflows and automations$/ }).click();
  await page.locator('#flow-list').getByRole('button', { name: 'Trash history', exact: true }).click();
  await confirmDialog();
  await page.waitForFunction(() => globalThis.__storageUiCalls.some((call) => call.op === 'trash-history' && call.name === 'archived-flow'));
  const trashHistory = (await calls()).find((call) => call.op === 'trash-history');
  assert.equal(trashHistory.confirmSensitive, true);

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth ? [...document.querySelectorAll('body *')].filter((el) => el.getBoundingClientRect().right > innerWidth + 1).slice(0, 5).map((el) => el.tagName + '#' + el.id + '.' + el.className) : []);
  assert.deepEqual(overflow, [], 'options layout must fit its viewport');
  await page.screenshot({ path: path.join(artifactDir, 'storage-options.png'), fullPage: true });
  assert.deepEqual(errors, []);
  console.log('PASS storage UI: configured/effective paths, confirmation-gated save, recording export/trash, local archive/cache removal, flow history trash');
  if(process.env.BROWSERCTRL_KEEP_TEST_ARTIFACTS==='1')console.log('Screenshot: '+path.join(artifactDir,'storage-options.png'));
} finally {
  await context.close();
  fs.rmSync(profileDir, { recursive: true, force: true });
  if(process.env.BROWSERCTRL_KEEP_TEST_ARTIFACTS!=='1')fs.rmSync(artifactDir, { recursive: true, force: true });
}
