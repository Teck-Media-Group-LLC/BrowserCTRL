// Broker state: extension link + session registry + tab leases + request
// router. One instance per broker process.

import crypto from 'crypto';
import { validateProxy } from './proxy.js';
import { validateStoreName } from './credentialStores.js';

const EXTENSION_HEARTBEAT_TIMEOUT_MS = 35_000;
const SESSION_HEARTBEAT_TIMEOUT_MS = 45_000;
const SESSION_IDLE_TIMEOUT_MS = 10 * 60_000;
const SESSION_IDLE_BOUND_TIMEOUT_MS = 60 * 60_000;
const SESSION_RESUME_GRACE_MS = 5 * 60_000;
const SESSION_OUTBOX_MAX_ENTRIES = 128;
const SESSION_OUTBOX_MAX_BYTES = 8 * 1024 * 1024;
const PROVIDER_RECONNECT_GRACE_MS = 10_000;
const PROVIDER_RECENT_HEALTH_MS = 60_000;
const SWEEP_INTERVAL_MS = 2_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_LEASE_TTL_MS = 5 * 60_000;
const MIN_LEASE_TTL_MS = 1_000;
const MAX_LEASE_TTL_MS = 60 * 60_000;

export function clampResumeGrace(value) {
  const ms = Number(value);
  return Number.isFinite(ms) ? Math.min(30 * 60_000, Math.max(30_000, ms)) : SESSION_RESUME_GRACE_MS;
}

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().replace(/\s+/g, ' ').slice(0, maxLength);
  return cleaned || undefined;
}

function cleanClientInfo(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result = {};
  const name = cleanText(value.name, 80);
  const version = cleanText(value.version, 40);
  const host = cleanText(value.host, 120);
  const platform = cleanText(value.platform, 40);
  if (name) result.name = name;
  if (version) result.version = version;
  if (host) result.host = host;
  if (platform) result.platform = platform;
  if (Number.isInteger(value.pid) && value.pid > 0) result.pid = value.pid;
  return result;
}

function cleanSessionConfig(value = {}, current = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...current };
  const result = { ...current };
  for (const [key, maxLength] of [['label', 80], ['purpose', 240], ['agentId', 80]]) {
    if (!(key in value)) continue;
    const cleaned = cleanText(value[key], maxLength);
    if (cleaned) result[key] = cleaned;
    else delete result[key];
  }
  if ('defaultLeaseTtlMs' in value) {
    const ttl = Number(value.defaultLeaseTtlMs);
    if (Number.isFinite(ttl)) {
      result.defaultLeaseTtlMs = Math.min(Math.max(Math.round(ttl), MIN_LEASE_TTL_MS), MAX_LEASE_TTL_MS);
    }
  }
  for (const key of ['engine', 'proxy']) if (key in value) result[key] = key === 'proxy' ? validateProxy(value[key]) : (value[key] || 'chromium');
  for (const key of ['profile', 'storageState']) if (key in value) {
    if (value[key] == null) delete result[key];
    else result[key] = validateStoreName(value[key]);
  }
  if ('browser' in value) result.browser = value.browser;
  if ('tabGroups' in value) result.tabGroups = value.tabGroups === true;
  // Website access is extension-options storage only. An agent session config
  // cannot set or retain these, even if a previous config object carried them.
  for (const key of ['siteAccessMode', 'allowedOriginPatterns', 'blockedOriginPatterns']) delete result[key];
  return result;
}

// A lane name is per call, never session config. Empty means the session's
// default lane (single-agent clients omit it). Do not trim: "a" and "a " are
// different lanes, and the pattern already rejects empty and over-long names.
const LANE_NAME = /^[A-Za-z0-9 _.-]{1,64}$/;

export function normalizeLane(value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || !LANE_NAME.test(value)) {
    throw { code: 'INVALID_ARGS', message: 'lane must be 1–64 characters matching [A-Za-z0-9 _.-], or omitted for the default lane.' };
  }
  return value;
}

function lanePhrase(name) {
  return name ? `lane ${name}` : 'the default lane';
}

// Real Chrome tab ids are integers. Headless handles stay opaque strings;
// a numeric string there must not be coerced into a native id.
function coerceRealTabId(handle) {
  if (Number.isInteger(handle) && handle > 0) return handle;
  if (typeof handle === 'string' && /^[1-9]\d*$/.test(handle)) {
    const n = Number(handle);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return null;
}

export class BrokerState {
  constructor({ version, startedAt, host, extensionPort, clientPort, preferredHeadlessProvider, sessionResumeGraceMs = SESSION_RESUME_GRACE_MS, sessionIdleBoundTimeoutMs = SESSION_IDLE_BOUND_TIMEOUT_MS }) {
    this.sessionResumeGraceMs = clampResumeGrace(sessionResumeGraceMs);
    this.sessionIdleBoundTimeoutMs = Number.isFinite(sessionIdleBoundTimeoutMs) && sessionIdleBoundTimeoutMs > 0 ? sessionIdleBoundTimeoutMs : SESSION_IDLE_BOUND_TIMEOUT_MS;
    this.lastSweepAt = Date.now();
    this.providerWaiters = new Set();
    this.preferredHeadlessProvider = preferredHeadlessProvider;
    this.version = version;
    this.startedAt = startedAt;
    this.host = host;
    this.extensionPort = extensionPort;
    this.clientPort = clientPort;

    this.contextTombstones = new Map();
    this.profileOwners = new Map();
    this.tabHandles = new Map();
    this.providers = new Map();
    this.ownership = new Map();
    this.ensureProvider('real');
    // Legacy singleton properties remain live views of the real browser.
    for (const [property, field] of Object.entries({ extensionSocket: 'socket', extensionMeta: 'meta', extensionStatus: 'status', extensionLastHeartbeatAt: 'lastHeartbeatAt', extensionDisconnectedAt: 'disconnectedAt', extensionDisconnectReason: 'disconnectReason' })) {
      Object.defineProperty(this, property, {
        get: () => this.providers.get('real')[field],
        set: value => { this.providers.get('real')[field] = value; }
      });
    }
    // Sessions: sessionId -> session record.
    this.sessions = new Map();

    // Tab leases: tabId -> { sessionId, leasedAt, expiresAt, explicit }.
    this.leases = this.ownership.get('real').leases;

    // Pending requests: brokerRequestId -> { sessionId, sessionRequestId,
    //   timeout, resolve, reject, tool, intendedTabId, deadline }.
    this.pendingRequests = new Map();
    // Real handlers can keep executing after their transport/request is gone.
    this.executionDeadlines = new Map();

    // Recording isolation consumes ownership as an authority, never as a
    // best-effort status hint.  The epoch changes when this broker process is
    // replaced; the revision changes whenever the ownership topology that an
    // extension could use to admit an event changes.
    this.recordingIsolationEpoch = `ri-${crypto.randomBytes(8).toString('hex')}`;
    this.recordingIsolationRevision = 0;
    // sessionId -> resume token for sessions the user ended. Bounded, never logged.
    this.endedByUser = new Map();
  }

  touchRecordingIsolation(providerId = 'real') {
    if (providerId !== 'real') return;
    this.recordingIsolationRevision += 1;
  }

  /* --------------------------------- Extension --------------------------- */

  ensureProvider(id) {
    if (!this.providers.has(id)) {
      this.providers.set(id, { id, type: id === 'real' ? 'webextension' : 'playwright', executionMode: id === 'real' ? 'headed' : 'headless', socket: null, meta: null, status: null, lastHeartbeatAt: null, disconnectedAt: null, connectionGeneration: null, capabilityRevision: 0 });
      this.ownership.set(id, { leases: new Map() });
    }
    return this.providers.get(id);
  }

  registerProvider(ws, msg = {}) {
    const profile = msg.provider || {};
    const type = profile.providerType || 'webextension';
    if (!['webextension', 'playwright'].includes(type)) throw { code: 'INVALID_PROVIDER', message: 'Unsupported provider type.' };
    const derivedId = `headless-${crypto.createHash('sha256').update(String(msg.clientId || 'unknown')).digest('hex').slice(0, 24)}`;
    const id = type === 'webextension' ? 'real' : (profile.providerId ?? derivedId);
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) || (type === 'playwright' && id === 'real')) throw { code: 'INVALID_PROVIDER_ID', message: 'Invalid or reserved provider ID.' };
    if (id === 'headless-broker-managed' && (!this.headlessSupervisor || msg.managedProviderToken !== this.headlessSupervisor.registrationToken)) throw { code: 'INVALID_PROVIDER_ID', message: 'Managed provider ID is reserved for the broker child.' };
    const provider = this.ensureProvider(id);
    if (provider.socket && provider.socket !== ws) {
      if (id !== 'real' && provider.socket.readyState === 1) throw { code: 'PROVIDER_ID_IN_USE', message: 'Provider ID is already connected.' };
      const old = provider.socket;
      this.disconnectProvider(id, provider.connectionGeneration, 'replaced by newer connection');
      try { old.close(4000, 'replaced by newer connection'); } catch {}
    }
    provider.socket = ws;
    provider.connectionGeneration = crypto.randomUUID();
    provider.type = type;
    provider.executionMode = profile.executionMode || (type === 'webextension' ? 'headed' : 'headless');
    provider.status = null;
    provider.lastHeartbeatAt = null;
    provider.meta = { clientId: msg.clientId || 'unknown', clientType: msg.clientType || 'extension', version: msg.extensionVersion || 'unknown', capabilities: msg.capabilities || [], provider: { ...profile, providerType: type, providerId: id, executionMode: provider.executionMode }, ts: msg.ts || Date.now() };
    provider.capabilities = provider.meta.provider;
    provider.capabilityRevision += 1;
    ws._providerId = id;
    ws._connectionGeneration = provider.connectionGeneration;
    this.markProviderHeartbeat(id, { state: 'ONLINE', ts: Date.now() }, 'CLIENT_HELLO');
    if (id === 'real') for (const session of this.sessions.values()) {
      if (session.providerId === id) session.lifecycle = 'ready';
    }
    this.publishStatus?.('provider_registered');
    return provider;
  }

  attachExtension(ws) { return this.registerProvider(ws); }

  markProviderHeartbeat(id, status, source) {
    const p = this.providers.get(id);
    p.status = { ...(status || {}), clientId: p.meta?.clientId, provider: p.meta?.provider, source, receivedAt: Date.now() };
    for (const session of this.sessions.values()) {
      if (session.providerId === id && session.lifecycle !== 'provider_lost' && session.executionContextId && status?.lostContexts?.includes(session.executionContextId)) {
        session.lifecycle = 'provider_lost';
        session.knownTabIds.clear();
        this.clearLaneState(session);
        this.invalidateHandles(session);
        this.publishStatus?.('context_lost');
      }
    }
    p.lastHeartbeatAt = p.status.receivedAt;
    p.lastHealthyAt = p.lastHeartbeatAt;
    p.disconnectedAt = null;
    p.disconnectReason = null;
    this.notifyProviderWaiters();
  }

  isProviderHealthy(id) {
    this.refreshAfterSuspension();
    const p = this.providers.get(id);
    const healthy = Boolean(p?.socket?.readyState === 1 && (p.lastHeartbeatAt ? Date.now() - p.lastHeartbeatAt <= EXTENSION_HEARTBEAT_TIMEOUT_MS : p.meta));
    if (healthy) p.lastHealthyAt = Date.now();
    return healthy;
  }

  disconnectProvider(id, generation, reason) {
    const p = this.providers.get(id);
    if (!p || p.connectionGeneration !== generation) return;
    p.socket = null;
    p.disconnectedAt = Date.now();
    p.disconnectReason = reason;
    p.status = { ...p.status, disconnectedAt: p.disconnectedAt, disconnectReason: reason };
    p.meta = null;
    for (const session of this.sessions.values()) {
      if (session.providerId !== id) continue;
      session.lifecycle = 'provider_lost';
      this.invalidateHandles(session);
      if (id !== 'real') {
        session.knownTabIds.clear();
        this.clearLaneState(session);
      }
    }
    for (const [tabId, lease] of this.leasesFor(id)) {
      if (id === 'real') {
        if (this.tabExecutionDeadline(id, tabId) > Date.now()) this.retireLease(id, tabId, 'provider disconnected');
      } else if (lease.connectionGeneration === generation) this.leasesFor(id).delete(tabId);
    }
    for (const [key, pending] of this.pendingRequests) {
      if (pending.providerId !== id || pending.connectionGeneration !== generation) continue;
      clearTimeout(pending.timeout);
      this.pendingRequests.delete(key);
      pending.reject({ code: 'PROVIDER_UNAVAILABLE', message: 'Execution provider disconnected.' });
    }
    this.touchRecordingIsolation(id);
    this.publishStatus?.('provider_disconnected');
  }

  leasesFor(providerId = 'real') { return this.ownership.get(providerId)?.leases || new Map(); }
  sessionLeases(sessionId) { return this.leasesFor(this.sessions.get(sessionId)?.providerId || 'real'); }

  providerSupportsEngine(provider, engine) {
    const engines = provider?.meta?.provider?.engines;
    return engines?.[engine]?.installed === true || (!engines && engine === 'chromium');
  }

  selectProvider(selector, engine = 'chromium', requireLifecycle = false) {
    if (selector === 'real') return 'real';
    if (typeof selector !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(selector)) throw { code: 'INVALID_PROVIDER_ID', message: 'Invalid browser selector.' };
    if (selector !== 'headless') {
      if (!this.isProviderHealthy(selector)) throw { code: 'PROVIDER_UNAVAILABLE', message: 'Selected provider is unavailable.' };
      return selector;
    }
    const count = id => [...this.sessions.values()].filter(s => s.providerId === id).length;
    const candidates = [...this.providers.values()].filter(p => p.type === 'playwright'
      && p.executionMode === 'headless' && this.isProviderHealthy(p.id)
      && this.providerSupportsEngine(p, engine) && (!requireLifecycle || this.supportsLifecycle(p.id)));
    candidates.sort((a, b) => Number(b.id === this.preferredHeadlessProvider) - Number(a.id === this.preferredHeadlessProvider) || count(a.id) - count(b.id) || a.id.localeCompare(b.id));
    if (!candidates.length) throw { code: 'HEADLESS_NOT_CONNECTED', message: 'No compatible headless provider is connected. Enable broker headless.autoStart or BROWSERCTRL_HEADLESS_AUTOSTART=1, or start a provider manually.' };
    return candidates[0].id;
  }

  validateContextConfig(config = {}) {
    if ('engine' in config && config.engine !== null && !['chromium', 'firefox', 'webkit'].includes(config.engine)) throw { code: 'INVALID_ARGS', message: 'Invalid engine.' };
    if ('proxy' in config) validateProxy(config.proxy);
    if (config.browser === 'real' && ['engine', 'proxy', 'profile', 'storageState'].some(key => key in config)) throw { code: 'INVALID_ARGS', message: 'Context configuration requires headless.' };
    if ('resetContext' in config && typeof config.resetContext !== 'boolean') throw { code: 'INVALID_ARGS', message: 'resetContext must be boolean.' };
    for (const key of ['profile', 'storageState']) if (config[key] != null) validateStoreName(config[key]);
    if (config.profile != null && config.storageState != null) throw { code: 'INVALID_ARGS', message: 'profile and storageState are mutually exclusive.' };
  }

  markExtensionHeartbeat(status, source) {
    this.extensionStatus = {
      ...(status || {}),
      source,
      receivedAt: Date.now()
    };
    this.extensionLastHeartbeatAt = this.extensionStatus.receivedAt;
    this.providers.get('real').lastHealthyAt = this.extensionLastHeartbeatAt;
    this.extensionDisconnectedAt = null;
    this.extensionDisconnectReason = null;
    this.notifyProviderWaiters();
  }

  extensionHeartbeatAgeMs() {
    if (!this.extensionLastHeartbeatAt) return null;
    return Date.now() - this.extensionLastHeartbeatAt;
  }

  isExtensionHeartbeatFresh() {
    this.refreshAfterSuspension();
    const age = this.extensionHeartbeatAgeMs();
    if (age === null) return Boolean(this.extensionSocket && this.extensionMeta);
    return age <= EXTENSION_HEARTBEAT_TIMEOUT_MS;
  }

  getExtensionState() {
    if (!this.extensionSocket || this.extensionSocket.readyState !== 1) {
      return this.extensionLastHeartbeatAt || this.extensionDisconnectedAt ? 'DISCONNECTED' : 'OFFLINE';
    }
    return this.isExtensionHeartbeatFresh() ? 'RUNNING' : 'DISCONNECTED';
  }

  extensionRecoveryHint(state = this.getExtensionState()) {
    if (state === 'OFFLINE') {
      return 'Start the browser extension and wait for the bridge badge to show ONLINE before retrying.';
    }
    return 'Reopen or wake the browser extension/service worker, wait for a fresh heartbeat, then retry the command.';
  }

  markExtensionDisconnected(reason) {
    this.disconnectProvider('real', this.providers.get('real').connectionGeneration, reason);
  }

  /* --------------------------------- Sessions ---------------------------- */

  createSession({ clientInfo, config, socket }) {
    this.validateContextConfig({ ...config, browser: config?.browser ?? 'real' });
    const advanced = config?.engine != null || config?.proxy != null || config?.profile != null || config?.storageState != null;
    const providerId = this.selectProvider(config?.browser ?? 'real', config?.engine || 'chromium', advanced);
    if (advanced && providerId !== 'real' && !this.supportsLifecycle(providerId)) throw { code: 'NOT_IMPLEMENTED', message: 'Context configuration requires session lifecycle support.' };
    const sessionId = `s-${crypto.randomBytes(6).toString('hex')}`;
    const record = {
      sessionId,
      resumeToken: crypto.randomBytes(32).toString('hex'),
      state: 'attached',
      detachedAt: null,
      resumeDeadline: null,
      outbox: new Map(),
      outboxBytes: 0,
      outboxDropped: 0,
      socket,
      providerId,
      connectionGeneration: this.providers.get(providerId)?.connectionGeneration,
      browserSelector: config?.browser ?? 'real',
      bindingRevision: 1,
      lifecycle: 'ready',
      activeCommands: 0,
      knownTabIds: new Set(),
      contextUsed: false,
      clientInfo: cleanClientInfo(clientInfo),
      config: cleanSessionConfig(config),
      createdAt: Date.now(),
      lastHeartbeatAt: Date.now(),
      lastActivityAt: Date.now(),
      boundTabId: null,
      boundReason: null,
      lanes: new Map()
    };
    this.sessions.set(sessionId, record);
    this.touchRecordingIsolation(providerId);
    return record;
  }

  detachSession(sessionId, socket = this.sessions.get(sessionId)?.socket) {
    const session = this.sessions.get(sessionId);
    if (!session || session.socket !== socket || session.state === 'detached') return;
    session.state = 'detached';
    session.detachedAt = Date.now();
    session.resumeDeadline = session.detachedAt + this.sessionResumeGraceMs;
    session.socket = null;
    // Retain ownership through the resume window, including short caller TTLs.
    // Command refresh after resume still uses the original lease TTL.
    for (const lease of this.leasesFor(session.providerId).values()) {
      if (lease.sessionId === sessionId) lease.expiresAt = Math.max(lease.expiresAt, session.resumeDeadline);
    }
    this.touchRecordingIsolation(session.providerId);
    this.publishStatus?.('session_detached');
  }

  resumeTokensEqual(expected, token) {
    const hex = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? Buffer.from(value, 'hex') : Buffer.alloc(32);
    return crypto.timingSafeEqual(hex(expected), hex(token));
  }

  rememberEndedByUser(session) {
    if (!session?.sessionId || typeof session.resumeToken !== 'string') return;
    this.endedByUser.delete(session.sessionId);
    this.endedByUser.set(session.sessionId, session.resumeToken);
    while (this.endedByUser.size > 64) this.endedByUser.delete(this.endedByUser.keys().next().value);
  }

  resumeSession(sessionId, token, socket) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      const ended = this.endedByUser.get(sessionId);
      if (ended && this.resumeTokensEqual(ended, token)) return { reason: 'SESSION_ENDED_BY_USER' };
      return { reason: 'SESSION_NOT_FOUND' };
    }
    if (session.state === 'detached' && Date.now() >= session.resumeDeadline) {
      this.removeSession(sessionId, 'resume grace expired');
      return { reason: 'SESSION_EXPIRED' };
    }
    // Fixed-size comparison. The secret never enters summaries or errors.
    if (!this.resumeTokensEqual(session.resumeToken, token)) return { reason: 'INVALID_RESUME_TOKEN' };
    const oldSocket = session.socket;
    session.socket = socket;
    session.state = 'attached';
    session.detachedAt = null;
    session.resumeDeadline = null;
    session.lastHeartbeatAt = Date.now();
    session.lastActivityAt = Date.now();
    if (oldSocket && oldSocket !== socket) try { oldSocket.close(4000, 'session resumed elsewhere'); } catch {}
    // WELCOME must precede replay and status on the new socket.
    return { session };
  }

  sendSessionMessage(session, message) {
    if (!this.sessions.has(session.sessionId)) return false;
    if (session.state !== 'detached' && session.socket?.readyState === 1) {
      try { session.socket.send(JSON.stringify(message)); return true; } catch {}
    }
    // A result can race the socket's close event.
    if (session.socket) {
      const socket = session.socket;
      this.detachSession(session.sessionId, socket);
      try { socket.close(4000, 'session transport unavailable'); } catch {}
    }
    if (!['RESULT', 'ERROR'].includes(message.type) || !message.requestId) return false;
    const raw = JSON.stringify(message);
    const bytes = Buffer.byteLength(raw);
    const previous = session.outbox.get(message.requestId);
    if (previous) { session.outboxBytes -= previous.bytes; session.outbox.delete(message.requestId); }
    session.outbox.set(message.requestId, { raw, bytes });
    session.outboxBytes += bytes;
    while (session.outbox.size > SESSION_OUTBOX_MAX_ENTRIES || session.outboxBytes > SESSION_OUTBOX_MAX_BYTES) {
      const key = session.outbox.keys().next().value;
      session.outboxBytes -= session.outbox.get(key).bytes;
      session.outbox.delete(key);
      session.outboxDropped += 1;
    }
    return false;
  }

  replayOutbox(session) {
    for (const [key, entry] of session.outbox) {
      const socket = session.socket;
      try {
        if (socket?.readyState !== 1) throw new Error('Transport unavailable');
        socket.send(entry.raw);
      } catch {
        this.detachSession(session.sessionId, socket);
        try { socket?.close(4000, 'session replay interrupted'); } catch {}
        break;
      }
      session.outbox.delete(key);
      session.outboxBytes -= entry.bytes;
    }
  }

  notifyProviderWaiters() { for (const check of [...this.providerWaiters]) check(); }

  waitForProvider(session, timeoutMs = PROVIDER_RECONNECT_GRACE_MS) {
    const providerId = session.providerId, revision = session.bindingRevision;
    const p = this.providers.get(providerId);
    if (this.isProviderHealthy(providerId)) return Promise.resolve(true);
    if (p?.lastHealthyAt == null || Date.now() - p.lastHealthyAt > PROVIDER_RECENT_HEALTH_MS) return Promise.resolve(false);
    return new Promise(resolve => {
      let timer;
      const finish = ok => { clearTimeout(timer); this.providerWaiters.delete(check); resolve(ok); };
      const check = () => {
        if (this.shuttingDown || !this.sessions.has(session.sessionId) || session.providerId !== providerId || session.bindingRevision !== revision) return finish(false);
        if (this.isProviderHealthy(providerId)) finish(true);
      };
      this.providerWaiters.add(check);
      timer = setTimeout(() => finish(false), Math.max(0, Math.min(timeoutMs, PROVIDER_RECONNECT_GRACE_MS)));
      check();
    });
  }

  // Run before any health projection. A long wall-clock gap indicates sleep
  // or event-loop suspension; it is not evidence of a dead transport.
  recordSweepTick(intervalMs = SWEEP_INTERVAL_MS) {
    const now = Date.now();
    const suspended = now - this.lastSweepAt > 3 * intervalMs;
    if (suspended) this.refreshAfterSuspension(intervalMs);
    this.lastSweepAt = now;
    return suspended;
  }

  refreshAfterSuspension(intervalMs = SWEEP_INTERVAL_MS) {
    const now = Date.now();
    if (now - this.lastSweepAt <= 3 * intervalMs || this.suspensionRefreshSweepAt === this.lastSweepAt) return;
    // A command/status read can run before the first post-wake sweeper tick.
    // Refresh once for that gap, without moving the actual sweep timestamp.
    this.suspensionRefreshSweepAt = this.lastSweepAt;
    for (const session of this.sessions.values()) session.lastHeartbeatAt = now;
    for (const provider of this.providers.values()) {
      if (provider.socket?.readyState === 1) provider.lastHeartbeatAt = provider.lastHealthyAt = now;
    }
    this.notifyProviderWaiters();
  }

  getSession(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  updateSession(sessionId, { clientInfo, config } = {}) {
    const session = this.sessions.get(sessionId);
    if (this.shuttingDown) return { ok: false, code: 'BROKER_SHUTDOWN', reason: 'Broker is shutting down.' };
    if (!session) return { ok: false, code: 'SESSION_NOT_FOUND', reason: `session ${sessionId} not found` };
    try {
      this.validateContextConfig({ ...config, browser: config?.browser ?? session.browserSelector });
      const merged = cleanSessionConfig(config, session.config);
      if (merged.profile && merged.storageState && config?.browser !== 'real') throw { code: 'INVALID_ARGS', message: 'profile and storageState are mutually exclusive.' };
      if (session.configurationToken || session.lifecycle === 'configuring' || session.sequenceActive || session.sitePluginExecutionToken) throw { code: 'SESSION_BUSY', message: 'Session is busy.' };
      if (config && (['browser', 'engine', 'proxy', 'profile', 'storageState'].some(key => key in config) || config.resetContext === true)) {
        if (session.activeCommands || [...this.pendingRequests.values()].some(p => p.sessionId === sessionId)) throw { code: 'SESSION_BUSY', message: 'Session has pending commands.' };
        const selector = config.browser ?? session.browserSelector;
        const effective = cleanSessionConfig(config, session.config);
        const changed = ['engine', 'proxy', 'profile', 'storageState'].some(key => key in config && JSON.stringify(effective[key] ?? null) !== JSON.stringify(session.config[key] ?? (key === 'engine' ? 'chromium' : null)));
        if (changed && session.providerId !== 'real' && (session.executionContextId || session.contextUsed) && config.resetContext !== true) throw { code: 'RESET_CONTEXT_REQUIRED', message: 'Changing context configuration requires resetContext: true.' };
        let providerId;
        const engine = effective.engine || 'chromium';
        const advanced = effective.engine != null || effective.proxy != null || effective.profile != null || effective.storageState != null;
        const keepBinding = selector === session.browserSelector && (selector !== 'headless'
          || (this.isProviderHealthy(session.providerId) && this.providerSupportsEngine(this.providers.get(session.providerId), engine)
            && (!advanced || this.supportsLifecycle(session.providerId))));
        try { providerId = keepBinding ? session.providerId : this.selectProvider(selector, engine, advanced); }
        catch (error) {
          if (error.code !== 'HEADLESS_NOT_CONNECTED' || !this.headlessSupervisor) throw error;
          return this.startHeadlessAndUpdate(session, { clientInfo, config });
        }
        const replace = changed || providerId !== session.providerId || config.resetContext === true || session.lifecycle === 'provider_lost';
        if (replace) {
          if (session.providerId !== 'real' && (session.executionContextId || session.contextUsed || session.lifecycle === 'provider_lost') && config.resetContext !== true) throw { code: 'RESET_CONTEXT_REQUIRED', message: 'Replacing a headless context requires resetContext: true.' };
          if (providerId === session.providerId && providerId !== 'real' && session.contextUsed && !this.supportsLifecycle(providerId)) throw { code: 'NOT_IMPLEMENTED', message: 'Resetting this legacy provider requires session lifecycle support.' };
          return this.switchSession(session, providerId, selector, config, clientInfo);
        }
        session.browserSelector = selector;
      }
    } catch (error) { return { ok: false, code: error.code, reason: error.message }; }
    if (clientInfo !== undefined) {
      session.clientInfo = { ...session.clientInfo, ...cleanClientInfo(clientInfo) };
    }
    if (config !== undefined) {
      session.config = cleanSessionConfig(config, session.config);
      this.touchRecordingIsolation(session.providerId);
    }
    this.publishStatus?.('session_updated');
    return this.configurationResult(session);
  }

  async startHeadlessAndUpdate(session, update) {
    const lifecycle = session.lifecycle;
    const token = session.configurationToken = Symbol('configuration');
    session.lifecycle = 'configuring';
    try {
      await this.headlessSupervisor.ensure();
      if (!this.sessions.has(session.sessionId)) throw { code: 'SESSION_NOT_FOUND', message: 'Session closed during startup.' };
      // Verify compatibility before retrying, so a missing engine cannot loop startup.
      const effective = cleanSessionConfig(update.config, session.config);
      this.selectProvider('headless', effective.engine || 'chromium', effective.engine != null || effective.proxy != null || effective.profile != null || effective.storageState != null);
      if (session.configurationToken !== token || session.activeCommands) throw { code: 'SESSION_BUSY', message: 'Configuration transaction changed.' };
      session.configurationToken = null;
      if (session.lifecycle === 'configuring') session.lifecycle = lifecycle;
      return await this.updateSession(session.sessionId, update);
    } catch (error) { return { ok: false, code: error.code, reason: error.message }; }
    finally { if (session.configurationToken === token) { session.configurationToken = null; if (session.lifecycle === 'configuring') session.lifecycle = lifecycle; } }
  }

  effectiveCapabilities(session) {
    const provider = this.providers.get(session.providerId)?.capabilities;
    if (!session.capabilities) return provider || null;
    const tools = session.capabilities.supportedTools;
    return { ...provider, ...session.capabilities,
      ...(Array.isArray(tools) && Array.isArray(provider?.supportedTools)
        ? { supportedTools: tools.filter(tool => provider.supportedTools.includes(tool)) } : {}) };
  }

  configurationResult(session) {
    return { ok: true, session: { ...this.getSessionSummary(session), boundTabId: this.tabHandle(session, session.boundTabId) }, providerId: session.providerId,
      bindingRevision: session.bindingRevision, capabilities: this.effectiveCapabilities(session),
      note: 'After a context or provider switch, previous tab handles are invalid.' };
  }

  supportsLifecycle(providerId) {
    const p = this.providers.get(providerId)?.meta?.provider;
    return providerId !== 'real' && p?.protocolVersion >= 2 && p.features?.sessionLifecycle === true;
  }

  // Preparation holds command admission, but does not alter the old binding.
  async switchSession(session, providerId, selector, config = {}, clientInfo) {
    const old = { ...session };
    const effective = cleanSessionConfig(config, session.config);
    const contextConfig = providerId === 'real' ? {} : { engine: effective.engine || 'chromium', ...(effective.proxy ? { proxy: effective.proxy } : {}),
      ...(effective.profile ? { profile: effective.profile } : {}), ...(effective.storageState ? { storageState: effective.storageState } : {}) };
    if (providerId === 'real') { delete effective.engine; delete effective.proxy; delete effective.profile; delete effective.storageState; }
    if (providerId !== 'real' && !this.supportsLifecycle(providerId) && (effective.engine || effective.proxy || effective.profile || effective.storageState)) return { ok: false, code: 'NOT_IMPLEMENTED', reason: 'Context configuration requires session lifecycle support.' };
    const target = { sessionId: session.sessionId, providerId,
      profileLockName: undefined,
      connectionGeneration: this.providers.get(providerId)?.connectionGeneration,
      bindingRevision: session.bindingRevision + 1 };
    const token = session.configurationToken = Symbol('configuration');
    session.lifecycle = 'configuring';
    try {
      if (this.supportsLifecycle(providerId)) {
        target.executionContextId = `ctx-${crypto.randomUUID()}`;
        if (effective.profile) {
          if (this.profileOwners.has(effective.profile)) throw { code: 'PROFILE_IN_USE', message: 'Profile is in use or its browser shutdown has not been proven.' };
          target.profileLockName = effective.profile;
          this.profileOwners.set(effective.profile, target.executionContextId);
        }
        const opened = await this.contextCommand(target, 'SESSION_OPEN', { contextConfig });
        if (opened?.success !== true || opened.executionContextId !== target.executionContextId) throw { code: opened?.code || 'SESSION_OPEN_FAILED', message: opened?.error || 'Invalid context preparation result.' };
        target.capabilities = opened.capabilities;
      }
      if (!this.sessions.has(session.sessionId) || this.providers.get(providerId)?.connectionGeneration !== target.connectionGeneration || (providerId !== 'real' && !this.isProviderHealthy(providerId))) throw { code: 'PROVIDER_UNAVAILABLE', message: 'Binding lost during preparation.' };
      if (session.configurationToken !== token || session.sequenceActive || session.activeCommands || [...this.pendingRequests.values()].some(p => p.sessionId === session.sessionId) || this.shuttingDown) throw { code: 'SESSION_BUSY', message: 'Configuration transaction is no longer quiescent.' };
      this.releaseLeasesForSession(session.sessionId, 'provider switch');
      this.invalidateHandles(session);
      Object.assign(session, target, { executionContextId: target.executionContextId, capabilities: target.capabilities,
        browserSelector: selector, lifecycle: 'ready', contextUsed: false, boundTabId: null, boundReason: null,
        config: effective });
      if (clientInfo !== undefined) session.clientInfo = { ...session.clientInfo, ...cleanClientInfo(clientInfo) };
      session.knownTabIds.clear();
      this.clearLaneState(session);
      // Close is tracked against the old identity, never the new binding.
      this.closeContext(old);
      this.publishStatus?.('session_switched');
      return this.configurationResult(session);
    } catch (error) {
      this.closeContext(target);
      if (session.lifecycle === 'configuring') session.lifecycle = old.lifecycle;
      return { ok: false, code: error.code || 'SESSION_OPEN_FAILED', reason: error.message };
    } finally { if (session.configurationToken === token) session.configurationToken = null; }
  }

  closeContext(identity) {
    if (!identity.executionContextId || !this.contextCommand) return;
    const key = identity.executionContextId;
    if (!this.contextTombstones.has(key)) {
      const { sessionId, providerId, connectionGeneration, bindingRevision, executionContextId, profileLockName } = identity;
      this.contextTombstones.set(key, { identity: { sessionId, providerId, connectionGeneration, bindingRevision, executionContextId, profileLockName }, inFlight: false });
    }
    this.retryContextClosures();
  }

  retryContextClosures() {
    for (const [key, tombstone] of this.contextTombstones) {
      const { identity } = tombstone;
      const provider = this.providers.get(identity.providerId);
      if (!provider?.socket || provider.connectionGeneration !== identity.connectionGeneration) {
        this.contextTombstones.delete(key);
        continue;
      }
      if (tombstone.inFlight) continue;
      tombstone.inFlight = true;
      let closing;
      try { closing = this.contextCommand(identity, 'SESSION_CLOSE', {}); }
      catch { tombstone.inFlight = false; continue; }
      Promise.resolve(closing)
        .then(result => { if (result?.success === true) {
          this.contextTombstones.delete(key);
          if (identity.profileLockName && this.profileOwners.get(identity.profileLockName) === key) this.profileOwners.delete(identity.profileLockName);
        } })
        .catch(() => {}).finally(() => { tombstone.inFlight = false; });
    }
  }

  beginSitePluginExecution(session) {
    const admission = this.browserExecutionAdmission(session);
    if (admission) throw Object.assign(new Error(admission.message), { code: admission.code });
    if (session.activeCommands || session.sequenceActive) throw Object.assign(new Error('Session is busy.'), { code: 'SESSION_BUSY' });
    const token = Symbol('site-plugin'); session.sitePluginExecutionToken = token; session.activeCommands += 1; return token;
  }

  endSitePluginExecution(session, token) {
    if (session.sitePluginExecutionToken === token) { delete session.sitePluginExecutionToken; session.activeCommands -= 1; }
  }

  browserExecutionAdmission(session, token = session.sitePluginCommandToken) {
    if (session.sitePluginExecutionToken && session.sitePluginExecutionToken !== token) return { code: 'SESSION_BUSY', message: 'A site verb holds session execution admission.' };
    if (this.shuttingDown) return { code: 'BROKER_SHUTDOWN', message: 'Broker is shutting down.' };
    if (session.configurationToken || session.lifecycle === 'configuring') return { code: 'SESSION_BUSY', message: 'Session configuration is in progress.' };
    return null;
  }

  invalidateHandles(session) {
    for (const [handle, record] of this.tabHandles) if (record.sessionId === session.sessionId) this.tabHandles.delete(handle);
  }

  tabHandle(session, nativeTabId) {
    if (session.providerId === 'real' || !Number.isInteger(nativeTabId)) return nativeTabId;
    for (const [handle, r] of this.tabHandles) if (r.sessionId === session.sessionId && r.nativeTabId === nativeTabId && r.bindingRevision === session.bindingRevision) return handle;
    const handle = `h:${crypto.randomUUID()}`;
    this.tabHandles.set(handle, { sessionId: session.sessionId, providerId: session.providerId,
      connectionGeneration: session.connectionGeneration, executionContextId: session.executionContextId,
      bindingRevision: session.bindingRevision, nativeTabId });
    return handle;
  }

  resolveTabHandle(session, handle) {
    // A numeric string of a real tab id is the same tab. Rejecting it as
    // INVALID_TAB_HANDLE made press_key and capture_at_viewport fail while
    // the session was bound to that exact tab (field report 1.2). Headless
    // keeps the opaque-handle check below: raw native ids stay invalid.
    if (session.providerId === 'real') {
      const coerced = coerceRealTabId(handle);
      if (coerced) return coerced;
    }
    const r = this.tabHandles.get(handle);
    if (!r || session.lifecycle !== 'ready' || r.sessionId !== session.sessionId || r.providerId !== session.providerId || r.connectionGeneration !== this.providers.get(session.providerId)?.connectionGeneration || r.executionContextId !== session.executionContextId || r.bindingRevision !== session.bindingRevision || !session.knownTabIds.has(r.nativeTabId)) throw { code: 'INVALID_TAB_HANDLE', message: 'Tab handle is invalid, stale, or belongs to another session.' };
    return r.nativeTabId;
  }

  rewriteTabResult(session, payload) {
    if (session.providerId === 'real' || !payload || typeof payload !== 'object') return payload;
    const tab = item => {
      if (!item || typeof item !== 'object') return item;
      const out = { ...item };
      for (const key of ['tabId', 'closedTabId', 'boundTabId', 'requestedTabId']) if (Number.isInteger(out[key])) out[key] = this.tabHandle(session, out[key]);
      return out;
    };
    const out = tab(payload);
    if (Array.isArray(out.tabs)) out.tabs = out.tabs.map(item => ({ ...tab(item), ...(Number.isInteger(item.id) ? { id: this.tabHandle(session, item.id) } : {}) }));
    for (const key of ['_pageContext', 'activeTab', 'lease', 'leaseConflict']) if (out[key]) out[key] = tab(out[key]);
    if (out.after) {
      out.after = tab(out.after);
      if (out.after._pageContext) out.after._pageContext = tab(out.after._pageContext);
    }
    if (out.session) out.session = { ...out.session, boundTabId: this.tabHandle(session, out.session.boundTabId) };
    return out;
  }

  removeSession(sessionId, reason) {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    this.closeContext(session);
    this.invalidateHandles(session);
    this.sessions.delete(sessionId);
    this.notifyProviderWaiters();
    this.touchRecordingIsolation(session.providerId);
    this.releaseLeasesForSession(sessionId, reason || 'session ended');
    this.failPendingForSession(sessionId, reason || 'session ended');
    this.publishStatus?.('session_closed');
    return session;
  }

  markSessionHeartbeat(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.lastHeartbeatAt = Date.now();
    }
  }

  markSessionActivity(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session) session.lastActivityAt = Date.now();
  }

  sweepIdleSessions() {
    const now = Date.now();
    for (const session of [...this.sessions.values()]) {
      // Broker-owned automation sessions have no socket and their lifecycle is
      // owned by the runner. Never interrupt queued/in-flight browser work.
      if (!session.socket || now - (session.lastActivityAt ?? session.createdAt) < this.sessionIdleTimeout(session)) continue;
      if (session.activeCommands || session.configurationToken || session.lifecycle === 'configuring' || session.sequenceActive || [...this.pendingRequests.values()].some(p => p.sessionId === session.sessionId)) continue;
      if ([...this.sessionLeases(session.sessionId).values()].some(l => l.sessionId === session.sessionId && l.expiresAt > now)) continue;
      const socket = session.socket;
      this.detachSession(session.sessionId, socket);
      try { socket.close(4008, 'session idle'); } catch {}
    }
  }

  sessionIdleTimeout(session) {
    const laneBound = session.lanes ? [...session.lanes.values()].some(rec => rec.boundTabId != null) : false;
    return session.boundTabId != null || laneBound || session.executionContextId ? this.sessionIdleBoundTimeoutMs : SESSION_IDLE_TIMEOUT_MS;
  }

  sweepStaleSessions(skipHeartbeat = this.recordSweepTick()) {
    this.retryContextClosures();
    const now = Date.now();
    for (const session of [...this.sessions.values()]) {
      if (session.state === 'detached') {
        if (now >= session.resumeDeadline) this.removeSession(session.sessionId, 'resume grace expired');
        continue;
      }
      // Broker-owned automation sessions have no client socket to heartbeat;
      // their runner closes them after work settles. Do not let the client
      // heartbeat policy interrupt a long browser operation.
      if (!session.socket || skipHeartbeat) continue;
      const age = now - session.lastHeartbeatAt;
      if (age > SESSION_HEARTBEAT_TIMEOUT_MS) {
        const socket = session.socket;
        this.detachSession(session.sessionId, socket);
        try { socket.close(4001, 'session heartbeat stale'); } catch {}
      }
    }
  }

  /* --------------------------------- Leases ------------------------------ */

  // Try to lease tabId to sessionId. If already leased by someone else, return
  // a structured conflict so callers can surface it through their RESULT/ERROR
  // payload. Implicit leases (created via active-tab binding) can be promoted
  // to explicit by passing explicit=true.
  leaseTab({ tabId, sessionId, explicit = false, ttlMs = null, lane } = {}) {
    if (!Number.isInteger(tabId) || tabId <= 0) {
      return { ok: false, reason: 'invalid tabId' };
    }
    const session = this.sessions.get(sessionId);
    if (session && session.providerId !== 'real' && (session.lifecycle !== 'ready' || session.connectionGeneration !== this.providers.get(session.providerId)?.connectionGeneration)) return { ok: false, code: 'PROVIDER_UNAVAILABLE', reason: 'Headless generation lost.' };
    if (session?.providerId !== 'real' && session && !session.knownTabIds.has(tabId)) return { ok: false, code: 'TAB_NOT_OWNED', reason: 'Headless tab is not known to this session.' };
    let existing = this.sessionLeases(sessionId).get(tabId);
    const now = Date.now();
    if (!existing || existing.sessionId !== sessionId || existing.expiresAt <= now) {
      const draining = this.realExecutionDraining(sessionId);
      if (draining) return draining;
    }
    if (existing && existing.expiresAt <= now) {
      this.retireLease(existing.providerId || 'real', tabId, 'lease expired');
      existing = this.sessionLeases(sessionId).get(tabId);
    }
    // An explicit TTL wins; otherwise keep the same session's previous TTL
    // choice; otherwise the default.
    const sessionDefaultTtl = this.sessions.get(sessionId)?.config?.defaultLeaseTtlMs;
    const effectiveTtl = ttlMs
      ?? (existing && existing.sessionId === sessionId ? existing.ttlMs : null)
      ?? sessionDefaultTtl
      ?? DEFAULT_LEASE_TTL_MS;
    ttlMs = Math.min(Math.max(Math.round(effectiveTtl), MIN_LEASE_TTL_MS), MAX_LEASE_TTL_MS);
    // `lane` omitted means "keep the lease where it is". Passing '' (the
    // default lane) or a name is an explicit placement and must not move a
    // tab between lanes of the same session.
    let laneSpecified = lane !== undefined;
    let laneName = '';
    if (laneSpecified) {
      try { laneName = normalizeLane(lane); }
      catch (error) { return { ok: false, code: error.code, reason: error.message }; }
    }
    const heldByUs = existing && existing.sessionId === sessionId && existing.expiresAt > now;
    if (heldByUs && !existing.draining && laneSpecified && laneName !== (existing.lane || '')) {
      const owningLane = existing.lane || '';
      return {
        ok: false,
        code: 'LANE_TAB_MISMATCH',
        reason: `that tab is held by ${lanePhrase(owningLane)}`,
        owningLane,
        requestedLane: laneName
      };
    }
    if (existing && (existing.sessionId !== sessionId || existing.draining) && existing.expiresAt > now) {
      return {
        ok: false,
        code: 'TAB_LEASED_TO_OTHER_SESSION',
        reason: `tab ${tabId} is leased by ${existing.sessionId}`,
        holder: existing.sessionId,
        leasedAt: existing.leasedAt,
        expiresAt: existing.expiresAt,
        explicit: existing.explicit
      };
    }
    const storedLane = laneSpecified ? laneName : (heldByUs ? (existing.lane || '') : '');
    const next = {
      sessionId,
      providerId: this.sessions.get(sessionId)?.providerId || 'real',
      connectionGeneration: this.providers.get(this.sessions.get(sessionId)?.providerId || 'real')?.connectionGeneration,
      executionContextId: session?.executionContextId,
      bindingRevision: session?.bindingRevision,
      leasedAt: existing?.leasedAt ?? now,
      expiresAt: Math.max(now + ttlMs, session?.state === 'detached' ? session.resumeDeadline : 0),
      ttlMs,
      explicit: explicit || (existing?.explicit ?? false),
      lane: storedLane
    };
    if (heldByUs && existing.title) next.title = existing.title;
    if (heldByUs && existing.origin) next.origin = existing.origin;
    if (heldByUs && existing.recordingProtectionCandidate) next.recordingProtectionCandidate = true;
    this.sessionLeases(sessionId).set(tabId, next);
    this.touchRecordingIsolation(next.providerId);
    return { ok: true, lease: { tabId, ...next } };
  }

  // Mark an implicit lease made for a command that reached the extension
  // before it had published a new human recording reservation.  If that
  // command is denied there, this marker lets the broker retire only that
  // newly-created lease without touching a pre-existing or explicit lease.
  markRecordingProtectionCandidate(tabId, sessionId) {
    const lease = this.sessionLeases(sessionId).get(tabId);
    if (!lease || lease.sessionId !== sessionId || lease.explicit) return;
    lease.recordingProtectionCandidate = true;
  }

  releaseRecordingProtectionCandidate(tabId, sessionId) {
    const lease = this.sessionLeases(sessionId).get(tabId);
    if (!lease || lease.sessionId !== sessionId || lease.explicit || lease.recordingProtectionCandidate !== true) return false;
    for (const pending of this.pendingRequests.values()) {
      if (pending.sessionId === sessionId && pending.intendedTabId === tabId) return false;
    }
    this.releaseTab({ tabId, sessionId, force: false });
    return true;
  }

  clearRecordingProtectionCandidate(tabId, sessionId) {
    const lease = this.sessionLeases(sessionId).get(tabId);
    if (!lease || lease.sessionId !== sessionId) return;
    delete lease.recordingProtectionCandidate;
  }

  realExecutionDraining(sessionId) {
    if (this.sessions.get(sessionId)?.providerId !== 'real') return null;
    const provider = this.providers.get('real');
    const now = Date.now();
    let deadline = 0;
    for (const execution of this.executionDeadlines.values()) {
      // Targetless commands (LIST_TABS, downloads, recording control…) never
      // act on a tab, so an unknown target is not a reason to drain.
      if (execution.providerId !== 'real' || Number.isInteger(execution.intendedTabId)
          || execution.targetless || execution.sessionId === sessionId) continue;
      // A connected generation can still resolve and bind its active target.
      if (provider.socket?.readyState === 1
          && execution.connectionGeneration === provider.connectionGeneration) continue;
      deadline = Math.max(deadline, execution.deadline);
    }
    if (deadline <= now) return null;
    return {
      ok: false,
      code: 'REAL_EXECUTION_DRAINING',
      reason: 'Real-browser execution with an unknown target is draining after connection loss.',
      retryAfterMs: deadline - now,
      recoveryHint: 'Wait for retryAfterMs to elapse, then retry real-browser tab acquisition or the command.'
    };
  }

  tabExecutionDeadline(providerId, tabId, connectionGeneration) {
    // Real native tab identity survives reconnects. Request-keyed entries keep
    // every outstanding generation, so a newer command cannot erase an older hold.
    return Math.max(0, ...[...this.pendingRequests.values(), ...this.executionDeadlines.values()]
      .filter(p => p.providerId === providerId && p.intendedTabId === tabId
        && (providerId === 'real' || p.connectionGeneration === connectionGeneration))
      .map(p => p.deadline));
  }

  retireLease(providerId, tabId, reason) {
    const leases = this.leasesFor(providerId);
    const lease = leases.get(tabId);
    if (!lease) return false;
    const holdUntil = Math.max(lease.draining ? lease.expiresAt : 0,
      this.tabExecutionDeadline(providerId, tabId, lease.connectionGeneration));
    if (holdUntil > Date.now()) {
      lease.expiresAt = holdUntil;
      lease.draining = true;
      return false;
    }
    leases.delete(tabId);
    const session = this.sessions.get(lease.sessionId);
    if (session && (session.providerId || 'real') === (providerId || 'real')) this.forgetTab(session, tabId);
    this.onLeaseReleased?.({ tabId, ...lease }, reason);
    return true;
  }

  releaseTab({ tabId, sessionId, force = false, lane, reason = 'tab lease released' } = {}) {
    const existing = this.sessionLeases(sessionId).get(tabId);
    if (!existing) {
      return { ok: true, released: false };
    }
    if (existing.sessionId !== sessionId && !force) {
      return {
        ok: false,
        code: 'NOT_LEASE_HOLDER',
        reason: `tab ${tabId} is held by ${existing.sessionId}, not ${sessionId}`,
        holder: existing.sessionId
      };
    }
    if (!force && lane !== undefined && existing.sessionId === sessionId && (existing.lane || '') !== normalizeLane(lane)) {
      const owningLane = existing.lane || '';
      return {
        ok: false,
        code: 'LANE_TAB_MISMATCH',
        reason: `that tab is held by ${lanePhrase(owningLane)}`,
        owningLane,
        requestedLane: normalizeLane(lane)
      };
    }
    if (!this.retireLease(existing.providerId || 'real', tabId, reason)) return { ok: true, released: false, draining: true, lease: { tabId, ...existing } };
    this.touchRecordingIsolation(existing.providerId);
    return { ok: true, released: true, lease: { tabId, ...existing } };
  }

  releaseLeasesForSession(sessionId, reason) {
    const released = [];
    for (const ownership of this.ownership.values()) for (const [tabId, lease] of [...ownership.leases.entries()]) {
      if (lease.sessionId !== sessionId) continue;
      if (!this.retireLease(lease.providerId || 'real', tabId, reason)) continue;
      this.touchRecordingIsolation(lease.providerId);
      released.push({ tabId, ...lease, reason });
    }
    return released;
  }

  // User release deletes the lease even when an execution hold would otherwise
  // drain it, so another session can take the tab immediately. The in-flight
  // command still settles; the next plugin or automation step must not start.
  adminReleaseLease(providerId, tabId, sessionId, reason) {
    const leases = this.leasesFor(providerId || 'real');
    const lease = leases.get(tabId);
    if (!lease || lease.sessionId !== sessionId) return { ok: false, code: 'NOT_LEASE_HOLDER' };
    leases.delete(tabId);
    const session = this.sessions.get(sessionId);
    if (session && (session.providerId || 'real') === (lease.providerId || providerId || 'real')) this.forgetTab(session, tabId);
    this.onLeaseReleased?.({ tabId, ...lease }, reason);
    this.touchRecordingIsolation(lease.providerId || providerId || 'real');
    return { ok: true, released: true, tabId, providerId: lease.providerId || providerId || 'real' };
  }

  adminReleaseSessionLeases(sessionId, reason) {
    const released = [];
    for (const ownership of this.ownership.values()) for (const [tabId, lease] of [...ownership.leases.entries()]) {
      if (lease.sessionId !== sessionId) continue;
      const result = this.adminReleaseLease(lease.providerId || 'real', tabId, sessionId, reason);
      if (result.released) released.push(result);
    }
    return released;
  }

  noteLeasePage(providerId, tabId, page) {
    if (!page || typeof page !== 'object' || !Number.isInteger(tabId)) return;
    const lease = this.leasesFor(providerId || 'real').get(tabId);
    if (!lease) return;
    const title = cleanText(page.title, 120);
    const raw = typeof page.origin === 'string' && page.origin ? page.origin : page.url;
    let origin;
    if (typeof raw === 'string') {
      try {
        const url = new URL(raw);
        if (url.protocol === 'http:' || url.protocol === 'https:') origin = url.origin;
      } catch { /* keep the previous origin */ }
    }
    if (title) lease.title = title;
    if (origin) lease.origin = origin;
  }

  sessionInFlight(sessionId) {
    return this.sitePlugins?.sessionBusy?.(sessionId) === true || this.automation?.sessionBusy?.(sessionId) === true;
  }

  listSessionsForAdmin() {
    const sessions = [];
    for (const session of this.sessions.values()) {
      const tabs = [];
      for (const [providerId, ownership] of this.ownership) for (const [tabId, lease] of ownership.leases) {
        if (lease.sessionId !== session.sessionId) continue;
        const tab = { tabId, providerId: lease.providerId || providerId };
        if (lease.title) tab.title = lease.title;
        if (lease.origin) tab.origin = lease.origin;
        tabs.push(tab);
      }
      const detached = session.state !== 'attached';
      sessions.push({
        sessionId: session.sessionId,
        label: session.config?.label || null,
        clientInfo: session.clientInfo || {},
        providerId: session.providerId,
        state: detached ? 'detached' : 'connected',
        ...(detached ? { resumeExpiresAt: session.resumeDeadline } : {}),
        lastActivityAt: session.lastActivityAt ?? session.createdAt,
        createdAt: session.createdAt,
        tabs,
        inFlight: this.sessionInFlight(session.sessionId)
      });
    }
    return sessions;
  }

  endSessionByUser(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return { ok: false, code: 'SESSION_NOT_FOUND' };
    this.rememberEndedByUser(session);
    const socket = session.state === 'attached' ? session.socket : null;
    if (socket?.readyState === 1) {
      try { socket.send(JSON.stringify({ type: 'SESSION_ENDED', sessionId, reason: 'ended_by_user' })); } catch { /* close still removes it */ }
    }
    this.sitePlugins?.interruptSession?.(sessionId);
    this.automation?.interruptSession?.(sessionId);
    this.adminReleaseSessionLeases(sessionId, 'ended by user');
    // Remove before close so the socket's detach path cannot reopen the grace window.
    this.removeSession(sessionId, 'ended by user');
    if (socket) try { socket.close(4000, 'ended by user'); } catch {}
    return { ok: true, sessionId };
  }

  stopSessionWork(sessionId) {
    this.sitePlugins?.interruptSession?.(sessionId);
    this.automation?.interruptSession?.(sessionId);
  }

  refreshLeaseForSession(sessionId, tabId) {
    const existing = this.sessionLeases(sessionId).get(tabId);
    if (!existing || existing.sessionId !== sessionId || existing.draining) return;
    // Preserve the caller's explicit TTL choice (a 30s lease stays a 30s
    // lease across refreshes; only the clock restarts).
    const session = this.sessions.get(sessionId);
    existing.expiresAt = Math.max(Date.now() + (existing.ttlMs || DEFAULT_LEASE_TTL_MS), session?.state === 'detached' ? session.resumeDeadline : 0);
    this.touchRecordingIsolation(existing.providerId);
  }

  // True when any live (unexpired) lease is held by a different session —
  // the signal that active-tab fallback is no longer safe to use.
  hasForeignLeases(sessionId) {
    const now = Date.now();
    for (const lease of this.sessionLeases(sessionId).values()) {
      if (lease.sessionId !== sessionId && lease.expiresAt > now) return true;
    }
    return false;
  }

  sweepExpiredLeases() {
    const now = Date.now();
    for (const [id, execution] of this.executionDeadlines) if (execution.deadline <= now) this.executionDeadlines.delete(id);
    for (const ownership of this.ownership.values()) for (const [tabId, lease] of [...ownership.leases.entries()]) {
      if (lease.expiresAt <= now) {
        this.retireLease(lease.providerId || 'real', tabId, 'lease expired');
        this.touchRecordingIsolation(lease.providerId);
      }
    }
  }

  normalizeLane(value) {
    return normalizeLane(value);
  }

  // Default-lane binding stays on session.boundTabId so single-agent callers
  // and older tests keep working. Named lanes live only on session.lanes.
  // A lane's default is the last tab THAT LANE created, or the tab it last
  // bound with lease_tab / use_tab. An ordinary explicit tabId does not move it.
  laneRecord(session, name) {
    if (!session.lanes) session.lanes = new Map();
    let rec = session.lanes.get(name);
    if (!rec) {
      rec = {
        name,
        boundTabId: name === '' ? (session.boundTabId ?? null) : null,
        boundReason: name === '' ? (session.boundReason ?? null) : null
      };
      session.lanes.set(name, rec);
    }
    if (name === '' && session.boundTabId !== rec.boundTabId) {
      rec.boundTabId = session.boundTabId ?? null;
      rec.boundReason = session.boundReason ?? null;
    }
    return rec;
  }

  setLaneDefault(session, name, tabId, reason) {
    const rec = this.laneRecord(session, name);
    rec.boundTabId = tabId ?? null;
    rec.boundReason = tabId == null ? null : (reason || null);
    if (name === '') {
      session.boundTabId = tabId ?? null;
      session.boundReason = tabId == null ? null : (reason || null);
    }
  }

  forgetTab(session, tabId) {
    if (!session) return;
    if (session.lanes) {
      for (const rec of session.lanes.values()) {
        if (rec.boundTabId === tabId) {
          rec.boundTabId = null;
          rec.boundReason = null;
        }
      }
    }
    if (session.boundTabId === tabId) {
      session.boundTabId = null;
      session.boundReason = null;
      const def = session.lanes?.get('');
      if (def) {
        def.boundTabId = null;
        def.boundReason = null;
      }
    }
    session.delegatedTabIds?.delete(tabId);
  }

  clearLaneState(session) {
    if (!session) return;
    session.lanes = new Map();
    session.boundTabId = null;
    session.boundReason = null;
    delete session.delegatedFrom;
    delete session.delegatedLane;
    delete session.delegatedTabIds;
  }

  liveLaneTabs(session, lane) {
    const now = Date.now();
    const tabs = [];
    for (const [tabId, lease] of this.leasesFor(session.providerId)) {
      if (lease.sessionId !== session.sessionId || lease.expiresAt <= now || lease.draining) continue;
      if ((lease.lane || '') !== lane) continue;
      tabs.push({
        tabId,
        origin: typeof lease.origin === 'string' ? lease.origin : null,
        title: typeof lease.title === 'string' ? lease.title.slice(0, 80) : null
      });
    }
    tabs.sort((a, b) => a.tabId - b.tabId);
    return tabs;
  }

  lanesHoldingTabs(session) {
    const names = new Set();
    const now = Date.now();
    for (const lease of this.leasesFor(session.providerId).values()) {
      if (lease.sessionId !== session.sessionId || lease.expiresAt <= now || lease.draining) continue;
      names.add(lease.lane || '');
    }
    return names;
  }

  // { id, draining } for the lane's default. A dead lease clears the default
  // and does not promote another held tab into it. A draining lease stays
  // the default so the caller can refuse instead of adopting a new tab.
  laneDefaultState(session, lane, { peek = false } = {}) {
    const rec = this.laneRecord(session, lane);
    const id = lane === '' ? session.boundTabId : rec.boundTabId;
    if (!Number.isInteger(id) || id <= 0) return { id: null, draining: false };
    const lease = this.leasesFor(session.providerId).get(id);
    const now = Date.now();
    const ours = lease && lease.sessionId === session.sessionId && (lease.lane || '') === lane;
    if (ours && lease.draining && lease.expiresAt > now) return { id, draining: true };
    if (!ours || lease.expiresAt <= now) {
      // Status reads must not mutate lane state (idle retirement keys off it).
      if (peek) return { id: null, draining: false };
      if (rec.boundTabId === id) {
        rec.boundTabId = null;
        rec.boundReason = null;
      }
      if (lane === '' && session.boundTabId === id) {
        session.boundTabId = null;
        session.boundReason = null;
      }
      return { id: null, draining: false };
    }
    return { id, draining: false };
  }

  liveDefault(session, lane) {
    const state = this.laneDefaultState(session, lane);
    return state.draining ? null : state.id;
  }

  tabAmbiguous(session, lane, held) {
    const tabs = held.map((tab) => ({
      tabId: this.tabHandle(session, tab.tabId),
      origin: tab.origin,
      title: tab.title
    }));
    const where = lanePhrase(lane);
    const multiLane = lane === '' && this.lanesHoldingTabs(session).size >= 2;
    const reason = multiLane
      ? 'This session holds tabs in more than one lane. Pass tabId or lane; the default lane will not guess.'
      : held.length > 1
        ? `${where} holds ${held.length} tabs and has no default. Pass tabId or lane.`
        : `${where} has no tab to run on while this session holds tabs in another lane. Pass tabId or lane, or create_tab with this lane.`;
    return {
      code: 'TAB_AMBIGUOUS',
      reason,
      lane,
      tabs,
      recoveryHint: 'Pass an explicit tabId, or pass lane to select an agent lane. create_tab with { lane } opens a tab in that lane and becomes its default. use_tab or lease_tab sets the default without guessing.'
    };
  }

  laneStatus(session) {
    const names = new Set(['']);
    if (session.lanes) for (const name of session.lanes.keys()) names.add(name);
    for (const name of this.lanesHoldingTabs(session)) names.add(name);
    const lanes = [];
    for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
      const held = this.liveLaneTabs(session, name);
      const state = this.laneDefaultState(session, name, { peek: true });
      const defaultId = state.id;
      if (name !== '' && !held.length && !Number.isInteger(defaultId)) continue;
      lanes.push({
        lane: name,
        defaultTabId: Number.isInteger(defaultId) ? this.tabHandle(session, defaultId) : null,
        tabs: held.map((tab) => ({
          tabId: this.tabHandle(session, tab.tabId),
          origin: tab.origin,
          title: tab.title,
          default: tab.tabId === defaultId
        }))
      });
    }
    return lanes;
  }

  useTab(session, tabId, lane) {
    const lease = this.leasesFor(session.providerId).get(tabId);
    const now = Date.now();
    const live = lease && lease.sessionId === session.sessionId && lease.expiresAt > now && !lease.draining;
    if (!live) {
      return { ok: false, code: 'SESSION_TAB_MISMATCH', reason: `tab ${this.tabHandle(session, tabId)} is not leased to this session`, requestedTabId: tabId };
    }
    const owningLane = lease.lane || '';
    if (owningLane !== lane) {
      return {
        ok: false,
        code: 'LANE_TAB_MISMATCH',
        reason: `that tab is held by ${lanePhrase(owningLane)}`,
        owningLane,
        requestedLane: lane
      };
    }
    this.setLaneDefault(session, lane, tabId, 'use_tab');
    this.refreshLeaseForSession(session.sessionId, tabId);
    return { ok: true, tabId, lane };
  }

  delegatedTab(session, requestedTabId) {
    if (!session.delegatedTabIds?.has(requestedTabId) || !session.delegatedFrom) return false;
    const owner = this.sessions.get(session.delegatedFrom);
    if (!owner) return false;
    const lease = this.leasesFor(owner.providerId).get(requestedTabId);
    const now = Date.now();
    if (!lease || lease.sessionId !== session.delegatedFrom || lease.expiresAt <= now || lease.draining) return false;
    if ((lease.lane || '') !== (session.delegatedLane || '')) return false;
    this.refreshLeaseForSession(session.delegatedFrom, requestedTabId);
    return true;
  }

  resolveExplicitTabId(session, requestedTabId, laneName = '') {
    let lane = '';
    try { lane = normalizeLane(laneName); }
    catch (error) { return { error: { code: error.code, reason: error.message, lane: '' } }; }
    const bound = this.laneDefaultState(session, lane);
    if (bound.draining && (!requestedTabId || requestedTabId === bound.id)) {
      return { error: { code: 'TAB_LEASE_DRAINING', reason: 'Tab is excluded until outstanding execution deadlines expire.', lane }, lane };
    }
    if (Number.isInteger(requestedTabId) && requestedTabId > 0) {
      if (this.delegatedTab(session, requestedTabId)) return { tabId: requestedTabId, lane };
      const requestedLease = this.leasesFor(session.providerId).get(requestedTabId);
      const now = Date.now();
      const live = requestedLease && requestedLease.expiresAt > now && !requestedLease.draining;
      if (!live || requestedLease.sessionId !== session.sessionId) {
        const draining = this.realExecutionDraining(session.sessionId);
        if (draining) return { error: { ...draining, lane }, lane };
      }
      const owned = live && requestedLease.sessionId === session.sessionId;
      if (owned) {
        const owningLane = requestedLease.lane || '';
        if (owningLane !== lane) {
          return {
            error: {
              code: 'LANE_TAB_MISMATCH',
              reason: `that tab is held by ${lanePhrase(owningLane)}`,
              owningLane,
              requestedLane: lane,
              recoveryHint: 'Pass the owning lane, or use a tab this lane holds. This refusal includes no page content.'
            },
            lane
          };
        }
        // Already ours. Route here and leave the untargeted default alone.
        this.refreshLeaseForSession(session.sessionId, requestedTabId);
        return { tabId: requestedTabId, lane };
      }
      const defaultId = bound.draining ? null : bound.id;
      const foreign = live && requestedLease.sessionId !== session.sessionId;
      // A lane that already has a default may not adopt an unleased id from
      // an ordinary command. lease_tab / use_tab / create_tab do that.
      if (defaultId && defaultId !== requestedTabId && !foreign) {
        return {
          error: {
            code: 'SESSION_TAB_MISMATCH',
            reason: `session is bound to tab ${this.tabHandle(session, defaultId)}; requested tab ${this.tabHandle(session, requestedTabId)} is not leased to this session`,
            boundTabId: defaultId,
            requestedTabId,
            lane,
            recoveryHint: 'Retry with the bound tabId, or call lease_tab explicitly before switching to a different existing tab.'
          },
          lane
        };
      }
      const attempt = this.leaseTab({ tabId: requestedTabId, sessionId: session.sessionId, lane });
      if (!attempt.ok) return { error: { ...attempt, lane }, lane };
      // First bind for this lane. Later explicit ids do not move it (above).
      this.setLaneDefault(session, lane, requestedTabId, 'explicit tabId on command');
      return { tabId: requestedTabId, lane };
    }
    const holders = this.lanesHoldingTabs(session);
    const held = this.liveLaneTabs(session, lane);
    // No silent guessing across agents. The default lane refuses even when it
    // still has its own default, once another lane of this session holds a tab.
    if (lane === '' && holders.size >= 2) return { error: this.tabAmbiguous(session, lane, held), lane };
    if (held.length === 0 && holders.size > 0) return { error: this.tabAmbiguous(session, lane, held), lane };
    const defaultId = bound.draining ? null : bound.id;
    if (defaultId) {
      this.refreshLeaseForSession(session.sessionId, defaultId);
      return { tabId: defaultId, lane };
    }
    // Exactly one held tab and no default: use it, but do not crown it.
    if (held.length === 1) {
      this.refreshLeaseForSession(session.sessionId, held[0].tabId);
      return { tabId: held[0].tabId, lane };
    }
    if (held.length > 1) return { error: this.tabAmbiguous(session, lane, held), lane };
    const draining = this.realExecutionDraining(session.sessionId);
    if (draining) return { error: { ...draining, lane }, lane };
    // A delegated automation session borrows its caller's tabs. With nothing of
    // its own it must never fall back to whatever tab is in the foreground.
    if (session.delegatedFrom && session.delegatedTabIds?.size) {
      return { error: { code: 'EXPLICIT_TAB_REQUIRED', reason: 'Delegated automation sessions must pass an explicit tabId.', lane }, lane };
    }
    return { tabId: null, lane };
  }

  // Active-tab fallback only. Explicit commands must not retarget the lane
  // default, and a resolved tab leased to someone else (or another lane) is
  // left where it is.
  noteResolvedTab(session, tabId, source, laneName = '', { bindDefault = false } = {}) {
    if (!session) return;
    let lane = '';
    try { lane = normalizeLane(laneName); } catch { return; }
    if (!Number.isInteger(tabId) || tabId <= 0) return;
    const existing = this.leasesFor(session.providerId).get(tabId);
    const now = Date.now();
    const liveForeign = existing && existing.expiresAt > now && existing.sessionId !== session.sessionId;
    if (liveForeign) return;
    const liveOwn = existing && existing.expiresAt > now && existing.sessionId === session.sessionId;
    if (liveOwn && (existing.lane || '') !== lane) return;
    if (!bindDefault) {
      if (liveOwn) this.refreshLeaseForSession(session.sessionId, tabId);
      return;
    }
    const lease = this.leaseTab({ tabId, sessionId: session.sessionId, lane });
    if (lease.ok && !this.laneDefaultState(session, lane).id) {
      this.setLaneDefault(session, lane, tabId, source || 'active-tab resolution');
    }
  }

  /* --------------------------------- Pending ----------------------------- */

  registerPending({ sessionId, sessionRequestId, tool, intendedTabId, timeoutMs, resolve, reject, providerId = this.sessions.get(sessionId)?.providerId || 'real', connectionGeneration = this.providers.get(providerId)?.connectionGeneration, bindingRevision = this.sessions.get(sessionId)?.bindingRevision, executionContextId = this.sessions.get(sessionId)?.executionContextId, targetless = false }) {
    const brokerRequestId = `r-${crypto.randomBytes(6).toString('hex')}`;
    const timeout = setTimeout(() => {
      this.pendingRequests.delete(brokerRequestId);
      this.touchRecordingIsolation(providerId);
      reject({
        code: 'COMMAND_TIMEOUT',
        message: `Action ${tool} timed out after ${Math.round(timeoutMs / 1000)}s.`
      });
    }, timeoutMs);
    this.pendingRequests.set(brokerRequestId, {
      sessionId,
      sessionRequestId,
      providerId, connectionGeneration, bindingRevision,
      executionContextId,
      tool,
      intendedTabId,
      timeout,
      deadline: Date.now() + timeoutMs,
      resolve,
      reject
    });
    if (providerId === 'real') {
      this.executionDeadlines.set(brokerRequestId, { sessionId, providerId, connectionGeneration, intendedTabId, targetless: targetless === true, deadline: this.pendingRequests.get(brokerRequestId).deadline });
    }
    this.touchRecordingIsolation(providerId);
    return brokerRequestId;
  }

  resolvePending(brokerRequestId, payload) {
    const pending = this.pendingRequests.get(brokerRequestId);
    if (!pending) return false;
    clearTimeout(pending.timeout);
    this.pendingRequests.delete(brokerRequestId);
    this.touchRecordingIsolation(pending.providerId);
    this.executionDeadlines.delete(brokerRequestId);
    pending.resolve(payload);
    return true;
  }

  failPendingForSession(sessionId, reason) {
    for (const [id, pending] of [...this.pendingRequests.entries()]) {
      if (pending.sessionId === sessionId) {
        clearTimeout(pending.timeout);
        this.pendingRequests.delete(id);
        this.touchRecordingIsolation(pending.providerId);
        pending.reject({ code: 'SESSION_TERMINATED', message: reason });
      }
    }
  }

  failAllPending(message, code = 'EXTENSION_DISCONNECTED') {
    for (const [id, pending] of [...this.pendingRequests.entries()]) {
      clearTimeout(pending.timeout);
      this.pendingRequests.delete(id);
      this.touchRecordingIsolation(pending.providerId);
      pending.reject({ code, message });
    }
  }

  /* --------------------------------- Status ------------------------------ */

  getExtensionStatusPayload() {
    const state = this.getExtensionState();
    return {
      connectionState: state,
      connected: state === 'RUNNING',
      lastSeenAt: this.extensionLastHeartbeatAt,
      lastHeartbeatAt: this.extensionLastHeartbeatAt,
      heartbeatAgeMs: this.extensionHeartbeatAgeMs(),
      heartbeatTimeoutMs: EXTENSION_HEARTBEAT_TIMEOUT_MS,
      disconnectedAt: this.extensionDisconnectedAt,
      disconnectReason: this.extensionDisconnectReason,
      recoveryHint: state === 'RUNNING' ? null : this.extensionRecoveryHint(state),
      client: this.extensionMeta,
      status: this.extensionStatus
    };
  }

  getServerStatusPayload() {
    return {
      running: true,
      pid: process.pid,
      startedAt: this.startedAt,
      uptimeMs: Date.now() - this.startedAt,
      version: this.version,
      extensionEndpoint: `ws://${this.host}:${this.extensionPort}`,
      clientEndpoint: `ws://${this.host}:${this.clientPort}`,
      portConfig: {
        host: this.host,
        extensionPort: this.extensionPort,
        clientPort: this.clientPort
      }
    };
  }

  getSessionSummary(s) {
    return {
      sessionId: s.sessionId,
      state: s.state,
      detachedAt: s.detachedAt,
      resumeDeadline: s.resumeDeadline,
      outbox: { entries: s.outbox.size, bytes: s.outboxBytes, dropped: s.outboxDropped },
      providerId: s.providerId,
      browserSelector: s.browserSelector,
      bindingRevision: s.bindingRevision,
      lifecycle: s.lifecycle,
      capabilities: this.effectiveCapabilities(s),
      executionContextId: s.executionContextId,
      clientInfo: s.clientInfo || null,
      label: s.config?.label || null,
      purpose: s.config?.purpose || null,
      agentId: s.config?.agentId || null,
      config: s.config || {},
      createdAt: s.createdAt,
      lastHeartbeatAt: s.lastHeartbeatAt,
      heartbeatAgeMs: Date.now() - s.lastHeartbeatAt,
      lastActivityAt: s.lastActivityAt ?? s.createdAt,
      idleAgeMs: Date.now() - (s.lastActivityAt ?? s.createdAt),
      idleTimeoutMs: this.sessionIdleTimeout(s),
      boundTabId: s.boundTabId,
      boundReason: s.boundReason
    };
  }

  getSessionSummaries(providerId = 'real') {
    return [...this.sessions.values()].filter(s => s.providerId === providerId).map((s) => this.getSessionSummary(s));
  }

  getLeaseSummaries(providerId = 'real') {
    return [...this.leasesFor(providerId).entries()].filter(([, lease]) => providerId === 'real' || lease.connectionGeneration === this.providers.get(providerId)?.connectionGeneration).map(([tabId, lease]) => ({
      tabId,
      sessionId: lease.sessionId,
      leasedAt: lease.leasedAt,
      expiresAt: lease.expiresAt,
      ttlMs: lease.ttlMs,
      draining: lease.draining === true || undefined,
      recordingProtectionCandidate: lease.recordingProtectionCandidate === true || undefined,
      explicit: lease.explicit
    }));
  }

  // A snapshot is sent both with every command and with broker STATUS.  It is
  // deliberately derived from the same maps that decide lease conflicts, so
  // recording cannot race a slower status poll.  Only tabs already selected
  // by an agent command are in `inFlightTabs`; CREATE_TAB has no tab id yet,
  // so its reservation is explicit and lets the extension fail closed while
  // its onCreated callback runs.
  getRecordingIsolationSnapshot() {
    const now = Date.now();
    const leasedTabs = this.getLeaseSummaries()
      .filter((lease) => lease.expiresAt > now)
      .map((lease) => {
        const session = this.sessions.get(lease.sessionId);
        return {
          tabId: lease.tabId,
          sessionId: lease.sessionId,
          label: session?.config?.label || undefined,
          agentId: session?.config?.agentId || undefined,
          tabGroups: session?.config?.tabGroups === true || undefined,
          expiresAt: lease.expiresAt,
          explicit: lease.explicit === true || undefined,
          // Absent lane is the default lane. The extension groups on this.
          ...(this.leasesFor('real').get(lease.tabId)?.lane ? { lane: this.leasesFor('real').get(lease.tabId).lane } : {})
        };
      });
    const inFlightTabs = [];
    let pendingAgentCreates = 0;
    for (const pending of this.pendingRequests.values()) {
      if (pending.providerId !== 'real') continue;
      const pendingAction = String(pending.tool || '').toLowerCase();
      if (pending.sessionId && (pendingAction === 'create_tab' || pendingAction === 'create_tab_and_wait' || pendingAction === 'create_tab_and_wait_for_load')) pendingAgentCreates += 1;
      if (!Number.isInteger(pending.intendedTabId) || pending.intendedTabId <= 0) continue;
      const session = this.sessions.get(pending.sessionId);
      inFlightTabs.push({
        tabId: pending.intendedTabId,
        sessionId: pending.sessionId || undefined,
        label: session?.config?.label || undefined,
        agentId: session?.config?.agentId || undefined,
        action: pending.tool || undefined,
        deadline: pending.deadline || undefined
      });
    }
    return {
      epoch: this.recordingIsolationEpoch,
      revision: this.recordingIsolationRevision,
      issuedAt: now,
      ownershipKnown: true,
      leasedTabs,
      inFlightTabs,
      pendingAgentCreates: pendingAgentCreates || undefined
    };
  }

  // The extension reports durable human recording reservations in its
  // authenticated heartbeat.  They are intentionally independent from a
  // lease: a late lease must not turn a protected human tab into an agent tab.
  recordedTabReservations() {
    if (!this.isExtensionHeartbeatFresh()) return [];
    const ids = this.extensionStatus?.recordingReservation?.includedTabIds;
    return Array.isArray(ids) ? ids.filter((id) => Number.isInteger(id) && id > 0) : [];
  }

  isRecordedTabReserved(tabId) {
    return this.recordedTabReservations().includes(tabId);
  }

  // Viewport emulations currently HELD by the extension (set_viewport_emulation).
  // The extension is the owner; this is the last state it reported. Promoted to
  // a top-level status field because an emulated tab is a visible change to the
  // user's own browser and must never be something an agent has to dig for.
  getViewportEmulations() {
    const list = this.extensionStatus?.viewportEmulations;
    return Array.isArray(list) ? list : [];
  }

  // Held media emulations (set_media_emulation): prefers-color-scheme,
  // forced-colors, print, and friends. Same ownership model as viewport holds.
  getMediaEmulations() {
    const list = this.extensionStatus?.mediaEmulations;
    return Array.isArray(list) ? list : [];
  }

  getEnvironmentEmulations() {
    const list = this.extensionStatus?.environmentEmulations;
    return Array.isArray(list) ? list : [];
  }

  getNetworkEmulations() {
    const list = this.extensionStatus?.networkEmulations;
    return Array.isArray(list) ? list : [];
  }

  getProviderDirectory() {
    return [...this.providers.values()].map(p => ({ id: p.id, type: p.type, mode: p.executionMode, health: this.isProviderHealthy(p.id) ? 'RUNNING' : 'DISCONNECTED', capabilities: { supportedTools: p.capabilities?.supportedTools || [], capabilityTiers: p.capabilities?.capabilityTiers || {} }, capabilityRevision: p.capabilityRevision }));
  }

  getBridgeStatus(session = null, providerId = session?.providerId || 'real') {
    const provider = this.providers.get(providerId);
    const own = list => session && providerId !== 'real' ? list.filter(item => item.sessionId === session.sessionId) : list;
    const generationMatches = !session || providerId === 'real' || (session.lifecycle === 'ready' && session.connectionGeneration === provider?.connectionGeneration);
    const leases = generationMatches ? own(this.getLeaseSummaries(providerId)) : [];
    const emulations = key => (provider?.status?.[key] || []).filter(item => !session || providerId === 'real' || leases.some(l => l.tabId === item.tabId)).map(item => session ? this.rewriteTabResult(session, item) : item);
    const extension = this.getExtensionStatusPayload();
    // Preserve the real connection projection without leaking real tabs/status to headless clients.
    if (providerId !== 'real') extension.status = null;
    // Normalize dead lane defaults before summaries copy boundTabId.
    const ownLanes = session ? this.laneStatus(session) : undefined;
    const summary = s => {
      const result = this.getSessionSummary(s);
      if (session) result.boundTabId = this.tabHandle(session, result.boundTabId);
      return result;
    };
    return {
      state: this.isProviderHealthy(providerId) ? 'RUNNING' : (providerId === 'real' ? this.getExtensionState() : 'DISCONNECTED'),
      executionProvider: provider?.meta?.provider || null,
      providerId,
      bindingRevision: session?.bindingRevision,
      sitePluginCatalogRevision: this.sitePluginCatalogRevision || 0,
      session: session ? { ...summary(session), lanes: ownLanes } : undefined,
      providers: this.getProviderDirectory(),
      server: this.getServerStatusPayload(),
      extension,
      // Another session's label, purpose, client info and config can name a customer or task. A caller sees
      // its own full summary; other sessions are reduced to what is needed to avoid conflicts.
      sessions: own([...this.sessions.values()].filter(s => s.providerId === providerId)).map(s => {
        const result = summary(s);
        if (!session || s.sessionId === session.sessionId) {
          // Lane titles and origins are the caller's own tabs. Other sessions
          // stay reduced to the 2.55.1 conflict fields.
          if (session && s.sessionId === session.sessionId) result.lanes = ownLanes;
          return result;
        }
        return { sessionId: result.sessionId, state: result.state, providerId: result.providerId, lifecycle: result.lifecycle, lastActivityAt: result.lastActivityAt, boundTabId: result.boundTabId, otherSession: true };
      }),
      leases: session ? leases.map(l => this.rewriteTabResult(session, l)) : leases,
      recordingIsolation: providerId === 'real' ? this.getRecordingIsolationSnapshot() : undefined,
      viewportEmulations: emulations('viewportEmulations'),
      mediaEmulations: emulations('mediaEmulations'),
      environmentEmulations: emulations('environmentEmulations'),
      networkEmulations: emulations('networkEmulations'),
      flows: this.flowStore ? { edition: this.flowStore.edition } : null
    };
  }

}

export const CONSTANTS = {
  SESSION_IDLE_TIMEOUT_MS,
  SESSION_IDLE_BOUND_TIMEOUT_MS,
  SESSION_RESUME_GRACE_MS,
  SESSION_OUTBOX_MAX_ENTRIES,
  SESSION_OUTBOX_MAX_BYTES,
  PROVIDER_RECONNECT_GRACE_MS,
  SWEEP_INTERVAL_MS,
  EXTENSION_HEARTBEAT_TIMEOUT_MS,
  SESSION_HEARTBEAT_TIMEOUT_MS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_LEASE_TTL_MS,
  MIN_LEASE_TTL_MS,
  MAX_LEASE_TTL_MS
};
