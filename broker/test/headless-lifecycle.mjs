import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrokerState } from '../src/state.js';
import { HeadlessSupervisor, MANAGED_PROVIDER_ID } from '../src/headlessSupervisor.js';
import { validateProxy } from '../src/proxy.js';
import { buildBrokerConfig } from '../src/config.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-2b-'));
process.env.BROWSERCTRL_HOME = home;
const { setSecret, resolveProxySecrets, maskResult } = await import('../src/secrets.js');
const { SessionContextManager } = await import('../../headless-provider/src/contextManager.js');
const { HeadlessExecutor } = await import('../../headless-provider/src/executor.js');
const { attachExtensionServer, sendCommandToExtension } = await import('../src/extensionLink.js');
const state = () => new BrokerState({});
const profile = { providerId: MANAGED_PROVIDER_ID, providerType: 'playwright', executionMode: 'headless', protocolVersion: 2,
  features: { sessionLifecycle: true }, engines: { chromium: { installed: true }, firefox: { installed: true } } };
function supervisorFixture({ register = true, ...options } = {}) {
  const broker = state(), children = [], invocations = [];
  const supervisor = new HeadlessSupervisor(broker, { autoStart: true, home, handshake: path.join(home, 'broker.json'), timeoutMs: 60, stopTimeoutMs: 10,
    packageAvailable() {}, spawnChild(...args) {
      invocations.push(args);
      const child = new EventEmitter();
      child.signals = [];
      child.kill = signal => { child.signals.push(signal); child.emit('exit', 0); };
      children.push(child);
      if (register) setTimeout(() => broker.registerProvider({ readyState: 1 }, { provider: profile, managedProviderToken: supervisor.registrationToken }), 1);
      return child;
    }, ...options });
  broker.headlessSupervisor = supervisor;
  broker.contextCommand = async (identity, action, args) => ({ success: true, executionContextId: identity.executionContextId, capabilities: { supportedTools: ['list_tabs'] } });
  return { broker, supervisor, children, invocations };
}
try {
  // OPEN times out, rollback send fails, then context creation finishes late.
  {
    const broker = state();
    const server = new EventEmitter();
    attachExtensionServer(server, broker);
    let finishCreation, failClose = true, closes = 0;
    const context = { on() {}, async close() { closes++; } };
    const manager = new SessionContextManager({ newContext: () => new Promise(resolve => { finishCreation = resolve; }) }, { explicitLifecycle: true });
    const executor = new HeadlessExecutor(manager);
    const provider = broker.registerProvider({ readyState: 1, send(raw) {
      const cmd = JSON.parse(raw);
      if (cmd.type !== 'COMMAND') return;
      if (cmd.action === 'SESSION_CLOSE' && failClose) { failClose = false; throw new Error('one send failure'); }
      void executor.execute(cmd).then(payload => broker.resolvePending(cmd.requestId, payload));
    } }, { provider: { ...profile, providerId: 'late' } });
    const owner = broker.createSession({ config: {}, socket: null });
    const switching = broker.updateSession(owner.sessionId, { config: { browser: 'late' } });
    await new Promise(resolve => setImmediate(resolve));
    const pending = [...broker.pendingRequests.values()].find(p => p.tool === 'SESSION_OPEN');
    const timeout = pending.timeout._onTimeout;
    clearTimeout(pending.timeout); timeout();
    assert.equal((await switching).ok, false);
    finishCreation(context);
    await new Promise(resolve => setImmediate(resolve));
    broker.removeSession(owner.sessionId);
    await manager.reconcileSessions([]);
    assert.equal(closes, 0);
    assert.equal(broker.contextTombstones.size, 1);
    broker.sweepStaleSessions();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closes, 1);
    assert.equal(broker.contextTombstones.size, 0);
    // Lost generations drop retry obligations without sending into replacements.
    broker.closeContext({ sessionId: 'old', executionContextId: 'old-context', providerId: 'late', connectionGeneration: 'old-generation' });
    assert.equal(broker.contextTombstones.size, 0);
    broker.disconnectProvider('late', provider.connectionGeneration, 'test');
    broker.failAllPending('test');
    await manager.close();
  }
  for (const server of ['ftp://proxy:12', 'http://user:password@proxy:12', 'socks5://user@proxy:12', 'http://', 'http://proxy:99999', 'http://proxy/path', 'http://proxy?secret=x', 'http://proxy\\x']) assert.throws(() => validateProxy({ server }), error => error.code === 'INVALID_PROXY');
  assert.throws(() => validateProxy({ server: 'http://proxy', password: 'raw-password' }));
  assert.throws(() => state().createSession({ config: { engine: 'firefox' }, socket: null }), error => error.code === 'INVALID_ARGS');
  const proxy = validateProxy({ server: 'socks5://proxy:1080', usernameSecret: 'proxy-user', passwordSecret: 'proxy-pass', bypass: 'localhost' });
  setSecret('proxy-user', 'password', 'unique-user', ['proxy:proxy:1080']);
  setSecret('proxy-pass', 'password', 'unique-password', ['*', 'https://proxy:1080']);
  assert.throws(() => resolveProxySecrets(proxy), error => error.code === 'SECRET_ORIGIN_MISMATCH');
  setSecret('proxy-pass', 'password', 'unique-password', ['proxy:proxy:1080']);
  const resolved = resolveProxySecrets(proxy);
  assert.equal(resolved.proxy.password, 'unique-password');
  assert.ok(!JSON.stringify(maskResult(resolved)).includes('unique-password'));
  const broker = state(), sent = [];
  broker.registerProvider({ readyState: 1, send: raw => sent.push(JSON.parse(raw)) }, { provider: { ...profile, providerId: 'manual' } });
  const session = broker.createSession({ config: {}, socket: null });
  const opened = [];
  broker.contextCommand = async (identity, action, args) => { if (action === 'SESSION_OPEN') opened.push(args); return { success: true, executionContextId: identity.executionContextId }; };
  assert.equal((await broker.updateSession(session.sessionId, { config: { browser: 'manual', engine: 'firefox', proxy } })).ok, true);
  assert.equal(opened[0].contextConfig.engine, 'firefox');
  assert.deepEqual(opened[0].contextConfig.proxy, proxy);
  assert.equal(broker.updateSession(session.sessionId, { config: { proxy: null } }).code, 'RESET_CONTEXT_REQUIRED');
  const before = session.executionContextId;
  broker.contextCommand = async () => ({ success: false, code: 'CONTEXT_CREATE_FAILED', error: 'Proxy failed' });
  assert.equal((await broker.updateSession(session.sessionId, { config: { proxy: null, resetContext: true } })).ok, false);
  assert.equal(session.executionContextId, before); assert.deepEqual(session.config.proxy, proxy);
  broker.pendingRequests.set('private', { providerId: 'manual', connectionGeneration: broker.providers.get('manual').connectionGeneration });
  sendCommandToExtension(broker, { requestId: 'private', action: 'SESSION_OPEN', args: { contextConfig: { proxy } }, brokerSession: { providerId: 'manual' } });
  assert.equal(sent.at(-1).args.contextConfig.proxy.password, 'unique-password');
  assert.ok(!JSON.stringify(broker.getBridgeStatus(session)).includes('unique-password'));
  assert.ok(!JSON.stringify(broker.configurationResult(session)).includes('unique-user'));
  broker.pendingRequests.clear();
  assert.throws(() => broker.registerProvider({ readyState: 1 }, { provider: profile }), error => error.code === 'INVALID_PROVIDER_ID');

  const disabled = supervisorFixture({ autoStart: false });
  const old = disabled.broker.createSession({ config: {}, socket: null });
  const noStart = await disabled.broker.updateSession(old.sessionId, { config: { browser: 'headless' } });
  assert.equal(noStart.code, 'HEADLESS_NOT_CONNECTED'); assert.match(noStart.reason, /BROWSERCTRL_HEADLESS_AUTOSTART=1/); assert.equal(disabled.children.length, 0);
  const enabled = supervisorFixture();
  const a = enabled.broker.createSession({ config: {}, socket: null }), b = enabled.broker.createSession({ config: {}, socket: null });
  const results = await Promise.all([a, b].map(s => enabled.broker.updateSession(s.sessionId, { config: { browser: 'headless' } })));
  assert.ok(results.every(r => r.ok)); assert.equal(enabled.children.length, 1);
  const [exe, argv, opts] = enabled.invocations[0];
  assert.equal(exe, process.execPath); assert.ok(argv[0].endsWith('/headless-provider/index.js')); assert.equal(opts.shell, false); assert.equal(opts.env.BROWSERCTRL_HOME, home);
  assert.equal(opts.env.BROWSERCTRL_MANAGED_PROVIDER_ID, MANAGED_PROVIDER_ID);
  let manualClosed = false;
  enabled.broker.registerProvider({ readyState: 1, close: () => { manualClosed = true; } }, { provider: { ...profile, providerId: 'manual' } });
  await enabled.supervisor.shutdown(); assert.deepEqual(enabled.children[0].signals, ['SIGTERM']); assert.equal(manualClosed, false);

  const timed = supervisorFixture({ register: false });
  const preserved = timed.broker.createSession({ config: { label: 'old' }, socket: null });
  const failed = await timed.broker.updateSession(preserved.sessionId, { config: { browser: 'headless', label: 'new' } });
  assert.equal(failed.code, 'HEADLESS_STARTUP_TIMEOUT'); assert.equal(preserved.providerId, 'real'); assert.equal(preserved.config.label, 'old'); assert.equal(preserved.lifecycle, 'ready');
  assert.deepEqual(timed.children[0].signals, ['SIGTERM']); await timed.supervisor.shutdown();
  const missing = supervisorFixture({ packageAvailable() { throw new Error(); } });
  await assert.rejects(missing.supervisor.ensure(), error => error.code === 'HEADLESS_PACKAGE_MISSING'); assert.equal(missing.children.length, 0);
  const crashed = supervisorFixture({ register: false, maxStarts: 1, spawnChild() { throw new Error('private'); } });
  await assert.rejects(crashed.supervisor.ensure(), error => error.code === 'HEADLESS_LAUNCH_FAILED');
  await assert.rejects(crashed.supervisor.ensure(), error => error.message.includes('restart limit'));
  const interrupted = supervisorFixture({ register: false });
  const starting = interrupted.supervisor.ensure();
  const rejected = assert.rejects(starting, error => error.code === 'HEADLESS_LAUNCH_FAILED');
  await new Promise(resolve => setTimeout(resolve, 1));
  await interrupted.supervisor.shutdown(); await rejected;
  assert.deepEqual(interrupted.children[0].signals, ['SIGTERM']);
  const configPath = path.join(home, 'config.json'); fs.writeFileSync(configPath, JSON.stringify({ headless: { autoStart: true } }));
  delete process.env.BROWSERCTRL_HEADLESS_AUTOSTART;
  assert.equal(buildBrokerConfig([]).headless.autoStart, false);
  assert.equal(buildBrokerConfig(['--config', configPath]).headless.autoStart, true);
  process.env.BROWSERCTRL_HEADLESS_AUTOSTART = '0'; assert.equal(buildBrokerConfig(['--config', configPath]).headless.autoStart, false);
  process.env.BROWSERCTRL_HEADLESS_AUTOSTART = '1'; assert.equal(buildBrokerConfig([]).headless.autoStart, true);
  console.log('headless lifecycle: engines/proxy routing, private secrets, reset/rollback, config, shared startup, timeout, ownership and bounded retries passed');
} finally { fs.rmSync(home, { recursive: true, force: true }); }
