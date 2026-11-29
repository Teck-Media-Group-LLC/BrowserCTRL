import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { BrokerState } from '../src/state.js';
import { CredentialStores } from '../src/credentialStores.js';
import { SessionContextManager } from '../../headless-provider/src/contextManager.js';
import { HeadlessExecutor } from '../../headless-provider/src/executor.js';
import { executeAutomationCommand } from '../src/clientLink.js';
import { resolveUploadPaths } from '../src/uploadPaths.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-profiles-broker-'));
process.env.BROWSERCTRL_HOME = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function fixture(t) {
  const state = new BrokerState({ sessionResumeGraceMs: 30_000 }), stores = new CredentialStores(home), managers = new Map(), opened = [];
  for (const id of ['one', 'two']) {
    const context = () => Object.assign(new EventEmitter(), { close: async () => {}, pages: () => [], storageState: async () => ({ cookies: [{ name: 'login', value: 'private-cookie', domain: 'example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [] }) });
    const manager = new SessionContextManager({ specification: () => ({}), launchPersistent: async () => context(), get: async () => ({ newContext: async () => context() }) }, { stores, explicitLifecycle: true });
    managers.set(id, manager);
    state.registerProvider({ readyState: 1, send(raw) {
      const command = JSON.parse(raw);
      void new HeadlessExecutor(manager).execute(command).then(result => state.resolvePending(command.requestId, result));
    } }, { provider: { providerId: id, providerType: 'playwright', protocolVersion: 2, features: { sessionLifecycle: true }, engines: { chromium: { installed: true }, firefox: { installed: true } } } });
  }
  state.contextCommand = async (identity, action, args) => {
    if (action === 'SESSION_OPEN') opened.push(identity.providerId);
    return new HeadlessExecutor(managers.get(identity.providerId)).execute({ action, args, brokerSession: identity });
  };
  t.after(async () => { for (const s of [...state.sessions.values()]) state.removeSession(s.sessionId); await flush(); for (const m of managers.values()) await m.close(); state.failAllPending('done'); });
  const session = () => state.createSession({ socket: { readyState: 1, send() {} }, config: {} });
  return { state, stores, managers, opened, session };
}

test('broker reserves profiles across providers, including concurrent preparation; failed switch preserves binding', async t => {
  const { state, stores, opened, session } = fixture(t);
  const a = session(), b = session();
  const [first, second] = await Promise.all([
    state.updateSession(a.sessionId, { config: { browser: 'one', profile: 'shared' } }),
    state.updateSession(b.sessionId, { config: { browser: 'two', profile: 'shared' } })
  ]);
  assert.equal(first.ok, true); assert.equal(second.code, 'PROFILE_IN_USE'); assert.deepEqual(opened, ['one']);
  assert.ok(!second.reason.includes(a.sessionId)); assert.ok(!second.reason.includes('one'));
  assert.equal(b.providerId, 'real');
  assert.equal(state.updateSession(a.sessionId, { config: { storageState: 'copy' } }).code, 'INVALID_ARGS');
  assert.equal(state.updateSession(a.sessionId, { config: { profile: null } }).code, 'RESET_CONTEXT_REQUIRED');
  const summaries = JSON.stringify(state.getBridgeStatus(a)); assert.ok(!summaries.includes('cookies'));
  state.removeSession(a.sessionId); await flush();
  assert.equal(state.profileOwners.size, 0);
  const mismatch = await state.updateSession(b.sessionId, { config: { browser: 'two', engine: 'firefox', profile: 'shared' } });
  assert.equal(mismatch.code, 'PROFILE_ENGINE_MISMATCH'); await flush();
  const reuse = await state.updateSession(b.sessionId, { config: { browser: 'two', profile: 'shared' } }); assert.equal(reuse.ok, true);
  state.removeSession(b.sessionId); await flush(); stores.delete('profiles', 'shared');
});

test('detached session retains profile through grace; removal and successful shutdown release it', async t => {
  const { state, stores, managers, session } = fixture(t);
  const a = session(); await state.updateSession(a.sessionId, { config: { browser: 'one', profile: 'detached' } });
  state.detachSession(a.sessionId, a.socket);
  assert.equal(a.state, 'detached'); assert.equal(state.profileOwners.size, 1);
  assert.equal(managers.get('one').sessions.size, 1);
  assert.throws(() => stores.delete('profiles', 'detached'), { code: 'PROFILE_IN_USE' });
  state.sweepStaleSessions(false); assert.ok(state.sessions.has(a.sessionId));
  a.resumeDeadline = Date.now() - 1; state.sweepStaleSessions(false); await flush();
  assert.ok(!state.sessions.has(a.sessionId)); assert.equal(state.profileOwners.size, 0); assert.equal(managers.get('one').sessions.size, 0);
  stores.delete('profiles', 'detached');
});

test('provider socket loss does not free broker reservation or filesystem lock', async t => {
  const { state, stores, session } = fixture(t);
  const a = session(), b = session(); await state.updateSession(a.sessionId, { config: { browser: 'one', profile: 'lost' } });
  state.disconnectProvider('one', a.connectionGeneration, 'test'); state.removeSession(a.sessionId);
  const denied = await state.updateSession(b.sessionId, { config: { browser: 'two', profile: 'lost' } }); assert.equal(denied.code, 'PROFILE_IN_USE');
  assert.throws(() => stores.delete('profiles', 'lost'), { code: 'PROFILE_IN_USE' });
});

test('real export and all raw lifecycle aliases refuse before extension dispatch', async t => {
  const { state, session } = fixture(t); let sends = 0;
  state.registerProvider({ readyState: 1, send: () => { sends++; } }, { provider: { providerId: 'real', providerType: 'webextension' } });
  const s = session();
  assert.equal((await executeAutomationCommand(state, s, 'export_storage_state', { name: 'login' })).code, 'REAL_BROWSER_EXPORT_FORBIDDEN');
  for (const action of ['EXPORT_STORAGE_STATE', 'SESSION_OPEN', 'SESSION_CLOSE']) assert.equal((await executeAutomationCommand(state, s, action, {})).code, 'UNSUPPORTED_TOOL');
  assert.equal(sends, 0);
  for (const config of [{ browser: 'real', storageState: 'login' }, { browser: 'headless', profile: '../x' }, { browser: 'headless', profile: 'a', storageState: 'b' }]) assert.throws(() => state.createSession({ config }));
});

test('headless snapshot export is routed without a tab and returns metadata only', async t => {
  const { state, stores, session } = fixture(t);
  const s = session(); await state.updateSession(s.sessionId, { config: { browser: 'one' } });
  const result = await executeAutomationCommand(state, s, 'export_storage_state', { name: 'roundtrip' });
  assert.equal(result.success, true); assert.equal(result.name, 'roundtrip'); assert.equal(typeof result.size, 'number');
  assert.deepEqual(result.includedCategories, ['cookies', 'localStorage']);
  assert.ok(!JSON.stringify(result).includes('private-cookie'));
  assert.ok(!JSON.stringify(state.getBridgeStatus(s)).includes('private-cookie'));
  assert.equal(s.boundTabId, null); assert.equal(state.leasesFor('one').size, 0);
  assert.equal(stores.readState('roundtrip').cookies[0].value, 'private-cookie');
  const exists = await executeAutomationCommand(state, s, 'export_storage_state', { name: 'roundtrip' });
  assert.equal(exists.code, 'STORAGE_STATE_EXISTS'); assert.ok(!JSON.stringify(exists).includes('private-cookie'));
});

test('uploads refuse credential roots, symlink aliases, and singleton token hardlinks', async () => {
  const stores = new CredentialStores(home); stores.writeState('upload', { cookies: [], origins: [] });
  const lease = stores.acquireProfile('upload', 'chromium', 'chromium');
  const data = path.join(lease.userDataDir, 'cookies'); fs.writeFileSync(data, 'credential', { mode: 0o600 });
  const paths = [data, path.join(home, 'storage-states/upload.json')];
  for (const file of ['secrets.json', 'broker.json', 'broker.lock', 'extension-token']) { const p = path.join(home, file); fs.writeFileSync(p, 'credential', { mode: 0o600 }); paths.push(p); }
  const alias = path.join(home, 'upload-alias'); fs.symlinkSync(paths[0], alias); paths.push(alias);
  const hardlink = path.join(home, 'token-hardlink'); fs.linkSync(path.join(home, 'extension-token'), hardlink); paths.push(hardlink);
  for (const p of paths) await assert.rejects(resolveUploadPaths([p]), e => e.code === 'UPLOAD_CREDENTIAL_FORBIDDEN' && !e.message.includes('credential"'));
  const regular = path.join(home, 'ordinary'); fs.writeFileSync(regular, 'okay'); assert.deepEqual(await resolveUploadPaths([regular]), [regular]);
  lease.release(); stores.delete('profiles', 'upload');
});
