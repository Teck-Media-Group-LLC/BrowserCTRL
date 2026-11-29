#!/usr/bin/env node
// BrowserCTRL broker entrypoint.
//
// Long-running daemon. Owns the browser-extension WebSocket (default 8081)
// and the MCP-client WebSocket (default 8082). Multiple MCP-server thin
// clients can connect to the latter at the same time; each gets its own
// session id and its own tab lease, so two agents can drive different tabs
// without stepping on each other.
//
// Discovery is via a handshake file at $BROWSERCTRL_HOME/broker.json (default
// ~/.browserctrl/broker.json), mode 0600, holding the client endpoint URL and a
// 64-char hex auth token. Same-user processes (i.e. MCP servers you've
// launched) can read it; other processes on the same machine cannot.

import { fileURLToPath } from 'url';
import path from 'path';
import dotenv from 'dotenv';

import { buildBrokerConfig } from './src/config.js';
import { bindWebSocketServer } from './src/bind.js';
import { HeadlessSupervisor } from './src/headlessSupervisor.js';
import { BrokerState, CONSTANTS } from './src/state.js';
import { attachExtensionServer, sendServerStatus } from './src/extensionLink.js';
import { attachClientServer, broadcastStatus, executeAutomationCommand } from './src/clientLink.js';
import { SitePluginStore } from './src/sitePluginStore.js';
import { NativeToolStore } from './src/nativeToolStore.js';
import { SitePluginRunner } from './src/sitePluginRunner.js';
import { AutomationRunner } from './src/automation.js';
import { createFlowStore } from './src/flowStore.js';
import { StorageManager } from './src/storageSettings.js';
import {
  acquireLockOrTakeover,
  releaseLock,
  writeHandshake,
  removeHandshake,
  newToken,
  loadOrCreateExtensionToken,
  handshakePath,
  browserctrlHome
} from './src/handshake.js';

dotenv.config();

const VERSION = '2.56.1';
const STARTED_AT = Date.now();

async function main() {
  const config = buildBrokerConfig();

  let lockFd;
  try {
    ({ fd: lockFd } = acquireLockOrTakeover());
  } catch (err) {
    if (err && err.code === 'EBROKERRUNNING') {
      console.error(`[browserctrl-broker] another broker is already running (pid ${err.handshake?.pid}). Refusing to start.`);
      console.error('[browserctrl-broker] handshake: ' + JSON.stringify(err.handshake, null, 2));
      process.exit(2);
    }
    throw err;
  }

  let extensionWss;
  let extensionInfo;
  try {
    ({ wss: extensionWss, ...extensionInfo } = await bindWebSocketServer({
      host: config.host,
      requestedPort: config.extensionPort,
      autoFallback: config.autoFallback,
      fallbackAttempts: config.fallbackAttempts,
      label: 'extension',
      // RESULT frames can carry base64 screenshots (retina windows run large).
      // A 50 MB PDF expands to about 67 MB in base64, plus its envelope.
      maxPayload: 72 * 1024 * 1024
    }));
  } catch (err) {
    console.error('[browserctrl-broker] could not bind extension endpoint:', err.message);
    releaseLock(lockFd);
    process.exit(1);
  }

  let clientWss;
  let clientInfo;
  try {
    ({ wss: clientWss, ...clientInfo } = await bindWebSocketServer({
      host: config.host,
      requestedPort: config.clientPort,
      autoFallback: config.autoFallback,
      fallbackAttempts: config.fallbackAttempts,
      label: 'client',
      // Session commands are small; anything bigger is malformed or hostile.
      maxPayload: 2 * 1024 * 1024
    }));
  } catch (err) {
    console.error('[browserctrl-broker] could not bind client endpoint:', err.message);
    try { extensionWss.close(); } catch {}
    releaseLock(lockFd);
    process.exit(1);
  }

  const state = new BrokerState({
    version: VERSION,
    startedAt: STARTED_AT,
    host: config.host,
    extensionPort: extensionInfo.listeningPort,
    clientPort: clientInfo.listeningPort,
    preferredHeadlessProvider: config.preferredHeadlessProvider,
    sessionResumeGraceMs: config.sessionResumeGraceMs,
    sessionIdleBoundTimeoutMs: config.sessionIdleBoundTimeoutMs
  });
  state.headlessSupervisor = new HeadlessSupervisor(state, { ...config.headless, home: browserctrlHome(), handshake: handshakePath() });
  state.storage = new StorageManager();
  state.flowStore = createFlowStore();
  const bumpCatalog = () => {
    state.sitePluginCatalogRevision = (state.sitePluginCatalogRevision || 0) + 1;
    state.publishStatus?.('site_plugin_catalog');
  };
  state.sitePluginStore = new SitePluginStore({ dir: state.storage.paths.plugins, onCatalogChange: bumpCatalog });
  state.nativeToolStore = new NativeToolStore({ dir: state.storage.paths.plugins, onCatalogChange: bumpCatalog });
  state.sitePlugins = new SitePluginRunner({ state, store: state.sitePluginStore, native: state.nativeToolStore,
    command: (session, tool, args, token) => executeAutomationCommand(state, session, tool, args, token) });
  state.automation = new AutomationRunner({
    dir: state.storage.paths.automations, store: state.flowStore,
    execute: (session, tool, args) => executeAutomationCommand(state, session, tool, args),
    openSession: run => openAutomationSession(state, run),
    closeSession: session => state.removeSession(session.sessionId, 'automation stopped')
  });
  console.error(`[browserctrl-broker] flow store: edition=${state.flowStore.edition}`);

  const token = newToken();
  // Separate pairing secret for the extension endpoint: the extension proves
  // itself in CLIENT_HELLO before it can be promoted to "the extension"
  // (unauthenticated sockets used to be able to impersonate it — Codex P0).
  // Persisted across broker restarts (v2.9.1): the options page promises
  // "paste once", so a restart must not orphan the paired extension. Lives in
  // ~/.browserctrl/extension-token (0600) because shutdown() deletes broker.json
  // by design. Still published in the handshake file for the paste-once flow.
  const extensionToken = loadOrCreateExtensionToken();

  attachExtensionServer(extensionWss, state, { extensionToken });
  attachClientServer(clientWss, state, { token });

  // Persist handshake for thin clients (and future broker takeovers) to find.
  writeHandshake({
    pid: process.pid,
    startedAt: STARTED_AT,
    extensionEndpoint: `ws://${config.host}:${extensionInfo.listeningPort}`,
    clientEndpoint: `ws://${config.host}:${clientInfo.listeningPort}`,
    token,
    extensionToken,
    portConfig: {
      host: config.host,
      extensionPort: extensionInfo.listeningPort,
      extensionRequestedPort: config.extensionPort,
      extensionFallbackUsed: extensionInfo.fallbackUsed,
      clientPort: clientInfo.listeningPort,
      clientRequestedPort: config.clientPort,
      clientFallbackUsed: clientInfo.fallbackUsed
    }
  });

  console.error(`[browserctrl-broker] v${VERSION} pid=${process.pid}`);
  console.error(`[browserctrl-broker] extension endpoint ws://${config.host}:${extensionInfo.listeningPort}`);
  console.error(`[browserctrl-broker] client endpoint    ws://${config.host}:${clientInfo.listeningPort}`);
  console.error(`[browserctrl-broker] handshake at ${handshakePath()}`);

  // Background sweep: stale sessions, status broadcast on extension state
  // change, and STATUS pushes to the extension (popup UI) whenever the
  // session/lease picture changes.
  let lastBroadcastState = '';
  let lastTopologyKey = '';
  const sweeper = setInterval(() => {
    const suspended = state.recordSweepTick();
    state.sweepStaleSessions(suspended);
    state.sweepExpiredLeases();
    state.sweepIdleSessions();

    const current = JSON.stringify(state.getProviderDirectory());
    if (current !== lastBroadcastState) {
      lastBroadcastState = current;
      broadcastStatus(state);
    }

    const topologyKey = JSON.stringify([
      [...state.sessions.values()].map((s) => [s.sessionId, s.providerId, s.bindingRevision, s.boundTabId]),
      [...state.providers.keys()].flatMap(id => state.getLeaseSummaries(id).map(l => [id, l.tabId, l.sessionId, l.explicit]))
    ]);
    if (topologyKey !== lastTopologyKey) {
      lastTopologyKey = topologyKey;
      sendServerStatus(state, 'topology_change');
      broadcastStatus(state);
    }
  }, CONSTANTS.SWEEP_INTERVAL_MS);

  let shuttingDown = false;
  const shutdown = async (signal, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    state.shuttingDown = true;
    console.error(`[browserctrl-broker] shutting down on ${signal}`);
    clearInterval(sweeper);
    await state.headlessSupervisor.shutdown();
    state.failAllPending('Broker shutting down.', 'BROKER_SHUTDOWN');
    for (const session of state.sessions.values()) {
      try { session.socket.close(1001, 'broker shutdown'); } catch {}
    }
    try { extensionWss.close(); } catch {}
    try { clientWss.close(); } catch {}
    removeHandshake();
    releaseLock(lockFd);
    setTimeout(() => process.exit(exitCode), 100);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));

  // A daemon that dies without removing its handshake leaves every future
  // thin client believing a broker is alive. Treat unexpected errors as
  // fatal-but-clean: log, tear down, remove the handshake, exit non-zero so
  // the next client respawns a fresh broker.
  process.on('uncaughtException', (err) => {
    console.error('[browserctrl-broker] uncaughtException:', err?.stack || err);
    // Crash exits must report failure (a plain shutdown() used to win the
    // exit-code race with 0).
    shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[browserctrl-broker] unhandledRejection:', reason);
    // Rejections are logged but not fatal — a single failed async path in a
    // connection handler should not take down every other session.
  });

  // If stdout/stderr is a TTY and the user didn't ask for foreground, the
  // shell that launched us probably already detached. We just keep the event
  // loop alive on the bound sockets.
}

const isMain = fileURLToPath(import.meta.url) === path.resolve(process.argv[1] || '');
if (isMain) {
  main().catch((err) => {
    console.error('[browserctrl-broker] fatal:', err);
    process.exit(1);
  });
}

export function openAutomationSession(state, run) {
  const session=state.createSession({ clientInfo:{ name:'browserctrl-automation' }, config:{ browser:'real', label:`Automation: ${run.flow.name}` }, socket:null });
  const caller = run.callerSessionId ? state.getSession(run.callerSessionId) : null;
  const callerLane = run.callerLane || '';
  const delegated = new Set();
  try {
    for(const binding of Object.values(run.bindings)) {
      if(state.isRecordedTabReserved(binding.tabId)) throw Object.assign(new Error('Tab is reserved for human recording.'),{code:'RECORDING_TAB_PROTECTED'});
      const existing = caller ? state.leasesFor(caller.providerId).get(binding.tabId) : null;
      const now = Date.now();
      const callerHolds = existing && existing.sessionId === caller.sessionId && existing.expiresAt > now && !existing.draining;
      if (callerHolds) {
        const owningLane = existing.lane || '';
        // Do not steal the caller's lease and do not close the caller's session.
        // A tab in another lane is refused without that lane's page content.
        if (owningLane !== callerLane) {
          throw Object.assign(new Error(`binding tab is held by ${owningLane ? `lane ${owningLane}` : 'the default lane'}`), { code: 'LANE_TAB_MISMATCH', owningLane });
        }
        delegated.add(binding.tabId);
        continue;
      }
      const lease=state.leaseTab({tabId:binding.tabId,sessionId:session.sessionId,explicit:true,lane:''});
      if(!lease.ok) throw Object.assign(new Error(lease.reason),{code:lease.code});
    }
    if (delegated.size) {
      session.delegatedFrom = caller.sessionId;
      session.delegatedLane = callerLane;
      session.delegatedTabIds = delegated;
    }
    return session;
  } catch(error) { state.removeSession(session.sessionId,'automation preflight blocked'); throw error; }
}

export { main };
