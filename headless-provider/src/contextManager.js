import { SessionDiagnostics } from './diagnostics.js';
import { engineCapabilities } from './browserPool.js';
import { randomUUID } from 'node:crypto';
import { CredentialStores, validateStoreName } from '../../broker/src/credentialStores.js';

export class SessionContextManager {
  constructor(browser, { contextOptions = {}, explicitLifecycle = false, capabilities = {}, onContextLost = () => {}, stores = new CredentialStores() } = {}) {
    this.stores = stores;
    this.browser = browser;
    this.explicitLifecycle = explicitLifecycle;
    this.capabilities = capabilities;
    this.onContextLost = onContextLost;
    this.lifecycleQueue = Promise.resolve();
    this.contextOptions = contextOptions;
    this.sessions = new Map();
    this.pages = new Map();
    this.pageIds = new WeakMap();
    this.nextTabId = 1;
  }

  serialize(operation) {
    const work = this.lifecycleQueue.then(operation);
    this.lifecycleQueue = work.catch(() => {});
    return work;
  }

  openSession(ownerSessionId, executionContextId = `ctx-${randomUUID()}`, contextConfig = {}) {
    return this.serialize(async () => {
      if (!ownerSessionId || !executionContextId) throw { code: 'SESSION_REQUIRED', message: 'Session and context identity required.' };
      if (Object.keys(contextConfig).some(key => !['engine', 'proxy', 'profile', 'storageState'].includes(key))) throw { code: 'INVALID_ARGS', message: 'Unsupported context configuration.' };
      if (contextConfig.profile && contextConfig.storageState) throw { code: 'INVALID_ARGS', message: 'profile and storageState are mutually exclusive.' };
      for (const key of ['profile', 'storageState']) if (contextConfig[key] != null) validateStoreName(contextConfig[key]);
      const existing = this.sessions.get(executionContextId);
      if (existing && existing.ownerSessionId !== ownerSessionId) throw { code: 'CONTEXT_LOST', message: 'Context belongs to another session.' };
      const session = existing || await this.createSession(executionContextId, contextConfig);
      session.ownerSessionId = ownerSessionId;
      session.executionContextId = executionContextId;
      session.preparationExpiresAt ??= Date.now() + 60_000;
      return { success: true, executionContextId, capabilities: engineCapabilities(this.capabilities, session.engine) };
    });
  }

  closeContext(ownerSessionId, executionContextId) {
    return this.serialize(async () => {
      const session = this.sessions.get(executionContextId);
      if (session && session.ownerSessionId !== ownerSessionId) throw { code: 'CONTEXT_LOST', message: 'Context belongs to another session.' };
      await this.closeSession(executionContextId);
      return { success: true, executionContextId };
    });
  }

  async ensureSession(sessionId) {
    if (this.explicitLifecycle) {
      const session = this.sessions.get(sessionId);
      if (!session) throw { code: 'CONTEXT_LOST', message: 'Context was lost; explicitly reset the session.' };
      return session;
    }
    return this.serialize(() => this.createSession(sessionId));
  }

  async createSession(sessionId, config = {}) {
    if (!sessionId) throw new Error('sessionId is required');
    let session = this.sessions.get(sessionId);
    if (session) return session;
    const engine = config.engine || 'chromium';
    // Validate imports before obtaining (and possibly launching) a browser.
    const storageState = config.storageState ? this.stores.readState(config.storageState) : undefined;
    const options = {
      acceptDownloads: false, serviceWorkers: 'block', viewport: { width: 1280, height: 720 },
      ...this.contextOptions, ...(config.proxy ? { proxy: config.proxy } : {}), ...(storageState ? { storageState } : {}),
    };
    let profileLease;
    if (config.profile) {
      // Executable discovery cannot start a process; failures here need no lock.
      this.browser.specification(engine);
      profileLease = this.stores.acquireProfile(config.profile, engine, engine);
    }
    let context;
    try {
      if (profileLease) context = await this.browser.launchPersistent(engine, profileLease.userDataDir, options);
      else {
        const browser = this.browser.get ? await this.browser.get(engine) : this.browser;
        context = await browser.newContext(options);
      }
    } catch (error) {
      if (error.code === 'ENGINE_NOT_INSTALLED' || error.code === 'ENGINE_LAUNCH_FAILED') throw error;
      throw { code: 'CONTEXT_CREATE_FAILED', message: 'Could not create browser context; check engine and proxy configuration.' };
    }
    session = { sessionId, context, engine, profileLease, secretValues: [config.proxy?.username, config.proxy?.password].filter(Boolean), tabIds: new Set(), activeTabId: null };
    session.diagnostics = new SessionDiagnostics({ secrets: session.secretValues });
    this.sessions.set(sessionId, session);
    context.on?.('close', () => {
      if (this.sessions.get(sessionId) !== session || session.closing) return;
      session.diagnostics.close();
      this.sessions.delete(sessionId);
      for (const tabId of session.tabIds) this.pages.delete(tabId);
      // An unsolicited context event alone does not prove process shutdown.
      // Keep the lock; explicit successful close is the release authority.
      this.onContextLost(session.executionContextId);
    });
    context.on?.('page', (page) => this.registerPage(sessionId, page));
    if (profileLease && typeof context.pages === 'function') for (const page of context.pages()) this.registerPage(sessionId, page);
    return session;
  }

  exportStorageState(sessionId, { name, overwrite = false, includeIndexedDB = false } = {}) {
    return this.serialize(async () => {
      validateStoreName(name);
      if (typeof overwrite !== 'boolean' || typeof includeIndexedDB !== 'boolean') throw { code: 'INVALID_ARGS', message: 'Snapshot options must be boolean.' };
      const session = this.sessions.get(sessionId);
      if (!session) throw { code: 'CONTEXT_LOST', message: 'Context is unavailable.' };
      let state;
      try { state = await session.context.storageState({ indexedDB: includeIndexedDB }); }
      catch { throw { code: 'STORAGE_STATE_EXPORT_FAILED', message: 'Could not export headless login state.' }; }
      return { success: true, ...this.stores.writeState(name, state, { overwrite, includeIndexedDB }) };
    });
  }

  registerPage(sessionId, page) {
    const existing = this.pageIds.get(page);
    if (existing) return existing;
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    const tabId = this.nextTabId++;
    this.pageIds.set(page, tabId);
    this.pages.set(tabId, { sessionId, page });
    session.tabIds.add(tabId);
    session.activeTabId = tabId;
    session.diagnostics.attach(tabId, page);
    page.on?.('close', () => this.forgetPage(tabId));
    return tabId;
  }

  forgetPage(tabId) {
    const record = this.pages.get(tabId);
    if (!record) return;
    this.pages.delete(tabId);
    const session = this.sessions.get(record.sessionId);
    session?.diagnostics.detach(tabId);
    session?.tabIds.delete(tabId);
    if (session?.activeTabId === tabId) session.activeTabId = [...session.tabIds].at(-1) || null;
  }

  async createTab(sessionId, url, { timeoutMs = 15_000 } = {}) {
    const session = await this.ensureSession(sessionId);
    const page = await session.context.newPage();
    const tabId = this.registerPage(sessionId, page);
    if (url && url !== 'about:blank') {
      const result = await session.diagnostics.guard(tabId, () => page.goto(url, { waitUntil: 'load', timeout: timeoutMs }));
      if (result?.success === false) throw { ...result, tabId };
    }
    return { tabId, page };
  }

  resolvePage(sessionId, tabId) {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const resolvedId = Number.isInteger(tabId) ? tabId : session.activeTabId;
    const record = this.pages.get(resolvedId);
    if (!record || record.sessionId !== sessionId) return null;
    session.activeTabId = resolvedId;
    return { tabId: resolvedId, page: record.page };
  }

  async listTabs(sessionId) {
    const session = await this.ensureSession(sessionId);
    const tabs = [];
    for (const tabId of session.tabIds) {
      const record = this.pages.get(tabId);
      if (!record) continue;
      tabs.push({
        id: tabId,
        tabId,
        active: tabId === session.activeTabId,
        url: record.page.url(),
        title: session.diagnostics.dialogFailure(tabId) ? '' : String(await session.diagnostics.guard(tabId, () => record.page.title()).then(result => typeof result === 'string' ? result : '')),
      });
    }
    return tabs;
  }

  activate(sessionId, tabId) {
    const resolved = this.resolvePage(sessionId, tabId);
    return resolved ? { ...resolved, active: true } : null;
  }

  async closeTab(sessionId, tabId) {
    const resolved = this.resolvePage(sessionId, tabId);
    if (!resolved) return false;
    await resolved.page.close();
    this.forgetPage(resolved.tabId);
    return true;
  }

  async closeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.closeRequested = true;
    session.closing = true;
    try { await session.context.close(); }
    catch { session.closing = false; throw { code: 'CONTEXT_CLOSE_FAILED', message: 'Browser shutdown has not been proven; profile lock is retained.' }; }
    // Playwright's persistent-context close resolves after closing its browser.
    // Never release on a timeout, disconnect notification, or rejected close.
    session.profileLease?.release();
    session.diagnostics.close();
    this.sessions.delete(sessionId);
    for (const tabId of session.tabIds) this.pages.delete(tabId);
    return true;
  }

  reconcileSessions(activeSessions) {
    // Queue at message receipt. An explicit context is eligible for pruning
    // only after a committed STATUS acknowledged that exact context identity.
    return this.serialize(async () => {
      const owners = new Set(activeSessions.map(s => typeof s === 'string' ? s : s.sessionId));
      const contexts = new Set(activeSessions.map(s => s.executionContextId).filter(Boolean));
      for (const [key, session] of this.sessions) {
        if (session.closeRequested) { await this.closeSession(key); continue; }
        if (session.executionContextId) {
          if (contexts.has(session.executionContextId)) session.acknowledged = true;
          else if (session.acknowledged || Date.now() >= session.preparationExpiresAt) await this.closeSession(key);
        } else if (!owners.has(key)) await this.closeSession(key);
      }
    });
  }

  async close() {
    await this.serialize(async () => {
      for (const sessionId of [...this.sessions.keys()]) await this.closeSession(sessionId);
    });
  }
}
