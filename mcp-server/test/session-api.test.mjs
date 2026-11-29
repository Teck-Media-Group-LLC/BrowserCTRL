import assert from 'node:assert/strict';
import test from 'node:test';
import { BrokerClient } from '../src/brokerClient.js';
import { providerFromWelcome, filterToolsForProvider, toolListChangeNotifier } from '../src/providerTools.js';

test('only accepted sanitized configuration is cached; null clears and reset is not replayed', async () => {
  const client = new BrokerClient();
  client.sessionConfig = { browser: 'real', label: 'old' };
  const sent = [];
  client._send = async msg => { sent.push(msg); return { success: false, code: 'NOT_IMPLEMENTED' }; };
  await client.updateSession({ browser: 'headless', proxy: {} });
  assert.deepEqual(client.sessionConfig, { browser: 'real', label: 'old' });
  client._send = async msg => { sent.push(msg); return { success: true, session: { config: { browser: 'headless' } } }; };
  await client.updateSession({ browser: 'headless', label: null, resetContext: true });
  assert.equal(sent[1].config.label, null);
  assert.deepEqual(client.sessionConfig, { browser: 'headless' });
  client._send = async () => { throw new Error('disconnected'); };
  await assert.rejects(client.updateSession({ browser: 'real' }));
  assert.equal(client.sessionConfig.browser, 'headless');
});

test('discovery uses session capabilities, retains controls and local storage, including empty allowlists', () => {
  const tools = ['configure_session', 'get_bridge_status', 'list_sessions', 'lease_tab', 'save_flow', 'click_element', 'list_tabs'].map(name => ({ name }));
  const status = { session: { capabilities: { providerType: 'playwright', supportedTools: ['list_tabs'] } },
    executionProvider: { providerType: 'playwright', supportedTools: ['click_element'] },
    extension: { client: { provider: { providerType: 'webextension' } } } };
  assert.deepEqual(filterToolsForProvider(tools, providerFromWelcome(status)).map(t => t.name),
    ['configure_session', 'get_bridge_status', 'list_sessions', 'lease_tab', 'save_flow', 'list_tabs']);
  status.session.capabilities.supportedTools = [];
  assert.equal(filterToolsForProvider(tools, providerFromWelcome(status)).length, 5);
});

test('list_changed is emitted once per committed switch or capability change', async () => {
  const notifications = [];
  const client = new BrokerClient();
  client.onStatus(toolListChangeNotifier(message => notifications.push(message)));
  const status = { session: { providerId: 'real', bindingRevision: 1, capabilities: { providerType: 'webextension' } } };
  client._acceptStatus(status);
  client._send = async () => ({ success: false });
  await client.updateSession({ browser: 'missing' });
  assert.equal(notifications.length, 0);
  const switched = { session: { providerId: 'headless-a', bindingRevision: 2, capabilities: { supportedTools: ['list_tabs'] }, config: { browser: 'headless' } } };
  client._handleMessage(JSON.stringify({ type: 'STATUS', payload: switched }));
  client._send = async () => ({ success: true, ...switched });
  await client.updateSession({ browser: 'headless' });
  assert.equal(notifications.length, 1);
  client._handleMessage(JSON.stringify({ type: 'STATUS', payload: { session: { ...switched.session, capabilities: { supportedTools: [] } } } }));
  assert.equal(notifications.length, 2);
  assert.deepEqual(notifications[0], { jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
});
