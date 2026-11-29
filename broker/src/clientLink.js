// Client WebSocket endpoint for MCP-server thin clients. Each WS connection
// is one session: it is auth'd with the shared token, given a sessionId, and
// can send COMMAND/LEASE_TAB/RELEASE_TAB/STATUS_REQUEST until BYE or the WS
// closes.
//
// The broker translates each COMMAND into the legacy "ext COMMAND" format
// that the browser extension already understands, routes the matching RESULT
// back to the session, and applies tab-lease bookkeeping along the way.

import { sendCommandToExtension } from './extensionLink.js';
import { listSecrets, checkFlowPlaceholders } from './secrets.js';
import { resolveUploadPaths } from './uploadPaths.js';
import { CONSTANTS } from './state.js';
import { exportAutomation, importAutomation } from './automation.js';

function safeSend(ws, message) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(message));
    return true;
  } catch (err) {
    console.error('[browserctrl-broker:client] send failed', err?.message || err);
    return false;
  }
}

function sendError(ws, requestId, code, message, extra = {}) {
  safeSend(ws, {
    type: 'ERROR',
    requestId,
    code,
    message,
    ...extra
  });
}

function sendSessionError(state, session, requestId, code, message) {
  state.sendSessionMessage(session, { type: 'ERROR', requestId, code, message });
}

const ACTION_MAP = {
  resolve_descriptor: 'RESOLVE_DESCRIPTOR', capture_descriptor: 'CAPTURE_DESCRIPTOR', inspect_descriptor: 'INSPECT_DESCRIPTOR', page_identity: 'PAGE_IDENTITY', wait_for_text: 'WAIT_FOR_TEXT',
  export_storage_state: 'EXPORT_STORAGE_STATE',
  upload_file: 'UPLOAD_FILE',
  list_downloads: 'LIST_DOWNLOADS',
  wait_for_download: 'WAIT_DOWNLOAD',
  save_pdf: 'SAVE_PDF',
  get_page_elements: 'SCAN',
  scan_container_elements: 'SCAN_CONTAINER',
  click_element: 'CLICK',
  click_coordinates: 'CLICK_AT',
  type_text: 'TYPE',
  type_and_submit: 'TYPE',
  read_field_value: 'READ_VALUE',
  wait_for_selector: 'WAIT',
  get_page_snapshot: 'SNAPSHOT',
  scroll_page: 'SCROLL',
  hover_element: 'HOVER',
  press_key: 'KEY',
  select_option: 'SELECT_OPTION',
  set_checkbox: 'SET_CHECKED',
  get_page_text: 'GET_TEXT',
  extract_page_facts: 'EXTRACT_FACTS',
  list_tabs: 'LIST_TABS',
  navigate: 'NAVIGATE',
  navigate_and_wait: 'NAVIGATE',
  create_tab: 'CREATE_TAB',
  create_tab_and_wait: 'CREATE_TAB',
  close_tab: 'CLOSE_TAB',
  activate_tab: 'ACTIVATE_TAB',
  find_elements: 'FIND',
  resolve_target: 'RESOLVE_TARGET',
  inspect_element: 'INSPECT',
  inspect_layout: 'INSPECT_LAYOUT',
  list_frames: 'LIST_FRAMES',
  read_accessibility_tree: 'READ_AX_TREE',
  diagnose_page: 'DIAGNOSE_PAGE',
  get_computed_style: 'GET_COMPUTED_STYLE',
  capture_element: 'CAPTURE_ELEMENT',
  wait_for_attribute: 'WAIT_ATTRIBUTE',
  wait_for_value: 'WAIT_VALUE',
  wait_for_style_match: 'WAIT_STYLE',
  wait_for_count_stable: 'WAIT_COUNT_STABLE',
  set_viewport_emulation: 'SET_VIEWPORT_EMULATION',
  clear_viewport_emulation: 'CLEAR_VIEWPORT_EMULATION',
  set_media_emulation: 'SET_MEDIA_EMULATION',
  set_environment_emulation: 'SET_ENVIRONMENT_EMULATION',
  clear_environment_emulation: 'CLEAR_ENVIRONMENT_EMULATION',
  set_network_rules: 'SET_NETWORK_RULES',
  clear_network_rules: 'CLEAR_NETWORK_RULES',
  clear_media_emulation: 'CLEAR_MEDIA_EMULATION',
  read_console: 'GET_LOGS',
  wait_for_load: 'WAIT_LOAD',
  highlight_element: 'HIGHLIGHT',
  capture_at_viewport: 'CAPTURE_AT_VIEWPORT',
  start_recording: 'START_RECORDING',
  stop_recording: 'STOP_RECORDING',
  include_recording_tab: 'INCLUDE_RECORDING_TAB',
  exclude_recording_tab: 'EXCLUDE_RECORDING_TAB',
  list_recordings: 'LIST_RECORDINGS',
  read_recording: 'READ_RECORDING',
  read_recording_screenshot: 'READ_RECORDING_SCREENSHOT',
  delete_recording: 'DELETE_RECORDING',
  wait_for_user_action: 'WAIT_USER_EVENT',
  recording_diagnostics: 'RECORDING_DIAGNOSTICS',
  query_action: 'QUERY_ACTION',
  capture_marked: 'MARK_CAPTURE',
  scan_products: 'SCAN_PRODUCTS',
  request_human_handoff: 'REQUEST_HANDOFF',
  drag_coordinates: 'DRAG_AT',
  evaluate_script: 'EVALUATE_SCRIPT',
  discover_webmcp: 'DISCOVER_WEBMCP',
  invoke_webmcp: 'INVOKE_WEBMCP'
};

// Actions that never target an existing page (no lease resolution wanted).
const TABLESS_ACTIONS = new Set([
  'EXPORT_STORAGE_STATE',
  'LIST_DOWNLOADS', 'WAIT_DOWNLOAD', 'LIST_TABS', 'CREATE_TAB',
  'START_RECORDING', 'STOP_RECORDING', 'INCLUDE_RECORDING_TAB', 'EXCLUDE_RECORDING_TAB', 'LIST_RECORDINGS', 'READ_RECORDING',
  'READ_RECORDING_SCREENSHOT', 'DELETE_RECORDING', 'WAIT_USER_EVENT', 'QUERY_ACTION'
]);

// These commands can inspect a human demonstration without leasing, binding,
// or creating an in-flight ownership claim on its tab.  Keep this list narrow:
// a new page-touching command is protected by default until it is deliberately
// reviewed as an observer.
const RECORDING_OBSERVER_ACTIONS = new Set([
  'RESOLVE_DESCRIPTOR', 'CAPTURE_DESCRIPTOR', 'SCAN', 'SCAN_CONTAINER', 'GET_TEXT', 'EXTRACT_FACTS', 'FIND', 'RESOLVE_TARGET', 'INSPECT',
  'INSPECT_LAYOUT', 'LIST_FRAMES', 'READ_AX_TREE', 'DIAGNOSE_PAGE',
  'GET_COMPUTED_STYLE', 'READ_VALUE', 'WAIT', 'WAIT_ATTRIBUTE', 'WAIT_VALUE',
  'WAIT_STYLE', 'WAIT_COUNT_STABLE', 'WAIT_LOAD', 'WAIT_FOR_TEXT', 'GET_LOGS',
  'READ_NETWORK', 'SNAPSHOT', 'RECORDING_DIAGNOSTICS', 'DISCOVER_WEBMCP'
]);

function isRecordingObserverAction(action) {
  return RECORDING_OBSERVER_ACTIONS.has(action);
}

const MIN_COMMAND_TIMEOUT_MS = 5_000;
const MAX_COMMAND_TIMEOUT_MS = 180_000;

function translateAction(action) {
  if (!action || typeof action !== 'string') return null;
  return ACTION_MAP[action] || action.toUpperCase();
}

function pickTabIdFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const ctx = payload._pageContext;
  if (ctx && Number.isInteger(ctx.tabId) && ctx.tabId > 0) return ctx.tabId;
  if (payload.activeTab && Number.isInteger(payload.activeTab.tabId) && payload.activeTab.tabId > 0) {
    return payload.activeTab.tabId;
  }
  return null;
}

// Every tab-targeted result says where it ran. Lane is broker metadata; a
// page-supplied `_pageContext.lane` is overwritten. Page url/title stay as
// the extension reported them for the caller's own tab.
function stampRunContext(payload, intendedTabId, lane, action) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  if (TABLESS_ACTIONS.has(action) && action !== 'CREATE_TAB') return payload;
  const fromPayload = Number.isInteger(payload.tabId) && payload.tabId > 0 ? payload.tabId : pickTabIdFromPayload(payload);
  const tabId = Number.isInteger(intendedTabId) && intendedTabId > 0 ? intendedTabId : fromPayload;
  const ctx = payload._pageContext && typeof payload._pageContext === 'object' && !Array.isArray(payload._pageContext)
    ? { ...payload._pageContext }
    : {};
  ctx.lane = typeof lane === 'string' ? lane : '';
  if (Number.isInteger(tabId) && tabId > 0) ctx.tabId = tabId;
  payload._pageContext = ctx;
  return payload;
}

async function dispatchCommand(state, session, msg) {
  const admission = state.browserExecutionAdmission(session);
  if (admission) { sendSessionError(state, session, msg.requestId, admission.code, admission.message); return; }
  session.activeCommands += 1;
  try { return await dispatchBoundCommand(state, session, msg); }
  finally { session.activeCommands -= 1; }
}

async function dispatchBoundCommand(state, session, msg) {
  const tool = String(msg.action || msg.tool || '').trim();
  if (!tool) {
    sendSessionError(state, session, msg.requestId, 'INVALID_ARGS', 'action is required for COMMAND');
    return;
  }

  const args = (msg.args && typeof msg.args === 'object') ? { ...msg.args } : {};
  let lane = '';
  try { lane = state.normalizeLane(args.lane); }
  catch (error) { sendSessionError(state, session, msg.requestId, error.code || 'INVALID_ARGS', error.message); return; }
  delete args.lane;
  const preTranslated = translateAction(tool);
  if (['SESSION_OPEN', 'SESSION_CLOSE'].includes(preTranslated) || (preTranslated === 'EXPORT_STORAGE_STATE' && tool !== 'export_storage_state')) {
    sendSessionError(state, session, msg.requestId, 'UNSUPPORTED_TOOL', 'Lifecycle commands are broker controlled.');
    return;
  }
  if (preTranslated === 'EXPORT_STORAGE_STATE' && session.providerId === 'real') {
    sendSessionError(state, session, msg.requestId, 'REAL_BROWSER_EXPORT_FORBIDDEN', 'Login-state export is available only for headless sessions.');
    return;
  }
  if ('tabId' in args) {
    try { args.tabId = state.resolveTabHandle(session, args.tabId); }
    catch (error) { sendSessionError(state, session, msg.requestId, error.code, error.message); return; }
  }
  const providerId = session.providerId, revision = session.bindingRevision;
  const healthy = state.isProviderHealthy(providerId) || await state.waitForProvider(session, Number.isInteger(msg.timeoutMs) ? msg.timeoutMs : undefined);
  if (!state.getSession(session.sessionId)) return;
  if (!healthy || session.providerId !== providerId || session.bindingRevision !== revision || (providerId !== 'real' && session.lifecycle === 'provider_lost')) {
    state.sendSessionMessage(session, { type: 'RESULT', requestId: msg.requestId, payload: { success: false, code: 'PROVIDER_UNAVAILABLE', error: 'Selected execution provider is unavailable.' } });
    return;
  }
  const supported = state.effectiveCapabilities(session)?.supportedTools;
  if (session.providerId !== 'real' && Array.isArray(supported) && !supported.some(name => name === tool || translateAction(name) === preTranslated)) {
    state.sendSessionMessage(session, { type: 'RESULT', requestId: msg.requestId, payload: { success: false, code: 'UNSUPPORTED_TOOL', error: 'Tool is unavailable on this provider.' } });
    return;
  }

  // Tabless actions (e.g. LIST_TABS) skip lease resolution entirely.
  if (TABLESS_ACTIONS.has(preTranslated)) {
    // A new tab would be created and then fail to lease while a real
    // drain is active, leaving an orphan per retry. Refuse before forwarding.
    if (preTranslated === 'CREATE_TAB') {
      const draining = state.realExecutionDraining(session.sessionId);
      if (draining) {
        state.sendSessionMessage(session, {
          type: 'RESULT',
          requestId: msg.requestId,
          payload: { success: false, action: preTranslated, code: draining.code, error: draining.reason, retryAfterMs: draining.retryAfterMs, recoveryHint: draining.recoveryHint }
        });
        return;
      }
    }
    await forwardCommand(state, session, msg, preTranslated, args, null, { lane });
    return;
  }

  // Lease resolution: if the caller passed a tabId, lease-or-block. If not,
  // fall back to whatever the session is already bound to. If the session has
  // no binding, pass through and let the extension pick the active tab.
  const explicitTabId = Number.isInteger(args.tabId) && args.tabId > 0 ? args.tabId : null;

  // A recording reservation is published by the extension through the
  // authenticated heartbeat.  Observers must not acquire a normal lease (or
  // their own read could disarm the recorder); mutations are rejected before
  // they can create a lease/pending ownership claim.  The extension repeats
  // this guard against the command-time snapshot before any page work.
  if (session.providerId === 'real' && explicitTabId && state.isRecordedTabReserved?.(explicitTabId)) {
    if (isRecordingObserverAction(preTranslated)) {
      await forwardCommand(state, session, msg, preTranslated, args, null, { recordingObserver: true, lane });
      return;
    }
    state.sendSessionMessage(session, {
      type: 'RESULT',
      requestId: msg.requestId,
      payload: {
        success: false,
        code: 'RECORDING_TAB_PROTECTED',
        action: preTranslated,
        error: `Tab ${explicitTabId} is reserved for an active human teach-mode recording.`,
        recoveryHint: 'Observe it only with a read-only tool, or ask the user to stop/exclude it before automation.'
      }
    });
    return;
  }
  if (session.providerId === 'real' && !explicitTabId && state.recordedTabReservations?.().length && !isRecordingObserverAction(preTranslated)) {
    state.sendSessionMessage(session, {
      type: 'RESULT',
      requestId: msg.requestId,
      payload: {
        success: false,
        code: 'EXPLICIT_TAB_REQUIRED',
        action: preTranslated,
        error: 'An active human recording reserves one or more tabs. Pass an explicit non-recorded tabId for automation.',
        recoveryHint: 'Use list_tabs, select a tab outside the recording scope, and retry with { tabId }.'
      }
    });
    return;
  }
  const priorLease = explicitTabId ? state.leasesFor(session.providerId).get(explicitTabId) : null;
  const hadOwnLiveLease = Boolean(priorLease
    && priorLease.sessionId === session.sessionId
    && priorLease.expiresAt > Date.now());
  // Active-tab fallback may crown a default. An explicit tabId must not.
  const beforeDefault = state.laneDefaultState(session, lane);
  const heldBefore = state.liveLaneTabs(session, lane);
  const bindDefault = !explicitTabId && !beforeDefault.id && !beforeDefault.draining && heldBefore.length === 0;
  const tabResolution = state.resolveExplicitTabId(session, explicitTabId, lane);
  if (tabResolution.error) {
    const conflict = state.rewriteTabResult(session, tabResolution.error);
    const ctx = { lane: tabResolution.lane || lane };
    if (Number.isInteger(explicitTabId) && explicitTabId > 0 && tabResolution.error.code !== 'TAB_AMBIGUOUS') ctx.tabId = explicitTabId;
    state.sendSessionMessage(session, {
      type: 'RESULT',
      requestId: msg.requestId,
      payload: {
        success: false,
        code: tabResolution.error.code || 'TAB_LEASED_TO_OTHER_SESSION',
        action: translateAction(tool),
        error: tabResolution.error.reason,
        lane: tabResolution.lane || lane,
        _pageContext: ctx,
        ...(Array.isArray(conflict?.tabs) ? { tabs: conflict.tabs } : {}),
        leaseConflict: conflict,
        retryAfterMs: tabResolution.error.retryAfterMs,
        recoveryHint: tabResolution.error.recoveryHint
          || 'Wait for the other session to release the tab, or operate on a different tab.'
      }
    });
    return;
  }
  if (Number.isInteger(tabResolution.tabId)) {
    args.tabId = tabResolution.tabId;
  }

  // Atomic-lease guard (Codex P0 + v2.9.2 residual-race fix): active-tab
  // fallback forwards BEFORE the broker knows which tab the extension will
  // pick, so the lease can only be taken from the RESULT — too late to
  // exclude anyone. Two conditions disable the fallback:
  //  - another session holds a live lease (the original P0 guard; also covers
  //    the post-disconnect drain window where leases outlive their session);
  //  - ANY other session is attached at all (v2.9.2): two fresh sessions used
  //    to both pass the foreign-lease check and race each other onto the same
  //    active tab before either result created a lease (found by adversarial
  //    review of an internal ticket — see the ticket comment of 2026-07-18).
  // Single-session use keeps the ergonomic fallback.
  if (session.providerId === 'real' && !Number.isInteger(tabResolution.tabId)
      && (state.getSessionSummaries(session.providerId).length > 1 || state.hasForeignLeases(session.sessionId))) {
    state.sendSessionMessage(session, {
      type: 'RESULT',
      requestId: msg.requestId,
      payload: {
        success: false,
        code: 'EXPLICIT_TAB_REQUIRED',
        action: translateAction(tool),
        error: 'Multiple agent sessions are attached (or another session holds tab leases), so the active-tab fallback is disabled to prevent two sessions racing onto the same tab. Pass an explicit tabId (see list_tabs), or create_tab for your own.',
        leases: state.getBridgeStatus(session).leases || undefined,
        recoveryHint: 'Call list_tabs, pick your target, and retry with { tabId }. create_tab gives you a tab leased to this session.'
      }
    });
    return;
  }

  const protectionCandidate = session.providerId === 'real' && Number.isInteger(tabResolution.tabId) && !hadOwnLiveLease;
  if (protectionCandidate) state.markRecordingProtectionCandidate?.(tabResolution.tabId, session.sessionId);
  await forwardCommand(state, session, msg, translateAction(tool), args, tabResolution.tabId, {
    recordingProtectionCandidate: protectionCandidate,
    lane: tabResolution.lane || lane,
    bindDefault
  });
}

// Reuse the exact command/lease/recording/gate path for broker automations.
// A per-call reply channel avoids intercepting another client's socket.
export async function executeAutomationCommand(state, session, action, args, sitePluginCommandToken) {
  state.markSessionHeartbeat(session.sessionId);
  let result;
  const socket = { readyState: 1, send(raw) {
    const message = JSON.parse(raw);
    result = message.type === 'ERROR'
      ? { success:false, code:message.code, error:message.message }
      : message.payload;
  } };
  const replySession = new Proxy(session, { get(target,key) { return key === 'socket' ? socket : key === 'sitePluginCommandToken' ? sitePluginCommandToken : target[key]; } });
  await dispatchCommand(state, replySession, { requestId:`auto-${Date.now()}`, action, args });
  return result || { success:false, code:'NO_RESULT', error:'Command returned no result.' };
}

// Forward a translated command to the extension and route the result back.
// intendedTabId is the lease-resolved target (null for active-tab/tabless).
async function forwardCommand(state, session, msg, finalAction, args, intendedTabId, options = {}) {
  const tool = String(msg.action || msg.tool || '').trim();

  const providerId = session.providerId;
  const bindingRevision = session.bindingRevision;
  const connectionGeneration = state.providers.get(providerId)?.connectionGeneration;
  if (!state.isProviderHealthy(providerId)) {
    state.sendSessionMessage(session, {
      type: 'RESULT',
      requestId: msg.requestId,
      payload: { success: false, code: 'PROVIDER_UNAVAILABLE', error: 'Selected execution provider is unavailable.' }
    });
    return;
  }

  // The thin client computes a per-tool timeout (container scans and selector
  // waits legitimately run long) and sends it as msg.timeoutMs. Clamp it here
  // so a buggy client can't park requests forever.
  const requested = Number.isInteger(msg.timeoutMs) && msg.timeoutMs > 0
    ? msg.timeoutMs
    : CONSTANTS.DEFAULT_COMMAND_TIMEOUT_MS;
  const timeoutMs = Math.min(Math.max(requested, MIN_COMMAND_TIMEOUT_MS), MAX_COMMAND_TIMEOUT_MS);

  let brokerRequestId;
  try {
    if (finalAction === 'UPLOAD_FILE') args.paths = await resolveUploadPaths(args.paths);
    if (!state.getSession(session.sessionId) || session.providerId !== providerId || session.bindingRevision !== bindingRevision || state.providers.get(providerId)?.connectionGeneration !== connectionGeneration || !state.isProviderHealthy(providerId)) throw { code: 'PROVIDER_UNAVAILABLE', message: 'Provider binding changed before dispatch.' };
    const payload = await new Promise((resolve, reject) => {
      brokerRequestId = state.registerPending({
        sessionId: session.sessionId,
        sessionRequestId: msg.requestId,
        providerId, connectionGeneration, bindingRevision,
        tool,
        intendedTabId,
        timeoutMs,
        // CREATE_TAB stays counted: its new tab is unknown until the RESULT.
        targetless: TABLESS_ACTIONS.has(finalAction) && finalAction !== 'CREATE_TAB',
        resolve,
        reject
      });

      // Wire shape: args travel under a dedicated `args` key (extension ≥2.7.0
      // reads that), plus spread at top level for older extensions — with the
      // envelope fields written LAST so no arg can ever clobber them. This
      // replaces the old flatten-and-delete approach that silently ate args
      // named like envelope fields (found live: start_recording's `name`).
      const commandArgs = { ...args };
      const recordingIsolation = providerId === 'real' ? state.getRecordingIsolationSnapshot?.() : undefined;

      try {
        if (providerId !== 'real') session.contextUsed = true;
        sendCommandToExtension(state, {
          ...commandArgs,
          args: commandArgs,
          type: 'COMMAND',
          requestId: brokerRequestId,
          action: finalAction,
          recordingIsolation,
          brokerSession: {
            providerId, bindingRevision, executionContextId: session.executionContextId,
            sessionId: session.sessionId,
            label: session.config?.label || undefined,
            agentId: session.config?.agentId || undefined,
            ...(options.lane ? { lane: options.lane } : {}),
            recordingObserver: options.recordingObserver === true || undefined
          }
        });
      } catch (err) {
        const parked = state.pendingRequests.get(brokerRequestId);
        if (parked?.timeout) clearTimeout(parked.timeout);
        state.pendingRequests.delete(brokerRequestId);
        // Dispatch threw before delivery: this request cannot still execute.
        state.executionDeadlines.delete(brokerRequestId);
        state.touchRecordingIsolation(providerId);
        reject(err);
      }
    });

    if (!state.getSession(session.sessionId) || session.bindingRevision !== bindingRevision || (providerId !== 'real' && session.lifecycle !== 'ready') || state.providers.get(providerId)?.connectionGeneration !== connectionGeneration) throw { code: 'PROVIDER_UNAVAILABLE', message: 'Provider binding changed before result processing.' };
    if (providerId !== 'real' && payload?.success !== false) {
      const tabIds = [payload?.tabId, pickTabIdFromPayload(payload), ...(Array.isArray(payload?.tabs) ? payload.tabs.map(tab => tab.id ?? tab.tabId) : [])];
      for (const id of tabIds) if (Number.isInteger(id) && id > 0) session.knownTabIds.add(id);
    }
    // A recording can be started between broker lease resolution and command
    // execution. The extension has the final guard; if it denies this exact
    // newly implicit lease, release it after all same-tab requests settle so a
    // rejected race cannot suppress the human recording for the normal TTL.
    if ((payload?.code === 'RECORDING_TAB_PROTECTED' || payload?.recordingObserver === true)
        && Number.isInteger(intendedTabId)) {
      state.releaseRecordingProtectionCandidate?.(intendedTabId, session.sessionId);
    } else if (options.recordingProtectionCandidate === true && Number.isInteger(intendedTabId)) {
      state.clearRecordingProtectionCandidate?.(intendedTabId, session.sessionId);
    }

    // Lazy-bind to whichever tab the extension actually used.
    if (!TABLESS_ACTIONS.has(finalAction)
        && options.recordingObserver !== true
        && payload?.code !== 'RECORDING_TAB_PROTECTED'
        && payload?.recordingObserver !== true) {
      const resolvedTabId = pickTabIdFromPayload(payload);
      if (resolvedTabId) {
        state.noteResolvedTab(session, resolvedTabId, 'command result', options.lane || '', { bindDefault: options.bindDefault === true });
      }
    }

    // A freshly created tab is leased to the creating session immediately, so
    // a concurrent session can't grab it while the page is still loading.
    if (finalAction === 'CREATE_TAB' && payload?.success !== false && Number.isInteger(payload?.tabId)) {
      const createdLane = options.lane || '';
      const leased = state.leaseTab({ tabId: payload.tabId, sessionId: session.sessionId, explicit: true, lane: createdLane });
      if (!leased.ok) {
        session.knownTabIds.delete(payload.tabId);
        throw { code: leased.code || 'TAB_LEASE_FAILED', message: leased.reason };
      }
      state.setLaneDefault(session, createdLane, payload.tabId, 'created tab');
    }

    // A closed tab's lease is meaningless — drop it no matter who held it.
    if (finalAction === 'CLOSE_TAB' && payload?.success && Number.isInteger(payload.closedTabId)) {
      state.releaseTab({ tabId: payload.closedTabId, sessionId: session.sessionId, force: true });
      session.knownTabIds.delete(payload.closedTabId);
      // A draining close still drops the lane default; the lease itself stays
      // until the execution hold ends.
      state.forgetTab(session, payload.closedTabId);
    }

    // The tab is gone. Release whichever lane held it, not only the default.
    if (payload && payload.code === 'TARGET_TAB_NOT_FOUND' && Number.isInteger(intendedTabId) && intendedTabId > 0) {
      const lease = state.leasesFor(session.providerId).get(intendedTabId);
      if (lease?.sessionId === session.sessionId) state.releaseTab({ tabId: intendedTabId, sessionId: session.sessionId, force: true });
    }

    if (payload?.code === 'CONTEXT_LOST') {
      session.lifecycle = 'provider_lost';
      session.knownTabIds.clear();
      state.clearLaneState(session);
      state.invalidateHandles(session);
      state.publishStatus?.('context_lost');
    }
    stampRunContext(payload, intendedTabId || payload?.tabId, options.lane || '', finalAction);
    state.sendSessionMessage(session, {
      type: 'RESULT',
      requestId: msg.requestId,
      payload: state.rewriteTabResult(session, payload)
    });
  } catch (err) {
    state.sendSessionMessage(session, {
      type: 'RESULT',
      requestId: msg.requestId,
      payload: {
        success: false,
        code: err?.code || 'COMMAND_EXECUTION_ERROR',
        action: finalAction,
        error: err?.message || 'Command failed',
        recoveryHint: 'Inspect bridge status and retry when the extension is reachable.'
      }
    });
  }
}

function handleLeaseTab(state, session, msg) {
  if (session.configurationToken || session.lifecycle === 'configuring') { sendSessionError(state, session, msg.requestId, 'SESSION_BUSY', 'Session configuration is in progress.'); return; }
  let lane = '';
  try { lane = state.normalizeLane(msg.lane); }
  catch (error) { sendSessionError(state, session, msg.requestId, error.code || 'INVALID_ARGS', error.message); return; }
  let tabId;
  try { tabId = state.resolveTabHandle(session, msg.tabId); }
  catch (error) { sendSessionError(state, session, msg.requestId, error.code, error.message); return; }
  const ttlMs = Number.isInteger(msg.ttlMs) && msg.ttlMs > 0 ? msg.ttlMs : undefined;
  if (!tabId) {
    sendSessionError(state, session, msg.requestId, 'INVALID_ARGS', 'tabId is required (positive integer)');
    return;
  }
  if (session.providerId === 'real' && state.isRecordedTabReserved?.(tabId)) {
    state.sendSessionMessage(session, {
      type: 'RESULT',
      requestId: msg.requestId,
      payload: {
        success: false,
        code: 'RECORDING_TAB_PROTECTED',
        error: `Tab ${tabId} is reserved for an active human teach-mode recording.`,
        recoveryHint: 'Use a read-only observer tool without leasing this tab, or ask the user to stop/exclude it.'
      }
    });
    return;
  }
  const result = state.leaseTab({ tabId, sessionId: session.sessionId, explicit: true, ttlMs, lane });
  if (!result.ok) {
    state.sendSessionMessage(session, {
      type: 'RESULT',
      requestId: msg.requestId,
      payload: {
        success: false,
        code: result.code || 'LEASE_FAILED',
        error: result.reason || 'lease failed',
        lane,
        _pageContext: { lane, tabId },
        ...state.rewriteTabResult(session, result)
      }
    });
    return;
  }
  // lease_tab is an explicit bind: this tab becomes the lane's default.
  state.setLaneDefault(session, lane, tabId, 'explicit lease_tab');
  state.sendSessionMessage(session, {
    type: 'RESULT',
    requestId: msg.requestId,
    payload: {
      success: true,
      lease: state.rewriteTabResult(session, result.lease),
      lane,
      _pageContext: { lane, tabId: state.tabHandle(session, tabId) },
      session: {
        sessionId: session.sessionId,
        boundTabId: state.tabHandle(session, session.boundTabId),
        lane,
        defaultTabId: state.tabHandle(session, state.liveDefault(session, lane))
      }
    }
  });
}

function handleUseTab(state, session, msg) {
  if (session.configurationToken || session.lifecycle === 'configuring') { sendSessionError(state, session, msg.requestId, 'SESSION_BUSY', 'Session configuration is in progress.'); return; }
  let lane = '';
  try { lane = state.normalizeLane(msg.lane); }
  catch (error) { sendSessionError(state, session, msg.requestId, error.code || 'INVALID_ARGS', error.message); return; }
  let tabId;
  try { tabId = state.resolveTabHandle(session, msg.tabId); }
  catch (error) { sendSessionError(state, session, msg.requestId, error.code, error.message); return; }
  if (!tabId) {
    sendSessionError(state, session, msg.requestId, 'INVALID_ARGS', 'tabId is required (positive integer)');
    return;
  }
  const result = state.useTab(session, tabId, lane);
  if (!result.ok) {
    state.sendSessionMessage(session, {
      type: 'RESULT',
      requestId: msg.requestId,
      payload: {
        success: false,
        code: result.code,
        error: result.reason,
        lane,
        _pageContext: { lane },
        ...state.rewriteTabResult(session, result)
      }
    });
    return;
  }
  state.sendSessionMessage(session, {
    type: 'RESULT',
    requestId: msg.requestId,
    payload: {
      success: true,
      lane,
      tabId: state.tabHandle(session, result.tabId),
      _pageContext: { lane, tabId: state.tabHandle(session, result.tabId) },
      session: {
        sessionId: session.sessionId,
        boundTabId: state.tabHandle(session, session.boundTabId),
        lane,
        defaultTabId: state.tabHandle(session, state.liveDefault(session, lane))
      }
    }
  });
}

function handleListLanes(state, session, msg) {
  state.sendSessionMessage(session, {
    type: 'RESULT',
    requestId: msg.requestId,
    payload: { success: true, lanes: state.laneStatus(session) }
  });
}

function handleReleaseTab(state, session, msg) {
  if (session.configurationToken || session.lifecycle === 'configuring') { sendSessionError(state, session, msg.requestId, 'SESSION_BUSY', 'Session configuration is in progress.'); return; }
  let lane = '';
  try { lane = state.normalizeLane(msg.lane); }
  catch (error) { sendSessionError(state, session, msg.requestId, error.code || 'INVALID_ARGS', error.message); return; }
  let tabId = state.liveDefault(session, lane);
  try { if ('tabId' in msg) tabId = state.resolveTabHandle(session, msg.tabId); }
  catch (error) { sendSessionError(state, session, msg.requestId, error.code, error.message); return; }
  if (!tabId) {
    sendSessionError(state, session, msg.requestId, 'INVALID_ARGS', 'tabId is required (positive integer)');
    return;
  }
  const result = state.releaseTab({ tabId, sessionId: session.sessionId, lane });
  state.sendSessionMessage(session, {
    type: 'RESULT',
    requestId: msg.requestId,
    payload: {
      success: !!result.ok,
      ...state.rewriteTabResult(session, result)
    }
  });
}

async function handleUpdateSession(state, session, msg) {
  const result = await state.updateSession(session.sessionId, {
    clientInfo: msg.clientInfo,
    config: msg.config
  });
  state.sendSessionMessage(session, {
    type: 'RESULT',
    requestId: msg.requestId,
    payload: {
      success: !!result.ok,
      ...state.rewriteTabResult(session, result)
    }
  });
}

function handleStatusRequest(state, session, msg) {
  state.sendSessionMessage(session, {
    type: 'RESULT',
    requestId: msg.requestId,
    payload: {
      success: true,
      ...state.getBridgeStatus(session)
    }
  });
}

function handleListSessions(state, session, msg) {
  state.sendSessionMessage(session, {
    type: 'RESULT',
    requestId: msg.requestId,
    payload: {
      success: true,
      self: session.sessionId,
      ...state.getBridgeStatus(session)
    }
  });
}

// Flow memory ops (v2.13.0): the broker owns flow storage — see
// src/flowStore.js for the edition model. Deletion is destructive, so it
// mirrors the extension's sensitive-action contract: refuse without an
// explicit confirmSensitive that only user approval should produce.
async function handleFlowOp(state, session, msg) {
  const reply = (payload) => state.sendSessionMessage(session, { type: 'RESULT', requestId: msg.requestId, payload });
  if (msg.op === 'list-secrets') {
    try { checkFlowPlaceholders(msg); return reply({ success: true, secrets: listSecrets() }); }
    catch (e) { return reply({ success: false, code: e.code, error: e.message, action: 'list_secrets' }); }
  }
  const store = state.flowStore;
  if (!store) return reply({ success: false, code: 'FLOW_STORE_UNAVAILABLE', error: 'Broker has no flow store configured.' });
  try {
    checkFlowPlaceholders(msg);
    if (msg.op === 'storage') return reply(await state.storage.op(msg.operation,msg));
    if (msg.op === 'trash-history') {
      if(msg.confirmSensitive !== true) return reply({success:false,code:'CONFIRMATION_REQUIRED',error:'Moving history to trash requires confirmation.'});
      return reply({success:true,...(await store.trashHistory(msg.name))});
    }
    if (msg.op === 'automation') {
      const admission = state.browserExecutionAdmission(session);
      if (admission) return reply({ success: false, code: admission.code, error: admission.message });
      if (session.providerId !== 'real') return reply({ success: false, code: 'AUTOMATION_REAL_BROWSER_ONLY', error: 'Automation runtime requires a real browser session.' });
      let callerLane = '';
      try { callerLane = state.normalizeLane(msg.lane); }
      catch (error) { return reply({ success: false, code: error.code || 'INVALID_ARGS', error: error.message }); }
      // Keep the requesting binding stable through admission and journal output.
      session.activeCommands += 1;
      try { return reply(await state.automation.op(msg.operation, msg, { providerId: session.providerId, bindingRevision: session.bindingRevision, callerSessionId: session.sessionId, callerLane })); }
      finally { session.activeCommands -= 1; }
    }
    if (msg.op === 'export-automation') return reply({ success:true, bundle:exportAutomation((await store.get(msg.name)).flow) });
    if (msg.op === 'import-automation') return reply({ success:true, ...(await store.save(importAutomation(msg.bundle), { overwrite:false })) });
    switch (msg.op) {
      case 'list':
        return reply({ success: true, ...(await store.list()) });
      case 'get':
        return reply({ success: true, ...(await store.get(msg.name)) });
      case 'save':
        return reply({ success: true, ...(await store.save(msg.flow, { overwrite: msg.overwrite === true })) });
      case 'delete':
        if (msg.confirmSensitive !== true) {
          return reply({
            success: false,
            code: 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION',
            error: `Refusing to delete flow "${msg.name}" without explicit user approval.`,
            recoveryHint: 'Surface this to the user. Only retry with { confirmSensitive: true } after they approve.'
          });
        }
        return reply({ success: true, ...(await store.remove(msg.name)) });
      case 'revisions':
        return reply({ success: true, ...(await store.revisions(msg.name)) });
      case 'restore':
        if (msg.confirmSensitive !== true) {
          return reply({ success: false, code: 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION', error: `Refusing to restore flow "${msg.name}" without explicit user approval.` });
        }
        return reply({ success: true, ...(await store.restore(msg.name, msg.revisionId)) });
      default:
        return reply({ success: false, code: 'UNKNOWN_FLOW_OP', error: `Unknown flow op: ${msg.op}` });
    }
  } catch (e) {
    return reply({ success: false, code: e.code || 'FLOW_OP_FAILED', error: e.message, action: e.action || 'FLOW_OP' });
  }
}

export function attachClientServer(wss, state, { token }) {
  wss.on('connection', (ws, req) => {
    let session = null;
    let authenticating = false;
    let helloDeadline = setTimeout(() => {
      if (!session) {
        safeSend(ws, { type: 'AUTH_ERROR', code: 'HELLO_TIMEOUT', message: 'Did not receive HELLO within 5s.' });
        try { ws.close(4002, 'hello timeout'); } catch {}
      }
    }, 5000);

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch (err) {
        sendError(ws, null, 'BAD_JSON', 'Could not parse message');
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (!session) {
        if (authenticating) return;
        if (msg.type !== 'HELLO') {
          sendError(ws, msg.requestId || null, 'NOT_AUTHENTICATED', 'Send HELLO first.');
          return;
        }
        if (!msg.token || msg.token !== token) {
          safeSend(ws, { type: 'AUTH_ERROR', code: 'BAD_TOKEN', message: 'Invalid token.' });
          try { ws.close(4003, 'bad token'); } catch {}
          return;
        }
        if (msg.version && msg.version !== 1) {
          safeSend(ws, { type: 'AUTH_ERROR', code: 'VERSION_MISMATCH', message: `Broker speaks protocol v1, client sent v${msg.version}.` });
          try { ws.close(4004, 'version mismatch'); } catch {}
          return;
        }

        clearTimeout(helloDeadline);
        helloDeadline = null;

        authenticating = true;
        let resumed = false, resumeFailure;
        try {
          if (state.shuttingDown) throw { code: 'BROKER_SHUTDOWN', message: 'Broker is shutting down.' };
          if (msg.resumeSessionId || msg.resumeToken) {
            const attempt = state.resumeSession(msg.resumeSessionId, msg.resumeToken, ws);
            if (attempt.session) { session = attempt.session; resumed = true; }
            else resumeFailure = { reason: attempt.reason };
          }
          if (!resumed) {
            state.validateContextConfig(msg.sessionConfig || {});
            if (msg.sessionConfig?.browser === 'headless') {
              try { state.selectProvider('headless', msg.sessionConfig.engine || 'chromium', msg.sessionConfig.engine != null || msg.sessionConfig.proxy != null); }
              catch (error) {
                if (error.code !== 'HEADLESS_NOT_CONNECTED' || !state.headlessSupervisor) throw error;
                await state.headlessSupervisor.ensure();
              }
            }
            session = state.createSession({
              clientInfo: msg.clientInfo || {},
              config: msg.sessionConfig || {},
              socket: ws
            });
            if (state.supportsLifecycle(session.providerId)) {
              const prepared = await state.switchSession(session, session.providerId, session.browserSelector);
              if (!prepared.ok) throw { code: prepared.code, message: prepared.reason };
              if (ws.readyState !== 1) { state.detachSession(session.sessionId, ws); return; }
            }
          }
        } catch (error) {
          if (session) state.removeSession(session.sessionId, 'initial context failed');
          safeSend(ws, { type: 'AUTH_ERROR', code: error.code, message: error.message });
          try { ws.close(4003, 'session configuration rejected'); } catch {}
          return;
        }

        if (ws.readyState !== 1) { state.detachSession(session.sessionId, ws); return; }
        const welcomed = safeSend(ws, {
          type: 'WELCOME',
          sessionId: session.sessionId,
          resumeToken: session.resumeToken,
          resumed,
          ...(resumeFailure ? { resumeFailure } : {}),
          broker: state.getServerStatusPayload(),
          extension: state.getBridgeStatus(session).extension,
          session: state.getSessionSummary(session),
          executionProvider: state.getBridgeStatus(session).executionProvider
        });
        if (!welcomed) {
          state.detachSession(session.sessionId, ws);
          try { ws.close(4000, 'welcome delivery failed'); } catch {}
          return;
        }
        state.replayOutbox(session);
        if (resumed || session.providerId !== 'real') state.publishStatus?.(resumed ? 'session_resumed' : 'session_created');
        console.error(`[browserctrl-broker:client] session ${session.sessionId} connected (${msg.clientInfo?.name || 'unknown'})`);
        return;
      }

      // Authenticated path.
      if (session.socket !== ws || session.state !== 'attached') return;
      if (!state.getSession(session.sessionId)) {
        try { ws.close(4008, 'session idle'); } catch {}
        return;
      }
      // Heartbeats and status polling are liveness, not useful session work.
      if (['COMMAND','LEASE_TAB','RELEASE_TAB','USE_TAB','LIST_LANES','LIST_SESSIONS','UPDATE_SESSION','FLOW_OP'].includes(msg.type)) state.markSessionActivity(session.sessionId);
      switch (msg.type) {
        case 'BEGIN_SEQUENCE':
          if (session.configurationToken || session.lifecycle !== 'ready' || session.sequenceActive) sendSessionError(state, session, msg.requestId, 'SESSION_BUSY', 'Session is busy.');
          else { session.sequenceActive = true; state.sendSessionMessage(session, { type: 'RESULT', requestId: msg.requestId, payload: { success: true } }); }
          return;
        case 'END_SEQUENCE':
          session.sequenceActive = false;
          state.sendSessionMessage(session, { type: 'RESULT', requestId: msg.requestId, payload: { success: true } });
          return;
        case 'PING':
          state.markSessionHeartbeat(session.sessionId);
          safeSend(ws, { type: 'PONG', ts: Date.now() });
          return;
        case 'COMMAND':
          state.markSessionHeartbeat(session.sessionId);
          dispatchCommand(state, session, msg).catch((err) => {
            console.error('[browserctrl-broker:client] dispatch failed', err?.message || err);
            sendSessionError(state, session, msg.requestId, 'INTERNAL_ERROR', err?.message || 'dispatch failed');
          });
          return;
        case 'LEASE_TAB':
          state.markSessionHeartbeat(session.sessionId);
          handleLeaseTab(state, session, msg);
          return;
        case 'RELEASE_TAB':
          state.markSessionHeartbeat(session.sessionId);
          handleReleaseTab(state, session, msg);
          return;
        case 'USE_TAB':
          state.markSessionHeartbeat(session.sessionId);
          handleUseTab(state, session, msg);
          return;
        case 'LIST_LANES':
          state.markSessionHeartbeat(session.sessionId);
          handleListLanes(state, session, msg);
          return;
        case 'STATUS_REQUEST':
          state.markSessionHeartbeat(session.sessionId);
          handleStatusRequest(state, session, msg);
          return;
        case 'LIST_SESSIONS':
          state.markSessionHeartbeat(session.sessionId);
          handleListSessions(state, session, msg);
          return;
        case 'UPDATE_SESSION':
          state.markSessionHeartbeat(session.sessionId);
          handleUpdateSession(state, session, msg);
          return;
        case 'SITE_PLUGIN_ADMIN':
          sendSessionError(state, session, msg.requestId, 'FORBIDDEN', 'Site plugin administration requires the real extension UI.');
          return;
        case 'SESSION_ADMIN':
          sendSessionError(state, session, msg.requestId, 'FORBIDDEN', 'Session administration requires the real extension UI.');
          return;
        case 'SITE_PLUGIN_OP':
          state.markSessionHeartbeat(session.sessionId);
          handleSitePluginOp(state, session, msg);
          return;
        case 'FLOW_OP':
          state.markSessionHeartbeat(session.sessionId);
          handleFlowOp(state, session, msg);
          return;
        case 'BYE':
          state.removeSession(session.sessionId, 'clean bye');
          try { ws.close(1000, 'bye'); } catch {}
          return;
        default:
          sendSessionError(state, session, msg.requestId, 'UNKNOWN_MESSAGE', `Unknown message type ${msg.type}`);
      }
    });

    ws.on('close', () => {
      if (helloDeadline) clearTimeout(helloDeadline);
      if (session) {
        console.error(`[browserctrl-broker:client] session ${session.sessionId} disconnected`);
        state.detachSession(session.sessionId, ws);
      }
    });

    ws.on('error', (err) => {
      console.error('[browserctrl-broker:client] socket error', err?.message || err);
    });
  });
}

// The client transport exposes proposal/catalog/run operations only.
export async function handleSitePluginOp(state, session, msg) {
  const reply = payload => state.sendSessionMessage(session, { type: 'RESULT', requestId: msg.requestId, payload });
  try {
    if (!state.sitePlugins) return reply({ success: false, code: 'SITE_PLUGIN_STORE_UNAVAILABLE' });
    return reply(await state.sitePlugins.op(msg.op, msg, session));
  } catch (error) { return reply({ success: false, code: error.code || 'SITE_PLUGIN_OP_FAILED', error: error.message }); }
}

// Push a status notification when provider or catalog state changes.
export function broadcastStatus(state) {
  for (const session of state.sessions.values()) {
    state.sendSessionMessage(session, { type: 'STATUS', payload: state.getBridgeStatus(session) });
  }
}
