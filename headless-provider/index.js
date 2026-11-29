#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as browserTypes from 'playwright-core';
import { createRequire } from 'node:module';
import { BrowserPool } from './src/browserPool.js';
import { WebSocket } from 'ws';

import { browserctrlHome } from '../broker/src/handshake.js';
import { SessionContextManager } from './src/contextManager.js';
import { HeadlessExecutor } from './src/executor.js';

const playwrightVersion = createRequire(import.meta.url)('playwright-core/package.json').version;
const VERSION = '2.56.1';
const SUPPORTED_TOOLS = [
  'resolve_descriptor', 'capture_descriptor', 'inspect_descriptor', 'page_identity',
  'get_page_elements', 'click_element', 'click_coordinates', 'type_text', 'type_and_submit',
  'read_field_value', 'wait_for_selector', 'get_page_snapshot', 'capture_at_viewport',
  'scroll_page', 'hover_element', 'press_key', 'select_option', 'set_checkbox',
  'get_page_text', 'list_tabs', 'navigate', 'navigate_and_wait', 'create_tab',
  'create_tab_and_wait', 'activate_tab', 'close_tab', 'find_elements', 'inspect_element',
  'wait_for_text', 'wait_for_load', 'wait_ms', 'get_bridge_status', 'configure_session',
  'lease_tab', 'release_tab', 'list_sessions',
  'export_storage_state', 'fill_form', 'handle_dialog', 'read_console', 'read_network',
];

function parseArgs(argv) {
  const options = { headed: false, executable: null, handshake: null };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--headed') options.headed = true;
    else if (value === '--executable') options.executable = argv[++index];
    else if (value === '--handshake') options.handshake = argv[++index];
    else if (value === '--help' || value === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${value}`);
  }
  return options;
}

function loadHandshake(explicitPath) {
  const file = explicitPath || path.join(browserctrlHome(), 'broker.json');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed.extensionEndpoint || !parsed.extensionToken) {
    throw new Error(`Broker handshake at ${file} lacks extensionEndpoint or extensionToken`);
  }
  return { file, ...parsed };
}

function providerProfile(headed) {
  return {
    protocolVersion: 2,
    features: { sessionLifecycle: true, sessionCapabilities: true },
    providerId: process.env.BROWSERCTRL_MANAGED_PROVIDER_ID || `headless-${process.pid}`,
    providerType: 'playwright',
    executionMode: headed ? 'headed' : 'headless',
    browserFamily: 'chrome',
    platform: os.platform(),
    isolation: 'browser-context-per-session',
    supportedTools: SUPPORTED_TOOLS,
    capabilityTiers: {
      dom: true,
      tabs: true,
      scripting: true,
      trustedInput: true,
      cdp: false,
      readOnly: false,
      domActions: true,
      screenshots: true,
    },
  };
}

export async function runProvider(options) {
  process.umask(0o077);
  const handshake = loadHandshake(options.handshake);
  const browser = new BrowserPool(browserTypes, { version: playwrightVersion, executable: options.executable, headed: options.headed });
  const profile = { ...providerProfile(options.headed), engines: browser.installedEngines() };
  const lostContexts = new Set();
  const manager = new SessionContextManager(browser, { explicitLifecycle: true, capabilities: profile,
    onContextLost: id => { if (id) { lostContexts.add(id); publishStatus('context_lost'); } } });
  const executor = new HeadlessExecutor(manager);
  const socket = new WebSocket(handshake.extensionEndpoint);
  let heartbeat = null;
  let shuttingDown = false;

  const send = (message) => {
    if (socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  };
  const publishStatus = (reason) => send({
    type: 'EXTENSION_STATUS',
    clientId: `browserctrl-headless-${process.pid}`,
    status: {
      state: 'ONLINE', reason, ts: Date.now(), paused: executor.automationPaused === true,
      extensionVersion: VERSION, provider: profile, lostContexts: [...lostContexts],
    },
  });

  const close = async (reason = 'shutdown') => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (heartbeat) clearInterval(heartbeat);
    try { await manager.close(); } finally {
      await browser.close();
      try { socket.close(1000, reason); } catch {}
    }
  };

  socket.on('open', () => {
    send({
      type: 'CLIENT_HELLO',
      managedProviderToken: process.env.BROWSERCTRL_MANAGED_PROVIDER_TOKEN,
      clientId: `browserctrl-headless-${process.pid}`,
      clientType: 'headless-provider',
      extensionVersion: VERSION,
      pairingToken: handshake.extensionToken,
      capabilities: [
        'COMMAND', 'STATUS_REQUEST', 'STATUS_REPORT', 'RESOLVE_DESCRIPTOR', 'CAPTURE_DESCRIPTOR', 'INSPECT_DESCRIPTOR', 'PAGE_IDENTITY', 'GET_TEXT', 'LIST_TABS',
        'NAVIGATE', 'SNAPSHOT', 'SCAN', 'FIND', 'CLICK', 'CLICK_AT', 'TYPE',
        'READ_VALUE', 'WAIT', 'WAIT_FOR_TEXT', 'HOVER', 'KEY', 'SELECT_OPTION',
        'FILL_FORM', 'HANDLE_DIALOG', 'GET_LOGS', 'READ_NETWORK', 'SET_CHECKED', 'INSPECT', 'SCROLL', 'CAPTURE_AT_VIEWPORT',
      ],
      provider: profile,
      ts: Date.now(),
    });
    heartbeat = setInterval(() => {
      send({ type: 'PING', ts: Date.now() });
      send({ type: 'STATUS_REQUEST' });
      publishStatus('heartbeat');
    }, 10_000);
    heartbeat.unref?.();
    console.error(`[browserctrl-headless] v${VERSION} connected to ${handshake.extensionEndpoint}`);
  });

  socket.on('message', async (raw) => {
    if (shuttingDown) return;
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    if (message.type === 'STATUS') {
      const sessions = Array.isArray(message.payload?.sessions) ? message.payload.sessions : [];
      try { await manager.reconcileSessions(sessions); }
      catch { console.error('[browserctrl-headless] Context reconciliation failed; will retry on next STATUS.'); }
      return;
    }
    if (message.type === 'PROVIDER_REGISTERED') {
      profile.providerId = message.providerId;
      return;
    }
    if (message.type === 'PONG') return;
    if (message.type === 'COMMAND') {
      const payload = await executor.execute(message);
      send({ type: 'RESULT', requestId: message.requestId, payload });
    }
  });
  socket.on('error', (error) => console.error(`[browserctrl-headless] socket error: ${error.message}`));
  socket.on('close', async (code, reason) => {
    if (!shuttingDown) {
      console.error(`[browserctrl-headless] broker connection closed (${code}: ${reason.toString()})`);
      await close('broker disconnected');
      process.exitCode = 1;
    }
  });
  process.once('SIGINT', () => close('SIGINT').finally(() => process.exit(0)));
  process.once('SIGTERM', () => close('SIGTERM').finally(() => process.exit(0)));
  return { browser, manager, executor, socket, close, profile };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: node headless-provider/index.js [--headed] [--executable PATH] [--handshake FILE]');
    return;
  }
  await runProvider(options);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[browserctrl-headless] ${error.message}`);
    process.exitCode = 1;
  });
}

export { loadHandshake, parseArgs, providerProfile, SUPPORTED_TOOLS };
