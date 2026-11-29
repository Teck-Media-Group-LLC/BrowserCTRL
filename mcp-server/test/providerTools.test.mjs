import assert from 'node:assert/strict';
import test from 'node:test';

import {
  HEADLESS_READONLY_TOOL_NAMES,
  filterToolsForProvider,
  providerFromWelcome,
} from '../src/providerTools.js';

const tools = [
  { name: 'get_page_text' },
  { name: 'scroll_page' },
  { name: 'click_element' },
  { name: 'record_network' },
];

test('read-only Playwright providers expose only implemented tool schemas', () => {
  const filtered = filterToolsForProvider(tools, {
    providerType: 'playwright', capabilityTiers: { readOnly: true },
  });
  assert.deepEqual(filtered.map((tool) => tool.name), ['get_page_text', 'scroll_page']);
  assert.equal(HEADLESS_READONLY_TOOL_NAMES.has('capture_at_viewport'), true);
  assert.equal(HEADLESS_READONLY_TOOL_NAMES.has('click_element'), false);
});

test('Playwright providers can advertise an exact evolving tool surface', () => {
  const filtered = filterToolsForProvider(tools, {
    providerType: 'playwright',
    supportedTools: ['get_page_text', 'click_element'],
    capabilityTiers: { readOnly: false },
  });
  assert.deepEqual(filtered.map((tool) => tool.name), ['get_page_text', 'click_element']);
});

test('WebExtension and unknown providers retain their normal profile', () => {
  assert.equal(filterToolsForProvider(tools, { providerType: 'webextension' }), tools);
  assert.equal(filterToolsForProvider(tools, null), tools);
  assert.equal(filterToolsForProvider(tools, { providerType: 'webextension', supportedToolsMode: 'all', supportedTools: ['resolve_descriptor','capture_descriptor'] }), tools);
});

test('provider profile is read from either authenticated client or status', () => {
  const clientProvider = { providerType: 'playwright', source: 'client' };
  assert.equal(providerFromWelcome({ extension: { client: { provider: clientProvider } } }), clientProvider);
  const statusProvider = { providerType: 'playwright', source: 'status' };
  assert.equal(providerFromWelcome({ extension: { status: { provider: statusProvider } } }), statusProvider);
});

test('headless exposes automation storage but not runtime execution', () => {
  const tools = ['export_automation', 'import_automation', 'automation'].map(name => ({ name }));
  for (const provider of [{ providerType: 'playwright', supportedTools: [] }, { providerType: 'playwright', capabilityTiers: { readOnly: true } }]) {
    assert.deepEqual(filterToolsForProvider(tools, provider).map(t => t.name), ['export_automation', 'import_automation']);
  }
});

test('configure_session proxy schema accepts bypass with additionalProperties disabled', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
  const definition = source.slice(source.indexOf("proxy: { type: ['object', 'null']"));
  assert.match(definition.slice(0, definition.indexOf("required: ['server']")), /bypass:\s*\{ type: 'string' \}/);
});

test('named snapshot tool and session resource schemas are discoverable with provider filtering', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
  const snapshot = source.slice(source.indexOf("name: 'export_storage_state'"), source.indexOf("name: 'configure_session'"));
  assert.match(snapshot, /required: \['name'\]/);
  assert.match(snapshot, /overwrite: \{ type: 'boolean', default: false \}/);
  assert.match(snapshot, /includeIndexedDB: \{ type: 'boolean', default: false \}/);
  assert.match(source, /profile: \{ type: \['string', 'null'\], pattern:/);
  assert.match(source, /storageState: \{ type: \['string', 'null'\], pattern:/);
  const tools = [{ name: 'export_storage_state' }];
  assert.deepEqual(filterToolsForProvider(tools, { providerType: 'playwright', supportedTools: ['export_storage_state'] }), tools);
  assert.deepEqual(filterToolsForProvider(tools, { providerType: 'playwright', supportedTools: [] }), []);
});

test('all headless engines advertise form, dialog, console and network tools', async () => {
  const { providerProfile, SUPPORTED_TOOLS } = await import('../../headless-provider/index.js');
  const { engineCapabilities } = await import('../../headless-provider/src/browserPool.js');
  const names = ['fill_form', 'handle_dialog', 'read_console', 'read_network'];
  const schemas = names.map(name => ({ name }));
  for (const engine of ['chromium', 'firefox', 'webkit']) {
    const provider = engineCapabilities(providerProfile(false), engine);
    assert.deepEqual(filterToolsForProvider(schemas, provider), schemas);
    for (const name of names) assert.ok(SUPPORTED_TOOLS.includes(name));
  }
});
