// Extension WebSocket endpoint. Wire-compatible with the legacy mcp-server
// implementation so the browser extension (extension/background.js) needs
// zero changes:
//
//   ext -> broker:  CLIENT_HELLO, PING, STATUS_REQUEST, EXTENSION_STATUS, RESULT
//   broker -> ext:  PONG, STATUS, COMMAND
//
// The legacy real extension retains replacement semantics. Other providers
// coexist under distinct IDs and immutable socket generations.
//
// v2.9.0: the endpoint is authenticated. A socket must present the pairing
// token (handshake file `extensionToken`, pasted once into the extension's
// options) in CLIENT_HELLO before any other message is processed or the
// current extension is replaced.

import { timingSafeEqual } from 'node:crypto';
import { substituteSecrets, resolveProxySecrets, maskResult, checkFlowPlaceholders } from './secrets.js';
import { exportAutomation, importAutomation, validateAutomation } from './automation.js';

function safeSend(ws, message) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(message));
    return true;
  } catch (err) {
    console.error('[browserctrl-broker:extension] send failed');
    return false;
  }
}

export function sendServerStatus(state, reason = 'status') {
  for (const provider of state.providers.values()) {
    if (!provider.socket) continue;
    const status = state.getBridgeStatus(null, provider.id);
    safeSend(provider.socket, {
      type: 'STATUS',
      payload: {
        state: status.state,
        reason,
        pid: status.server.pid,
        startedAt: status.server.startedAt,
        version: status.server.version,
        extensionStatus: status.extension,
        executionProvider: status.executionProvider,
        // Session + lease summaries feed the extension popup UI.
        sessions: status.sessions,
        leases: status.leases,
        // Command envelopes carry this too, but STATUS keeps popup-started
        // recordings supplied with fresh broker-authoritative ownership.
        recordingIsolation: status.recordingIsolation
      }
    });
  }
}

export function sendCommandToExtension(state, command) {
  const providerId = command.brokerSession?.providerId || 'real';
  const provider = state.providers.get(providerId);
  const tracked = state.pendingRequests.get(command.requestId);
  if (!state.isProviderHealthy(providerId) || (tracked && (tracked.providerId !== providerId || tracked.connectionGeneration !== provider.connectionGeneration))) {
    throw { code: 'PROVIDER_UNAVAILABLE', message: 'Selected execution provider is unavailable.' };
  }
  const { args, used } = substituteSecrets(command.action, command.args || command);
  if (command.action === 'SESSION_OPEN' && args.contextConfig?.proxy) {
    const resolved = resolveProxySecrets(args.contextConfig.proxy);
    args.contextConfig.proxy = resolved.proxy;
    used.push(...resolved.used);
  }
  // Keep request masks on the existing requestId-keyed record: its result,
  // timeout, send failure and session/extension disconnect paths own cleanup.
  const pending = state.pendingRequests.get(command.requestId);
  if (used.length && !pending) throw { code: 'SECRET_REQUEST_UNTRACKED', message: 'Secret commands require a tracked request.' };
  if (pending) pending.secretValues = used;
  const wire = {
    ...command, ...args, args,
    brokerSession: command.brokerSession,
    recordingIsolation: command.recordingIsolation,
    type: command.type, action: command.action, requestId: command.requestId
  };
  if (!safeSend(provider.socket, wire)) {
    if (pending) delete pending.secretValues;
    // A synchronous send failure must surface immediately, not park the
    // request until its timeout fires.
    throw { code: 'EXTENSION_SEND_FAILED', message: `Could not deliver ${command?.action || 'command'} to the extension socket.` };
  }
}

export function extensionUnavailableMessage(state, action = 'command') {
  const age = state.extensionHeartbeatAgeMs();
  if (!state.extensionSocket) {
    return `Browser extension is not connected. Start the BrowserCTRL extension before retrying ${action}.`;
  }
  if (age === null) {
    return `Browser extension is connected but has not yet reported a heartbeat. Retry ${action} shortly.`;
  }
  return `Browser extension heartbeat is stale (${Math.ceil(age / 1000)}s old). Reopen the extension and retry ${action}.`;
}

async function handleFlowAdmin(state, ws, msg) {
  const reply = (payload) => safeSend(ws, { type: 'FLOW_ADMIN_RESULT', requestId: msg.requestId, payload });
  const store = state.flowStore;
  if (!store) return reply({ success: false, code: 'FLOW_STORE_UNAVAILABLE', error: 'Broker flow store is unavailable.' });
  try {
    checkFlowPlaceholders(msg);
    if (msg.op === 'storage') return reply(await state.storage.op(msg.operation,msg));
    if (msg.op === 'trash-history') {
      if(msg.confirmSensitive !== true) return reply({success:false,code:'CONFIRMATION_REQUIRED',error:'Moving history to trash requires confirmation.'});
      return reply({success:true,...(await store.trashHistory(msg.name))});
    }
    if (msg.op === 'list') return reply({ success: true, ...(await store.list()) });
    if (msg.op === 'get') return reply({ success:true, ...(await store.get(msg.name)) });
    if (msg.op === 'save-automation') return reply({ success:true, ...(await store.save(validateAutomation(msg.flow), { overwrite:msg.overwrite === true })) });
    if (msg.op === 'automation') return reply(await state.automation.op(msg.operation, msg, { providerId: ws._providerId }));
    if (msg.op === 'export-automation') return reply({ success:true, bundle:exportAutomation((await store.get(msg.name)).flow) });
    if (msg.op === 'import-automation') return reply({ success:true, ...(await store.save(importAutomation(msg.bundle), { overwrite:false })) });
    if (msg.op === 'revisions') return reply({ success: true, ...(await store.revisions(msg.name)) });
    if (msg.op === 'delete') {
      if (msg.confirmSensitive !== true) return reply({ success: false, code: 'CONFIRMATION_REQUIRED', error: 'Delete requires confirmation.' });
      return reply({ success: true, ...(await store.remove(msg.name)) });
    }
    if (msg.op === 'restore') {
      if (msg.confirmSensitive !== true) return reply({ success: false, code: 'CONFIRMATION_REQUIRED', error: 'Restore requires confirmation.' });
      return reply({ success: true, ...(await store.restore(msg.name, msg.revisionId)) });
    }
    return reply({ success: false, code: 'UNKNOWN_FLOW_OP', error: `Unknown flow admin operation ${msg.op}.` });
  } catch (error) {
    return reply({ success: false, code: error.code || 'FLOW_OP_FAILED', error: error.message, action: error.action || 'FLOW_OP' });
  }
}

export async function handleSitePluginAdmin(state, ws, msg) {
  const reply = payload => safeSend(ws, { type: 'SITE_PLUGIN_ADMIN_RESULT', requestId: msg.requestId, payload });
  const provider = state.providers.get('real');
  if (!ws._wcAuthed || ws._providerId !== 'real' || provider?.socket !== ws || provider.connectionGeneration !== ws._connectionGeneration)
    return reply({ success: false, code: 'FORBIDDEN', error: 'Site plugin administration requires the current authenticated real extension.' });
  try {
    const store = state.sitePluginStore;
    if (!store) return reply({ success: false, code: 'SITE_PLUGIN_STORE_UNAVAILABLE' });
    let result;
    switch (msg.op) {
      case 'list_pending': result = { ...store.pending(), plugins: store.list().plugins }; break;
      case 'review': result = store.review(msg.pluginId, msg.revision, ws); break;
      case 'approve': result = store.approve(msg.nonce, msg.digest, ws); break;
      case 're_enable': result = store.approve(msg.nonce, msg.digest, ws, true); break;
      case 'reject': result = store.reject(msg.pluginId, msg.revision); break;
      case 'disable': result = store.disable(msg.pluginId); break;
      case 'get': {
        const local = store.state(msg.pluginId);
        if (!local.revision) throw Object.assign(new Error('Unknown plugin.'), { code: 'PLUGIN_NOT_FOUND' });
        const rev = Number.isSafeInteger(msg.revision) ? msg.revision : (local.active?.revision || local.revision);
        const record = store.get(msg.pluginId, rev);
        result = { definition: record.definition, digest: record.digest, revision: record.revision, latestRevision: local.revision, activeRevision: local.active?.revision ?? null };
        break;
      }
      case 'propose_picked':
        if (!state.sitePlugins) return reply({ success: false, code: 'SITE_PLUGIN_STORE_UNAVAILABLE' });
        result = await state.sitePlugins.proposePicked(msg);
        break;
      case 'native_list':
      case 'native_review':
      case 'native_approve':
      case 'native_reject':
      case 'native_disable':
      case 'native_observe':
      case 'native_watch': {
        const native = state.nativeToolStore;
        if (!native) return reply({ success: false, code: 'SITE_PLUGIN_STORE_UNAVAILABLE' });
        if (msg.op === 'native_list') result = native.list();
        else if (msg.op === 'native_review') result = native.review(msg.origin, msg.name, ws);
        else if (msg.op === 'native_approve') result = native.approve(msg.nonce, msg.fingerprint, ws, msg.crossOriginPermission === true);
        else if (msg.op === 'native_reject') result = native.reject(msg.origin, msg.name);
        else if (msg.op === 'native_disable') result = native.disable(msg.origin, msg.name);
        else if (msg.op === 'native_observe') result = { tools: native.observe(Array.isArray(msg.tools) ? msg.tools : [], msg.topOrigin).map(record => native.ui(record)), supported: msg.supported !== false, world: msg.world };
        else result = native.watch(msg.origin);
        break;
      }
      default: return reply({ success: false, code: 'FORBIDDEN', error: 'Unknown site plugin administration operation.' });
    }
    return reply({ success: true, ...result });
  } catch (error) { return reply({ success: false, code: error.code || 'SITE_PLUGIN_ADMIN_FAILED', error: error.message }); }
}

function releaseTabReturnedByUser(state, msg) {
  const tabId = Number.isInteger(msg.tabId) && msg.tabId > 0 ? msg.tabId : null;
  const session = typeof msg.sessionId === 'string' ? state.getSession(msg.sessionId) : null;
  if (!tabId || !session) return;
  let lane = '';
  try { lane = state.normalizeLane(msg.lane); }
  catch { return; }
  const lease = state.leasesFor(session.providerId).get(tabId);
  if (!lease || lease.sessionId !== session.sessionId || lease.expiresAt <= Date.now()) return;
  if ((lease.lane || '') !== lane) return;
  state.releaseTab({
    tabId,
    sessionId: session.sessionId,
    lane,
    reason: 'user moved tab out of the agent group'
  });
}

const SESSION_ADMIN_OPS = new Set(['list', 'release_tabs', 'release_tab', 'end']);

export async function handleSessionAdmin(state, ws, msg) {
  const reply = payload => safeSend(ws, { type: 'SESSION_ADMIN_RESULT', requestId: msg.requestId, payload });
  const provider = state.providers.get('real');
  const op = typeof msg.op === 'string' ? msg.op : '';
  const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
  if (!ws._wcAuthed || ws._providerId !== 'real' || provider?.socket !== ws || provider.connectionGeneration !== ws._connectionGeneration) {
    console.error(`[browserctrl-broker:session-admin] op=${op.slice(0, 32)} refused`);
    return reply({ success: false, code: 'FORBIDDEN', error: 'Session administration requires the current authenticated real extension.' });
  }
  if (!SESSION_ADMIN_OPS.has(op)) {
    console.error(`[browserctrl-broker:session-admin] op=${op.slice(0, 32)} refused`);
    return reply({ success: false, code: 'FORBIDDEN', error: 'Unknown session administration operation.' });
  }
  const audit = op === 'release_tab'
    ? ` tab=${Number.isInteger(msg.tabId) ? msg.tabId : '-'} provider=${String(msg.providerId || 'real').slice(0, 40)}`
    : '';
  console.error(`[browserctrl-broker:session-admin] op=${op} session=${sessionId ? sessionId.slice(0, 24) : '-'}${audit}`);
  try {
    if (op === 'list') return reply({ success: true, sessions: state.listSessionsForAdmin() });
    if (!state.getSession(sessionId)) return reply({ success: false, code: 'SESSION_NOT_FOUND', error: 'Unknown session.' });
    if (op === 'release_tabs') {
      const released = state.adminReleaseSessionLeases(sessionId, 'released by user');
      state.stopSessionWork(sessionId);
      return reply({ success: true, sessionId, released });
    }
    if (op === 'release_tab') {
      const providerId = typeof msg.providerId === 'string' && msg.providerId ? msg.providerId.slice(0, 80) : 'real';
      const result = state.adminReleaseLease(providerId, msg.tabId, sessionId, 'released by user');
      if (!result.ok) return reply({ success: false, code: result.code, error: 'That session does not hold this tab.' });
      state.stopSessionWork(sessionId);
      return reply({ success: true, sessionId, released: true, tabId: result.tabId, providerId: result.providerId });
    }
    const ended = state.endSessionByUser(sessionId);
    if (!ended.ok) return reply({ success: false, code: ended.code, error: 'Unknown session.' });
    return reply({ success: true, ended: true, sessionId });
  } catch (error) {
    return reply({ success: false, code: error.code || 'SESSION_ADMIN_FAILED', error: error.message });
  }
}

export function attachExtensionServer(wss, state, { extensionToken } = {}) {
  state.contextCommand = (identity, action, args) => new Promise((resolve, reject) => {
    const requestId = state.registerPending({ ...identity, sessionId: null, tool: action, timeoutMs: 15000, resolve, reject });
    try {
      sendCommandToExtension(state, { type: 'COMMAND', requestId, action, args,
        brokerSession: { sessionId: identity.sessionId, providerId: identity.providerId,
          bindingRevision: identity.bindingRevision, executionContextId: identity.executionContextId } });
    } catch (error) {
      const pending = state.pendingRequests.get(requestId);
      if (pending) clearTimeout(pending.timeout);
      state.pendingRequests.delete(requestId);
      reject(error);
    }
  });
  let connectionSeq = 0;
  state.publishStatus = reason => {
    sendServerStatus(state, reason);
    for (const session of state.sessions.values()) safeSend(session.socket, { type: 'STATUS', payload: state.getBridgeStatus(session) });
  };
  // Every release path (including expiry and automation teardown) uses the
  // lease's original identity, even after its session has switched or closed.
  state.onLeaseReleased = (lease, reason) => {
    const provider = state.providers.get(lease.providerId);
    if (!provider || provider.connectionGeneration !== lease.connectionGeneration || !state.isProviderHealthy(provider.id)) return;
    const keys = ['viewportEmulations', 'mediaEmulations', 'environmentEmulations', 'networkEmulations'];
    if (!keys.some(key => provider.status?.[key]?.some(item => item.tabId === lease.tabId))) return;
    const requestId = state.registerPending({ providerId: lease.providerId, connectionGeneration: lease.connectionGeneration,
      executionContextId: lease.executionContextId, bindingRevision: lease.bindingRevision,
      sessionId: null, tool: 'clear_emulation', timeoutMs: 5000, resolve: () => {}, reject: () => {} });
    try {
      sendCommandToExtension(state, { type: 'COMMAND', requestId, action: 'CLEAR_EMULATION',
        args: { tabId: lease.tabId, reason }, brokerSession: { sessionId: lease.sessionId, providerId: lease.providerId, executionContextId: lease.executionContextId, bindingRevision: lease.bindingRevision } });
    } catch {
      const pending = state.pendingRequests.get(requestId);
      if (pending) clearTimeout(pending.timeout);
      state.pendingRequests.delete(requestId);
    }
  };

  const tokenMatches = (candidate) => {
    if (!extensionToken) return true; // tokenless mode (tests may opt out)
    if (typeof candidate !== 'string' || !candidate) return false;
    const a = Buffer.from(candidate);
    const b = Buffer.from(extensionToken);
    if (a.length !== b.length) return false;
    try { return timingSafeEqual(a, b); } catch { return false; }
  };

  wss.on('connection', (ws, req) => {
    connectionSeq += 1;
    const wsId = `ext#${connectionSeq}`;
    ws._wcId = wsId;
    ws._wcAuthed = false;

    // Browser-page-originated sockets can never be the extension. Missing
    // Origin is allowed (non-browser clients) — the pairing token is the gate.
    const origin = req.headers?.origin;
    if (origin && !/^(chrome|moz|safari-web)-extension:/i.test(origin)) {
      console.error(`[browserctrl-broker:extension] ${wsId} rejected: bad origin ${String(origin).slice(0, 80)}`);
      try { ws.close(4003, 'origin not allowed'); } catch {}
      return;
    }

    console.error(`[browserctrl-broker:extension] ${wsId} connected from ${req.socket.remoteAddress}:${req.socket.remotePort} (unauthenticated)`);

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch (err) {
        console.error('[browserctrl-broker:extension] bad json', err?.message || err);
        return;
      }

      if (!msg || !msg.type) return;

      // Authentication gate: nothing but a valid CLIENT_HELLO is processed on
      // an unauthenticated socket, and the current extension socket is never
      // replaced by one. This closes the impersonation hole (Codex P0): a
      // stray local ws client used to be able to evict the real extension and
      // receive commands — including text being typed.
      if (!ws._wcAuthed) {
        if (msg.type !== 'CLIENT_HELLO') {
          console.error(`[browserctrl-broker:extension] ${wsId} dropped pre-auth ${msg.type}`);
          try { ws.close(4003, 'CLIENT_HELLO with pairing token required'); } catch {}
          return;
        }
        if (!tokenMatches(msg.pairingToken)) {
          // Distinguish "extension not configured" from "stale/wrong token" so
          // pairing failures are diagnosable from the broker log alone. Prefix
          // is 6 of 64 hex chars — not enough to reconstruct the secret.
          const candidate = msg.pairingToken;
          const detail = (typeof candidate === 'string' && candidate)
            ? `invalid pairing token (len=${candidate.length}, prefix=${candidate.slice(0, 6)}…)`
            : 'missing pairing token (extension options not configured)';
          console.error(`[browserctrl-broker:extension] ${wsId} rejected: ${detail}`);
          safeSend(ws, {
            type: 'STATUS',
            payload: {
              state: 'AUTH_REQUIRED',
              reason: 'pairing token missing or invalid',
              recoveryHint: 'Open the BrowserCTRL extension options and paste the pairing token from ~/.browserctrl/broker.json (field: extensionToken).'
            }
          });
          try { ws.close(4003, 'pairing token required'); } catch {}
          return;
        }
        let provider;
        try { provider = state.registerProvider(ws, msg); }
        catch (error) {
          safeSend(ws, { type: 'ERROR', code: error.code, message: error.message });
          try { ws.close(4003, error.code); } catch {}
          return;
        }
        ws._wcAuthed = true;
        if (msg.provider?.protocolVersion >= 2) safeSend(ws, { type: 'PROVIDER_REGISTERED', providerId: provider.id, connectionGeneration: provider.connectionGeneration, protocolVersion: 2 });
        sendServerStatus(state, 'CLIENT_HELLO');
        return;
      }

      // Post-auth: a replaced/stale socket must never mutate live state.
      const provider = state.providers.get(ws._providerId);
      if (provider?.socket !== ws || provider.connectionGeneration !== ws._connectionGeneration) {
        console.error(`[browserctrl-broker:extension] ${wsId} dropped ${msg.type} from stale socket`);
        return;
      }

      switch (msg.type) {
        case 'PING':
          safeSend(ws, { type: 'PONG', ts: Date.now(), serverTs: Date.now() });
          return;

        case 'STATUS_REQUEST':
          sendServerStatus(state, 'STATUS_REQUEST');
          return;

        case 'CLIENT_HELLO':
          // Registration identity is immutable; only capabilities may refresh.
          if ((msg.provider?.providerId && msg.provider.providerId !== provider.id)
              || (msg.provider?.providerType && msg.provider.providerType !== provider.type)) {
            safeSend(ws, { type: 'ERROR', code: 'PROVIDER_ID_IMMUTABLE', message: 'Reconnect to change provider identity.' });
            return;
          }
          provider.meta = { ...provider.meta, capabilities: msg.capabilities || provider.meta.capabilities,
            provider: { ...provider.meta.provider, ...msg.provider, providerId: provider.id, providerType: provider.type, executionMode: provider.executionMode } };
          provider.capabilities = provider.meta.provider;
          provider.capabilityRevision += 1;
          state.markProviderHeartbeat(provider.id, { state: 'ONLINE' }, 'CLIENT_HELLO');
          state.publishStatus('provider_capabilities');
          return;

        case 'EXTENSION_STATUS':
          state.markProviderHeartbeat(provider.id, msg.status, 'EXTENSION_STATUS');
          return;

        case 'RESULT': {
          // Route the RESULT back to the originating MCP session. We stashed
          // the broker-internal request id in the request id we sent down to
          // the extension, so the extension is echoing it back here.
          const pending = state.pendingRequests.get(msg.requestId);
          if (!pending || pending.providerId !== provider.id || pending.connectionGeneration !== ws._connectionGeneration) {
            console.error('[browserctrl-broker:extension] ignored foreign, late or duplicate RESULT');
            return;
          }
          let payload;
          try { payload = maskResult(msg.payload, state.pendingRequests.get(msg.requestId)?.secretValues || []); }
          catch { payload = { success: false, error: 'Cannot safely mask extension result.', code: 'SECRETS_UNAVAILABLE', action: state.pendingRequests.get(msg.requestId)?.tool }; }
          const page = payload?._pageContext;
          const tabId = Number.isInteger(pending.intendedTabId) ? pending.intendedTabId : page?.tabId;
          if (page) state.noteLeasePage(pending.providerId, tabId, page);
          const handled = state.resolvePending(msg.requestId, payload);
          if (!handled) {
            console.error(`[browserctrl-broker:extension] orphan RESULT requestId=${msg.requestId}`);
          }
          return;
        }

        case 'SITE_PLUGIN_ADMIN':
          handleSitePluginAdmin(state, ws, msg);
          return;

        case 'SESSION_ADMIN':
          handleSessionAdmin(state, ws, msg);
          return;

        case 'TAB_RETURNED':
          // Only the authenticated real extension socket reaches this switch.
          // A client cannot forge a user take-back. The reason is fixed here
          // so the message cannot carry page content.
          if (provider.id === 'real') releaseTabReturnedByUser(state, msg);
          return;

        case 'WEBMCP_CATALOG_TOUCH':
          if (ws._wcAuthed && ws._providerId === 'real' && state.providers.get('real')?.socket === ws) state.nativeToolStore?.touch();
          return;

        case 'FLOW_ADMIN_REQUEST':
          handleFlowAdmin(state, ws, msg);
          return;

        default:
          console.error(`[browserctrl-broker:extension] unhandled type ${msg.type}`);
      }
    });

    ws.on('close', (code, reason) => {
      const reasonStr = reason?.toString?.() || '';
      const stillCurrent = state.providers.get(ws._providerId)?.socket === ws;
      console.error(`[browserctrl-broker:extension] ${ws._wcId} close code=${code} reason="${reasonStr}" stillCurrent=${stillCurrent}`);
      if (stillCurrent) {
        state.disconnectProvider(ws._providerId, ws._connectionGeneration, `websocket closed code=${code}`);
      }
    });

    ws.on('error', (err) => {
      console.error(`[browserctrl-broker:extension] ${ws._wcId} socket error`, err?.message || err);
    });

    // No broadcast for unauthenticated sockets; the CLIENT_HELLO path sends
    // status once the socket proves itself.
  });
}
