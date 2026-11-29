// End-to-end smoke test for the BrowserCTRL broker.
//
// Runs in an isolated BROWSERCTRL_HOME, spawns a real broker, then:
//   - Connects a fake browser extension over ws://.../extension-port
//   - Connects two MCP-client sessions over ws://.../client-port
//   - Verifies HELLO/WELCOME, COMMAND/RESULT round-trips
//   - Verifies that session A's explicit tabId lease blocks session B
//   - Verifies that releasing a tab lets the other session claim it
//   - Tears everything down cleanly
//
// Exits non-zero on the first failed assertion.

import { spawn } from 'child_process';
import { WebSocket, WebSocketServer } from 'ws';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BROKER_ENTRY = path.resolve(__dirname, '../index.js');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-smoke-'));
const extensionPort = 19081;
const clientPort = 19082;

function log(...args) {
  console.error('[smoke]', ...args);
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assert(cond, msg) {
  if (!cond) {
    log('FAIL:', msg);
    process.exit(1);
  }
  log('ok:', msg);
}

function readHandshake() {
  const p = path.join(tmpHome, 'broker.json');
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

async function waitFor(predicate, timeoutMs, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await delay(intervalMs);
  }
  return null;
}

class FakeClient {
  constructor(name, endpoint, token) {
    this.name = name;
    this.endpoint = endpoint;
    this.token = token;
    this.pending = new Map();
    this.statusEvents = [];
    this.sessionId = null;
  }

  async connect() {
    this.ws = new WebSocket(this.endpoint);
    await new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'STATUS') {
        this.statusEvents.push(msg.payload);
        return;
      }
      if (msg.requestId && this.pending.has(msg.requestId)) {
        const p = this.pending.get(msg.requestId);
        this.pending.delete(msg.requestId);
        p.resolve(msg);
      }
    });
    const welcome = await new Promise((resolve, reject) => {
      const onWelcome = (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'WELCOME') { this.ws.off('message', onWelcome); resolve(msg); }
        else if (msg.type === 'AUTH_ERROR') { this.ws.off('message', onWelcome); reject(new Error(msg.message)); }
      };
      this.ws.on('message', onWelcome);
      this.ws.send(JSON.stringify({
        type: 'HELLO', version: 1, token: this.token,
        clientInfo: { name: this.name }
      }));
    });
    this.sessionId = welcome.sessionId;
    return welcome;
  }

  call(message, timeoutMs = 5000) {
    const requestId = `t-${crypto.randomBytes(4).toString('hex')}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`timeout waiting for ${message.type}`));
      }, timeoutMs);
      this.pending.set(requestId, {
        resolve: (m) => { clearTimeout(timer); resolve(m); }
      });
      this.ws.send(JSON.stringify({ ...message, requestId }));
    });
  }

  close() {
    try { this.ws.send(JSON.stringify({ type: 'BYE' })); } catch {}
    try { this.ws.close(); } catch {}
  }
}

class FakeExtension {
  constructor(endpoint, pairingToken) {
    this.endpoint = endpoint;
    this.pairingToken = pairingToken;
    this.handlers = [];
    this.commands = [];
    this.serverStatuses = [];
    this.statusExtras = {};
  }
  async connect() {
    this.ws = new WebSocket(this.endpoint);
    await new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'STATUS') {
        this.serverStatuses.push(msg.payload);
        return;
      }
      if (msg.type === 'COMMAND') {
        this.commands.push(msg);

        // LIST_TABS: tabless inventory result (no _pageContext).
        if (msg.action === 'LIST_TABS') {
          this.ws.send(JSON.stringify({
            type: 'RESULT',
            requestId: msg.requestId,
            payload: {
              success: true,
              action: 'LIST_TABS',
              tabCount: 2,
              tabs: [
                { tabId: 100, windowId: 1, active: true, url: 'https://example.com' },
                { tabId: 200, windowId: 1, active: false, url: 'https://example.org' }
              ]
            }
          }));
          return;
        }

        if (msg.action === 'CREATE_TAB') {
          this.ws.send(JSON.stringify({
            type: 'RESULT',
            requestId: msg.requestId,
            payload: {
              success: true,
              action: 'CREATE_TAB',
              tabId: 400,
              windowId: 1,
              status: msg.waitForLoad === true ? 'complete' : 'loading',
              loadCompleted: msg.waitForLoad === true,
              finalUrl: 'https://example.com',
              title: msg.waitForLoad === true ? 'example' : null
            }
          }));
          return;
        }

        // SLOWTEST: deliberately delayed result for timeout testing.
        if (msg.action === 'SLOWTEST') {
          setTimeout(() => {
            try {
              this.ws.send(JSON.stringify({
                type: 'RESULT',
                requestId: msg.requestId,
                payload: { success: true, action: 'SLOWTEST' }
              }));
            } catch {}
          }, 8000);
          return;
        }

        // Default: synthesize a RESULT echoing the requested tab when present.
        const tabId = msg.tabId || 4242;
        if (tabId === 779 && msg.action === 'CLICK' && (msg.args?.query || msg.query) === 'Open fixture menu') this.fixtureMenuOpen=true;
        this.ws.send(JSON.stringify({
          type: 'RESULT',
          requestId: msg.requestId,
          payload: {
            success: true,
            action: msg.action,
            url: 'https://example.com',
            elementCount: 0,
            fixtureMenuOpen: this.fixtureMenuOpen === true,
            elements: [],
            _pageContext: {
              tabId,
              windowId: 1,
              url: 'https://example.com',
              title: 'example',
              origin: 'https://example.com',
              host: 'example.com'
            }
          }
        }));
      }
    });
    // Send CLIENT_HELLO (with the v2.9 pairing token) + EXTENSION_STATUS so
    // the broker authenticates and marks us ONLINE.
    this.ws.send(JSON.stringify({
      type: 'CLIENT_HELLO',
      clientId: 'fake-ext',
      clientType: 'extension-background',
      pairingToken: this.pairingToken,
      capabilities: ['COMMAND', 'STATUS_REQUEST', 'STATUS_REPORT'],
      provider: {
        protocolVersion: 1,
        providerType: 'webextension',
        executionMode: 'headed',
        browserFamily: 'test-browser',
        isolation: 'tab-lease'
      },
      ts: Date.now()
    }));
    this.ws.send(JSON.stringify({
      type: 'EXTENSION_STATUS',
      clientId: 'fake-ext',
      status: { state: 'ONLINE', reason: 'startup', ts: Date.now() }
    }));
    // Send a heartbeat every 5s so the freshness check passes.
    this.heartbeat = setInterval(() => {
      try {
        this.ws.send(JSON.stringify({
          type: 'EXTENSION_STATUS',
          clientId: 'fake-ext',
          status: { state: 'ONLINE', reason: 'heartbeat', ts: Date.now(), ...this.statusExtras }
        }));
      } catch {}
    }, 5000);
  }
  // v2.36/2.37: held emulations ride along on every status the extension
  // reports. Sticky, because markExtensionHeartbeat replaces the whole status
  // object — a plain heartbeat would otherwise erase them.
  reportEmulations(extras) {
    this.statusExtras = extras && Object.keys(extras).length ? { ...extras } : {};
    this.ws.send(JSON.stringify({
      type: 'EXTENSION_STATUS',
      clientId: 'fake-ext',
      status: { state: 'ONLINE', reason: 'emulation', ts: Date.now(), ...this.statusExtras }
    }));
  }
  close() {
    clearInterval(this.heartbeat);
    try { this.ws.close(); } catch {}
  }
}

async function main() {
  log('tmp BROWSERCTRL_HOME =', tmpHome);

  const broker = spawn(process.execPath, [BROKER_ENTRY,
    '--extension-port', String(extensionPort),
    '--client-port', String(clientPort),
    '--no-auto-fallback',
    '--foreground'
  ], {
    env: { ...process.env, BROWSERCTRL_HOME: tmpHome },
    stdio: ['ignore', 'inherit', 'inherit']
  });

  let brokerExited = false;
  broker.on('exit', (code, signal) => {
    brokerExited = true;
    log('broker exited code=', code, 'signal=', signal);
  });

  // Wait for the handshake file.
  const handshake = await waitFor(() => readHandshake(), 5000);
  assert(handshake, 'broker wrote handshake file');
  assert(handshake.token && handshake.token.length === 64, 'handshake has a 64-char token');
  assert(handshake.clientEndpoint.endsWith(`:${clientPort}`), 'handshake reports configured client endpoint');

  // Connect the fake extension first so commands have somewhere to go.
  assert(handshake.extensionToken && handshake.extensionToken.length === 64, 'handshake has an extension pairing token');

  // v2.9 auth: an impostor without the pairing token must be rejected and
  // must not evict or impersonate the extension.
  {
    const impostor = new WebSocket(handshake.extensionEndpoint);
    await new Promise((resolve) => { impostor.once('open', resolve); impostor.once('error', resolve); });
    const closed = new Promise((resolve) => impostor.once('close', (code) => resolve(code)));
    impostor.send(JSON.stringify({ type: 'CLIENT_HELLO', clientId: 'evil', pairingToken: 'wrong-token', ts: Date.now() }));
    const closeCode = await Promise.race([closed, new Promise((r) => setTimeout(() => r('timeout'), 3000))]);
    assert(closeCode === 4003, `impostor with bad token is closed with 4003 (got ${closeCode})`);
  }
  {
    const impostor2 = new WebSocket(handshake.extensionEndpoint);
    await new Promise((resolve) => { impostor2.once('open', resolve); impostor2.once('error', resolve); });
    const closed2 = new Promise((resolve) => impostor2.once('close', (code) => resolve(code)));
    // Pre-auth non-hello traffic must be dropped and the socket closed.
    impostor2.send(JSON.stringify({ type: 'RESULT', requestId: 'r-forged', payload: { success: true } }));
    const closeCode2 = await Promise.race([closed2, new Promise((r) => setTimeout(() => r('timeout'), 3000))]);
    assert(closeCode2 === 4003, `pre-auth RESULT gets the socket closed (got ${closeCode2})`);
  }

  const ext = new FakeExtension(handshake.extensionEndpoint, handshake.extensionToken);
  await ext.connect();
  // Give the broker a tick to mark extension state ONLINE.
  await delay(150);

  // Two MCP-client sessions.
  const a = new FakeClient('session-a', handshake.clientEndpoint, handshake.token);
  const b = new FakeClient('session-b', handshake.clientEndpoint, handshake.token);
  const welcomeA = await a.connect();
  const welcomeB = await b.connect();
  assert(welcomeA.sessionId && welcomeA.sessionId.startsWith('s-'), 'session A got a session id');
  assert(welcomeB.sessionId && welcomeB.sessionId !== welcomeA.sessionId, 'session B got a distinct session id');
  assert(welcomeA.extension?.connected === true, 'session A welcome reports extension connected');

  // Bad token must fail.
  const bad = new FakeClient('bad', handshake.clientEndpoint, 'not-the-right-token');
  let badThrew = false;
  try { await bad.connect(); } catch (err) { badThrew = true; }
  assert(badThrew, 'bad-token client is rejected');

  // STATUS_REQUEST.
  const status = await a.call({ type: 'STATUS_REQUEST' });
  assert(status.payload.success, 'STATUS_REQUEST returns success');
  assert(Array.isArray(status.payload.sessions), 'STATUS_REQUEST returns sessions array');
  assert(status.payload.sessions.length === 2, 'broker sees both sessions');
  assert(status.payload.executionProvider?.browserFamily === 'test-browser', 'provider capability profile round-trips through status');
  assert(status.payload.recordingIsolation?.ownershipKnown === true, 'STATUS_REQUEST exposes authoritative recording-isolation snapshot');

  // Sessions are operator-visible and may choose their default lease TTL.
  const configured = await a.call({
    type: 'UPDATE_SESSION',
    config: {
      label: 'research-agent',
      purpose: 'smoke-test session routing',
      agentId: 'worker-a',
      defaultLeaseTtlMs: 120000
    },
    clientInfo: { host: 'smoke-host', platform: process.platform }
  });
  assert(configured.payload?.success === true, 'session metadata can be configured');
  assert(configured.payload?.session?.label === 'research-agent', 'configured session label is returned');

  // Session A acts on tab 100 — implicit lease.
  const cmdA1 = await a.call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId: 100 } });
  assert(cmdA1.type === 'RESULT', 'A got RESULT for tab 100');
  assert(cmdA1.payload?.success === true, 'tab 100 command succeeded');
  assert(cmdA1.payload?._pageContext?.tabId === 100, '_pageContext echoes tab 100');
  const commandA1Wire = ext.commands.at(-1);
  assert(commandA1Wire?.brokerSession?.sessionId === welcomeA.sessionId, 'provider command includes originating session id');
  assert(commandA1Wire?.brokerSession?.label === 'research-agent', 'provider command includes session label');
  assert(commandA1Wire?.recordingIsolation?.ownershipKnown === true, 'provider command includes command-time ownership snapshot');
  assert(commandA1Wire?.recordingIsolation?.inFlightTabs?.some((entry) => entry.tabId === 100), 'command snapshot includes its in-flight target before dispatch');

  // Session B tries the same tab — should hit lease conflict.
  const cmdB1 = await b.call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId: 100 } });
  assert(cmdB1.payload?.success === false, 'B blocked on tab 100');
  assert(cmdB1.payload?.code === 'TAB_LEASED_TO_OTHER_SESSION', 'B got TAB_LEASED_TO_OTHER_SESSION');
  assert(cmdB1.payload?.leaseConflict?.holder === welcomeA.sessionId, 'conflict names session A as holder');

  // Session B acts on a *different* tab — should succeed.
  const cmdB2 = await b.call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId: 200 } });
  assert(cmdB2.payload?.success === true, 'B succeeded on tab 200');

  // v2.31: dedicated query-only compound typing routes through the existing
  // TYPE action so the extension reuses query resolution, submit safety, and
  // navigation evidence rather than growing a second implementation.
  const compound = await b.call({
    type: 'COMMAND',
    action: 'type_and_submit',
    args: { tabId: 200, query: 'Search', text: 'Browser extension', submit: 'enter', waitForNavigation: true }
  });
  assert(compound.payload?.success === true, 'type_and_submit command succeeded');
  const compoundWire = ext.commands.at(-1);
  assert(compoundWire?.action === 'TYPE', 'type_and_submit translates to extension TYPE');
  assert(compoundWire?.query === 'Search' && compoundWire?.submit === 'enter' && compoundWire?.waitForNavigation === true,
    'type_and_submit preserves query, submit, and navigation arguments');

  const historyNav = await b.call({
    type: 'COMMAND',
    action: 'navigate_and_wait',
    args: { tabId: 200, historyAction: 'back', waitForNavigation: true, requireNavigation: true }
  });
  assert(historyNav.payload?.success === true, 'navigate_and_wait command succeeded');
  const historyWire = ext.commands.at(-1);
  assert(historyWire?.action === 'NAVIGATE' && historyWire?.historyAction === 'back'
    && historyWire?.waitForNavigation === true && historyWire?.requireNavigation === true,
  'navigate_and_wait translates to one guarded NAVIGATE command');

  // v2.32: tab creation and load waiting stay in one CREATE_TAB command, so
  // small models never have to copy the returned tab id into wait_for_load.
  const createdAndReady = await b.call({
    type: 'COMMAND',
    action: 'create_tab_and_wait',
    args: { url: 'https://example.com', waitForLoad: true, timeoutMs: 12000 }
  });
  assert(createdAndReady.payload?.success === true && createdAndReady.payload?.loadCompleted === true,
    'create_tab_and_wait returns a ready tab');
  const createWire = ext.commands.at(-1);
  assert(createWire?.action === 'CREATE_TAB' && createWire?.waitForLoad === true,
    'create_tab_and_wait translates to one load-waiting CREATE_TAB command');
  assert(createWire?.recordingIsolation?.pendingAgentCreates === 1,
    'create_tab_and_wait reserves agent child creation before extension dispatch');
  const staleCreatedSwitch = await b.call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId: 701 } });
  assert(staleCreatedSwitch.payload?.success === false && staleCreatedSwitch.payload?.code === 'SESSION_TAB_MISMATCH',
    'created-tab affinity rejects an unleased stale tab id');
  const releaseCreated = await b.call({ type: 'RELEASE_TAB', tabId: 400 });
  assert(releaseCreated.payload?.released === true, 'create_tab_and_wait leases its returned tab');

  // v2.37: frame targeting. The broker must forward frame arguments untouched
  // and must not treat a frame-targeted command as anything special — frame
  // resolution is the extension's job, tab leasing stays the broker's.
  const framesRes = await b.call({ type: 'COMMAND', action: 'list_frames', args: { tabId: 200 } });
  assert(framesRes.payload?.success === true, 'list_frames routed through broker');
  assert(ext.commands.at(-1)?.action === 'LIST_FRAMES', 'list_frames translates to LIST_FRAMES');

  const inFrame = await b.call({
    type: 'COMMAND',
    action: 'click_element',
    args: { tabId: 200, query: 'Pay', frameId: 7 }
  });
  assert(inFrame.payload?.success === true, 'frame-targeted click routed through broker');
  const inFrameWire = ext.commands.at(-1);
  assert(inFrameWire?.action === 'CLICK' && inFrameWire?.frameId === 7 && inFrameWire?.query === 'Pay',
    'frameId is forwarded to the extension alongside the action arguments');
  assert(inFrameWire?.args?.frameId === 7, 'frameId also travels inside the args envelope');

  const bySelector = await b.call({
    type: 'COMMAND',
    action: 'get_page_text',
    args: { tabId: 200, frameSelector: 'iframe#checkout' }
  });
  assert(bySelector.payload?.success === true, 'frameSelector-targeted read routed through broker');
  assert(ext.commands.at(-1)?.frameSelector === 'iframe#checkout', 'frameSelector is forwarded verbatim');

  // v2.37: sweep additions — one-call diagnosis, AX grounding, and the
  // network cursor/failure filters.
  const diag = await b.call({ type: 'COMMAND', action: 'diagnose_page', args: { tabId: 200 } });
  assert(diag.payload?.success === true, 'diagnose_page routed through broker');
  assert(ext.commands.at(-1)?.action === 'DIAGNOSE_PAGE', 'diagnose_page translates to DIAGNOSE_PAGE');

  const ax = await b.call({
    type: 'COMMAND',
    action: 'read_accessibility_tree',
    args: { tabId: 200, selector: 'main', maxNodes: 50 }
  });
  assert(ax.payload?.success === true, 'read_accessibility_tree routed through broker');
  assert(ext.commands.at(-1)?.action === 'READ_AX_TREE' && ext.commands.at(-1)?.maxNodes === 50,
    'read_accessibility_tree forwards its selector scope and node cap');

  const netRes = await b.call({
    type: 'COMMAND',
    action: 'read_network',
    args: { tabId: 200, onlyErrors: true, sinceSeq: 42, slowerThanMs: 1000 }
  });
  assert(netRes.payload?.success === true, 'read_network routed through broker');
  const netWire = ext.commands.at(-1);
  assert(netWire?.action === 'READ_NETWORK' && netWire?.onlyErrors === true
    && netWire?.sinceSeq === 42 && netWire?.slowerThanMs === 1000,
  'read_network forwards its cursor and failure/latency filters');

  const consoleRes = await b.call({
    type: 'COMMAND',
    action: 'read_console',
    args: { tabId: 200, sinceSeq: 7, includeStack: true, source: 'cdp', clear: true }
  });
  assert(consoleRes.payload?.success === true, 'read_console routed through broker');
  const consoleWire = ext.commands.at(-1);
  assert(consoleWire?.sinceSeq === 7 && consoleWire?.includeStack === true
    && consoleWire?.source === 'cdp' && consoleWire?.clear === true,
  'read_console forwards its cursor, stack, source and clear arguments');

  // v2.37: computed-style reads, element crops and structured waits all route
  // as ordinary tab-scoped commands with their arguments preserved.
  const styleRes = await b.call({
    type: 'COMMAND',
    action: 'get_computed_style',
    args: { tabId: 200, selector: '#buy', properties: ['color', '--brand'], group: 'text' }
  });
  assert(styleRes.payload?.success === true, 'get_computed_style routed through broker');
  const styleWire = ext.commands.at(-1);
  assert(styleWire?.action === 'GET_COMPUTED_STYLE' && styleWire?.selector === '#buy'
    && Array.isArray(styleWire?.properties) && styleWire.properties.includes('--brand')
    && styleWire?.group === 'text',
  'get_computed_style forwards selector, properties and group');

  const cropRes = await b.call({
    type: 'COMMAND',
    action: 'capture_element',
    args: { tabId: 200, selector: '.card', padding: 12 }
  });
  assert(cropRes.payload?.success === true, 'capture_element routed through broker');
  assert(ext.commands.at(-1)?.action === 'CAPTURE_ELEMENT' && ext.commands.at(-1)?.padding === 12,
    'capture_element forwards its selector and padding');

  const waitMap = [
    ['wait_for_attribute', 'WAIT_ATTRIBUTE', { selector: '#p', attribute: 'aria-busy', equals: 'false' }],
    ['wait_for_value', 'WAIT_VALUE', { selector: '#total', contains: '$' }],
    ['wait_for_style_match', 'WAIT_STYLE', { selector: '#p', properties: { opacity: '1' } }],
    ['wait_for_count_stable', 'WAIT_COUNT_STABLE', { selector: '.row', stableForMs: 500, minCount: 1 }]
  ];
  for (const [tool, action, extra] of waitMap) {
    const res = await b.call({ type: 'COMMAND', action: tool, args: { tabId: 200, ...extra } });
    assert(res.payload?.success === true, `${tool} routed through broker`);
    assert(ext.commands.at(-1)?.action === action, `${tool} translates to ${action}`);
  }
  assert(ext.commands.at(-1)?.stableForMs === 500 && ext.commands.at(-1)?.minCount === 1,
    'wait_for_count_stable preserves its stability window and minimum');

  // v2.36: layout introspection and persistent viewport emulation.
  // Explicitly select each emulation fixture tab after the created-tab
  // affinity test above; unrelated stale IDs must remain rejected.
  await b.call({ type: 'LEASE_TAB', tabId: 500 });
  const layout = await b.call({
    type: 'COMMAND',
    action: 'inspect_layout',
    args: { tabId: 500, selector: '#panel', maxAncestors: 20 }
  });
  assert(layout.payload?.success === true, 'inspect_layout routed through broker');
  const layoutWire = ext.commands.at(-1);
  assert(layoutWire?.action === 'INSPECT_LAYOUT' && layoutWire?.selector === '#panel' && layoutWire?.maxAncestors === 20,
    'inspect_layout translates to INSPECT_LAYOUT with its selector and ancestor cap');

  const emulate = await b.call({
    type: 'COMMAND',
    action: 'set_viewport_emulation',
    args: { tabId: 500, viewport: 'mobile', autoClearMs: 60000 }
  });
  assert(emulate.payload?.success === true, 'set_viewport_emulation routed through broker');
  const emulateWire = ext.commands.at(-1);
  assert(emulateWire?.action === 'SET_VIEWPORT_EMULATION' && emulateWire?.viewport === 'mobile' && emulateWire?.autoClearMs === 60000,
    'set_viewport_emulation translates with its preset and auto-clear deadline');

  // v2.37: media emulation rides the same hold/fence machinery.
  const media = await b.call({
    type: 'COMMAND',
    action: 'set_media_emulation',
    args: { tabId: 500, colorScheme: 'dark', mediaType: 'print' }
  });
  assert(media.payload?.success === true, 'set_media_emulation routed through broker');
  const mediaWire = ext.commands.at(-1);
  assert(mediaWire?.action === 'SET_MEDIA_EMULATION' && mediaWire?.colorScheme === 'dark' && mediaWire?.mediaType === 'print',
    'set_media_emulation translates with its colour scheme and media type');

  // A held emulation resizes/retints the user's real tab, so it must be visible
  // in status and must not outlive the lease that justified it.
  ext.reportEmulations({
    viewportEmulations: [{ tabId: 500, viewport: 'mobile', width: 375, height: 667 }],
    mediaEmulations: [{ tabId: 500, colorScheme: 'dark' }]
  });
  await delay(150);
  const emulatedStatus = await b.call({ type: 'STATUS_REQUEST' });
  assert(emulatedStatus.payload?.viewportEmulations?.some((e) => e.tabId === 500),
    'bridge status surfaces the held viewport emulation');
  assert(emulatedStatus.payload?.mediaEmulations?.some((e) => e.tabId === 500),
    'bridge status surfaces the held media emulation');

  const releaseEmulated = await b.call({ type: 'RELEASE_TAB', tabId: 500 });
  assert(releaseEmulated.payload?.released === true, 'B released the emulated tab 500');
  await delay(200);
  assert(ext.commands.some((c) => c.action === 'CLEAR_EMULATION' && c.tabId === 500),
    'releasing the lease fires one CLEAR_EMULATION covering every held kind');
  ext.reportEmulations({});
  await delay(150);
  const clearedStatus = await b.call({ type: 'STATUS_REQUEST' });
  assert((clearedStatus.payload?.viewportEmulations || []).length === 0
    && (clearedStatus.payload?.mediaEmulations || []).length === 0,
  'bridge status reports no emulation once it is cleared');

  // A media-only hold must ALSO trigger the release clear — the broker keys off
  // any kind, not just viewport.
  await b.call({ type: 'LEASE_TAB', tabId: 501 });
  await b.call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId: 501 } });
  ext.reportEmulations({ mediaEmulations: [{ tabId: 501, colorScheme: 'dark' }] });
  await delay(150);
  const beforeMediaOnly = ext.commands.filter((c) => c.action === 'CLEAR_EMULATION').length;
  await b.call({ type: 'RELEASE_TAB', tabId: 501 });
  await delay(200);
  assert(ext.commands.filter((c) => c.action === 'CLEAR_EMULATION').length === beforeMediaOnly + 1,
    'a media-only hold still triggers the lease-release clear');
  ext.reportEmulations({});
  await delay(150);

  // LIST_SESSIONS visibility.
  const ls = await a.call({ type: 'LIST_SESSIONS' });
  assert(ls.payload.sessions.length === 2, 'list_sessions sees 2 sessions');
  assert(ls.payload.leases.length === 2, 'list_sessions sees 2 leases');
  const leaseTabs = new Set(ls.payload.leases.map((l) => l.tabId));
  assert(leaseTabs.has(100) && leaseTabs.has(200), 'leases cover tab 100 and tab 200');
  const configuredA = ls.payload.sessions.find((s) => s.sessionId === welcomeA.sessionId);
  const lease100 = ls.payload.leases.find((l) => l.tabId === 100);
  assert(configuredA?.agentId === 'worker-a', 'list_sessions exposes agent identity');
  assert(lease100?.ttlMs === 120000, 'session default lease TTL applies to new leases');

  // Release tab 100, then B should be able to claim it.
  const release = await a.call({ type: 'RELEASE_TAB', tabId: 100 });
  assert(release.payload.released === true, 'A released tab 100');
  const cmdB3 = await b.call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId: 100 } });
  assert(cmdB3.payload?.success === true, 'B succeeded on tab 100 after release');

  // Explicit lease for session A on tab 300.
  const lease = await a.call({ type: 'LEASE_TAB', tabId: 300 });
  assert(lease.payload.success === true, 'A explicit-leased tab 300');
  const cmdB4 = await b.call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId: 300 } });
  assert(cmdB4.payload?.success === false, 'B blocked on explicit-leased tab 300');
  assert(cmdB4.payload?.code === 'TAB_LEASED_TO_OTHER_SESSION', 'B got conflict on tab 300');

  // v2.1: list_tabs is tabless — must not create a lease or bind a tab.
  const tabsRes = await b.call({ type: 'COMMAND', action: 'list_tabs' });
  assert(tabsRes.payload?.success === true, 'list_tabs routed through broker');
  assert(tabsRes.payload?.tabCount === 2, 'list_tabs returned fake inventory');
  const lsAfterTabs = await b.call({ type: 'LIST_SESSIONS' });
  const bSession = lsAfterTabs.payload.sessions.find((s) => s.sessionId === welcomeB.sessionId);
  assert(bSession.boundTabId !== null && bSession.boundTabId !== undefined
    ? bSession.boundTabId !== 4242 : true, 'list_tabs did not bind the fallback tab');

  // v2.9 atomic-lease guard: an unbound session may NOT use the active-tab
  // fallback while other sessions hold leases — the active tab could be
  // theirs, and the broker only learns the resolved tab after execution.
  const c = new FakeClient('session-c', handshake.clientEndpoint, handshake.token);
  await c.connect();
  const cFallback = await c.call({ type: 'COMMAND', action: 'get_page_elements', args: {} });
  assert(cFallback.payload?.code === 'EXPLICIT_TAB_REQUIRED', 'active-tab fallback refused while foreign leases exist');
  const cExplicit = await c.call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId: 700 } });
  assert(cExplicit.payload?.success === true, 'same session succeeds with an explicit unleased tabId');

  // v2.1: per-command timeoutMs is honored (clamped to >= 5s minimum).
  const t0 = Date.now();
  const slow = await b.call({ type: 'COMMAND', action: 'SLOWTEST', timeoutMs: 5000, args: { tabId: 200 } }, 12000);
  const elapsed = Date.now() - t0;
  assert(slow.payload?.success === false, 'slow command failed');
  assert(slow.payload?.code === 'COMMAND_TIMEOUT', 'slow command timed out with COMMAND_TIMEOUT');
  assert(elapsed >= 4500 && elapsed < 7500, `timeout fired near requested 5s (took ${elapsed}ms)`);

  // Recording reservations are extension-authored durable human scope. The
  // broker rejects ownership/mutation attempts before a lease, but forwards a
  // narrow observer without pending/binding ownership so reading cannot pause
  // the demonstration.
  ext.reportEmulations({ recordingReservation: { recordingId: 'rec-test', generation: 'rg-test', includedTabIds: [909] } });
  ext.ws.send(JSON.stringify({ type: 'STATUS_REQUEST', clientId: 'fake-ext', ts: Date.now(), reason: 'recording-isolation-test' }));
  await delay(80);
  assert(ext.serverStatuses.some((s) => s.recordingIsolation?.ownershipKnown === true), 'extension STATUS carries recording-isolation topology');
  const observer = new FakeClient('recording-observer', handshake.clientEndpoint, handshake.token);
  await observer.connect();
  const deniedLease = await observer.call({ type: 'LEASE_TAB', tabId: 909 });
  assert(deniedLease.payload?.code === 'RECORDING_TAB_PROTECTED', 'reserved recording tab rejects an explicit lease');
  const deniedMutation = await observer.call({ type: 'COMMAND', action: 'click_element', args: { tabId: 909, id: 'save' } });
  assert(deniedMutation.payload?.code === 'RECORDING_TAB_PROTECTED', 'reserved recording tab rejects mutation before extension dispatch');
  const observed = await observer.call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId: 909 } });
  assert(observed.payload?.success === true, 'read-only observer can inspect a reserved recording tab');
  const observerWire = ext.commands.at(-1);
  assert(observerWire?.brokerSession?.recordingObserver === true, 'observer command is marked to the extension');
  const observers = await observer.call({ type: 'LIST_SESSIONS' });
  const observerSession = observers.payload?.sessions?.find((s) => s.sessionId === observer.sessionId);
  assert(observerSession?.boundTabId === null, 'observer result does not bind or lease the recorded tab');
  observer.close();

  // Closing session A should release all its leases.
  a.close();
  await delay(200);
  const cmdB5Blocked = await b.call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId: 300 } });
  assert(cmdB5Blocked.payload?.code === 'SESSION_TAB_MISMATCH',
    'released foreign tab still requires an explicit session switch');
  const leaseB300 = await b.call({ type: 'LEASE_TAB', tabId: 300 });
  assert(leaseB300.payload?.success === true, 'B explicitly switches its session lease to tab 300');
  const cmdB5 = await b.call({ type: 'COMMAND', action: 'get_page_elements', args: { tabId: 300 } });
  assert(cmdB5.payload?.success === true, 'B succeeded on tab 300 after explicit lease');

  // v2.9.2 residual-race fix (adversarial review of an internal ticket): with NO
  // leases anywhere but more than one session attached, the active-tab
  // fallback used to let two fresh sessions race onto the same active tab —
  // the lease is only created from the RESULT, too late to exclude the peer.
  // Now any attached peer disables the fallback; a sole session keeps it.
  b.close();
  c.close();
  await delay(200);
  const d = new FakeClient('session-d', handshake.clientEndpoint, handshake.token);
  await d.connect();
  const e = new FakeClient('session-e', handshake.clientEndpoint, handshake.token);
  await e.connect();
  const dFallback = await d.call({ type: 'COMMAND', action: 'get_page_elements', args: {} });
  assert(dFallback.payload?.code === 'EXPLICIT_TAB_REQUIRED',
    'fresh-session fallback refused while a peer session is attached (no leases held)');
  const eFallback = await e.call({ type: 'COMMAND', action: 'get_page_elements', args: {} });
  assert(eFallback.payload?.code === 'EXPLICIT_TAB_REQUIRED',
    'second fresh session equally refused (fallback race closed)');
  e.close();
  await delay(200);
  const dSolo = await d.call({ type: 'COMMAND', action: 'get_page_elements', args: {} });
  assert(dSolo.payload?.success === true, 'sole remaining session keeps the active-tab fallback');

  // Declarative automation takes the same guarded provider path, with its own
  // session and multiple explicitly bound tabs. No real browser is connected.
  const snapshotCheck = target => ({ target, tool:'get_page_snapshot', args:{}, path:'url', op:'equals', value:'https://example.com' });
  const automationFlow = { flowFormat:1, executionMode:'automation-v1', name:'protocol-automation',
    bindings:{entry:{url:'https://example.com'},other:{url:'https://example.com'}},
    guards:[snapshotCheck('entry')], steps:[
      {key:'first-click',label:'Click first fixture',target:'entry',tool:'click_element',args:{query:'Save'},sensitive:true,after:[snapshotCheck('entry')]},
      {key:'second-click',label:'Click second fixture',target:'other',tool:'click_element',args:{query:'Save'},after:[snapshotCheck('other')]}
    ] };
  const savedAutomation = await d.call({type:'FLOW_OP',op:'save',flow:automationFlow});
  assert(savedAutomation.payload?.success === true, 'automation definitions save through existing flow store');
  const exported = await d.call({type:'FLOW_OP',op:'export-automation',name:automationFlow.name});
  assert(exported.payload?.bundle?.format === 'browserctrl-automation', 'automation package exports over broker protocol');
  const preview = await d.call({type:'FLOW_OP',op:'automation',operation:'preview',name:automationFlow.name,tabs:{entry:777,other:778}});
  const previewRun=preview.payload?.run;
  assert(previewRun?.state === 'ready','automation preview is ready without execution');
  const started = await d.call({type:'FLOW_OP',op:'automation',operation:'start',runId:previewRun.runId,digest:previewRun.digest,authorize:true});
  assert(started.payload?.success === true,'authorized automation starts');
  let automationStatus;
  for(let attempt=0;attempt<100;attempt++) {
    automationStatus=(await d.call({type:'FLOW_OP',op:'automation',operation:'status',runId:previewRun.runId})).payload?.run;
    if(automationStatus?.state !== 'running') break;
    await delay(20);
  }
  assert(automationStatus?.state === 'completed','automation completes across two scoped tabs');
  const automatedClicks=ext.commands.filter(msg => msg.action === 'CLICK' && [777,778].includes(msg.tabId));
  assert(automatedClicks.length === 2 && automatedClicks[0].confirmSensitive === true, 'authorized sensitive step and both clicks reach normal provider path');
  assert(automatedClicks.every(msg=>msg.args.idempotencyKey?.startsWith('automation:')), 'automation steps carry stable idempotency keys');
  const finalState=await d.call({type:'STATUS_REQUEST'});
  assert(!finalState.payload.leases.some(lease=>[777,778].includes(lease.tabId)), 'automation releases its tab leases on completion');

  const menuCheck={target:'entry',tool:'get_page_snapshot',args:{},path:'fixtureMenuOpen',op:'equals',value:true};
  const hybrid={flowFormat:1,executionMode:'automation-v1',name:'protocol-hybrid',bindings:{entry:{url:'https://example.com'}},guards:[snapshotCheck('entry')],steps:[
    {key:'select-option',label:'Select fixture option',target:'entry',tool:'click_element',args:{query:'Fixture option'},before:[menuCheck],after:[menuCheck],recoveries:[
      {key:'open-menu',label:'Open fixture menu',target:'entry',tool:'click_element',args:{query:'Open fixture menu'},after:[menuCheck]}
    ]}
  ]};
  assert((await d.call({type:'FLOW_OP',op:'save',flow:hybrid})).payload?.success===true,'hybrid definition saves');
  const hybridRun=(await d.call({type:'FLOW_OP',op:'automation',operation:'preview',name:hybrid.name,tabs:{entry:779}})).payload.run;
  const hybridCall=operation=>d.call({type:'FLOW_OP',op:'automation',operation,runId:hybridRun.runId,digest:hybridRun.digest,authorize:true,recoveryKey:'open-menu'});
  async function hybridSettled(){let r;for(let n=0;n<100;n++){r=(await hybridCall('status')).payload.run;if(r.state!=='running')return r;await delay(20);}throw Error('hybrid did not settle');}
  await hybridCall('start');
  assert((await hybridSettled()).state==='needs_agent','pre-action UI exception yields to agent');
  assert(!ext.commands.some(msg=>msg.action==='CLICK'&&msg.tabId===779),'handoff does not dispatch an unready action');
  assert((await hybridCall('recover')).payload?.success===true,'reviewed recovery accepted through protocol');
  assert((await hybridSettled()).state==='completed','executor resumes after agent-selected recovery');
  assert(ext.commands.filter(msg=>msg.action==='CLICK'&&msg.tabId===779).length===2,'one UI recovery and one approved action execute');

  // Storage management uses the same authenticated protocol and stages paths.
  const storageStatus=(await d.call({type:'FLOW_OP',op:'storage',operation:'status'})).payload;
  assert(storageStatus?.success===true && storageStatus.effective.flows,'storage locations are inspectable');
  const storageDenied=(await d.call({type:'FLOW_OP',op:'storage',operation:'configure',paths:{recordings:storageStatus.effective.recordings+'-new'}})).payload;
  assert(storageDenied?.code==='CONFIRMATION_REQUIRED','storage changes require confirmation');
  const storageChanged=(await d.call({type:'FLOW_OP',op:'storage',operation:'configure',paths:{recordings:storageStatus.effective.recordings+'-new'},confirmSensitive:true})).payload;
  assert(storageChanged?.restartRequired===true && storageChanged.effective.recordings===storageStatus.effective.recordings,'storage locations do not rebind an active broker');
  const archive=(await d.call({type:'FLOW_OP',op:'storage',operation:'archive-recording',recording:{id:'rec-protocol',stoppedAt:123,name:'fixture',events:[]}})).payload;
  assert(archive?.success===true,'completed recording archives through broker');
  assert((await d.call({type:'FLOW_OP',op:'storage',operation:'list-recordings'})).payload.recordings.length===1,'archived recording appears in storage listing');
  const trashRecord=(await d.call({type:'FLOW_OP',op:'storage',operation:'trash-recording',recordingId:'rec-protocol',confirmSensitive:true})).payload;
  assert(trashRecord?.success===true && trashRecord.recoverablePath,'recording trash is recoverable');
  await d.call({type:'FLOW_OP',op:'delete',name:hybrid.name,confirmSensitive:true});
  const trashHistory=(await d.call({type:'FLOW_OP',op:'trash-history',name:hybrid.name,confirmSensitive:true})).payload;
  assert(trashHistory?.success===true && trashHistory.trashPath,'archived automation history can be managed by agents');

  // Cleanup.
  d.close();
  ext.close();
  broker.kill('SIGTERM');
  await waitFor(() => brokerExited, 3000);
  log('all assertions passed');
  process.exit(0);
}

main().catch((err) => {
  log('uncaught:', err);
  process.exit(1);
});
