import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { CredentialStores, validateStoreName, MAX_STATE_BYTES } from '../../broker/src/credentialStores.js';
import { BrowserPool } from '../src/browserPool.js';
import { SessionContextManager } from '../src/contextManager.js';
import { HeadlessExecutor } from '../src/executor.js';

const state = () => ({ cookies: [{ name: 'session', value: 'private-cookie', domain: 'example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [{ origin: 'https://example.com', localStorage: [{ name: 'token', value: 'private-token' }] }] });
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-credentials-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const stores = new CredentialStores(home), calls = [];
  const context = Object.assign(new EventEmitter(), { pages: () => [], close: async () => {}, storageState: async options => { calls.push({ export: options }); return state(); } });
  const types = Object.fromEntries(['chromium', 'firefox', 'webkit'].map(engine => [engine, { executablePath: () => '/fake', launch: async () => { calls.push({ launch: engine }); return { newContext: async options => { calls.push({ context: options }); return context; }, close: async () => {} }; }, launchPersistentContext: async (dir, options) => { calls.push({ persistent: engine, dir, options }); return context; } }]));
  const pool = new BrowserPool(types, { discover: () => '/fake', accessible: () => {} });
  const manager = new SessionContextManager(pool, { stores, explicitLifecycle: true });
  return { home, stores, calls, context, types, pool, manager };
}
const code = expected => e => e.code === expected && !e.message.includes('private-cookie') && !e.message.includes('private-token');

test('names, symlinks, ownership and modes are enforced', t => {
  const { home, stores } = fixture(t);
  for (const name of ['', '../x', '/tmp/x', 'a/b', 'a\\\\b', 'A', 'a.b', 'a'.repeat(65), null]) assert.throws(() => validateStoreName(name), code('INVALID_STORE_NAME'));
  validateStoreName('a_1-good');
  const result = stores.writeState('login', state());
  assert.ok(!JSON.stringify(result).includes('private-'));
  for (const dir of [home, path.join(home, 'storage-states')]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const file = path.join(home, 'storage-states/login.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.chmodSync(file, 0o640); assert.throws(() => stores.readState('login'), code('CREDENTIAL_STORE_PERMISSIONS')); fs.chmodSync(file, 0o600);
  fs.chmodSync(path.dirname(file), 0o750); assert.throws(() => stores.readState('login'), code('CREDENTIAL_STORE_PERMISSIONS')); fs.chmodSync(path.dirname(file), 0o700);
  fs.symlinkSync(file, path.join(home, 'storage-states/link.json'));
  assert.throws(() => stores.readState('link'), code('CREDENTIAL_STORE_UNSAFE'));
  assert.throws(() => stores.writeState('link', state(), { overwrite: true }), code('CREDENTIAL_STORE_UNSAFE'));
  const lease = stores.acquireProfile('work', 'chromium', 'chromium');
  for (const dir of ['profiles', 'profiles/work', 'profiles/work/user-data']) assert.equal(fs.statSync(path.join(home, dir)).mode & 0o777, 0o700);
  for (const file of ['profile.json', 'profile.lock']) assert.equal(fs.statSync(path.join(home, 'profiles/work', file)).mode & 0o777, 0o600);
  lease.release();
  fs.symlinkSync(path.join(home, 'profiles/work'), path.join(home, 'profiles/alias'));
  assert.throws(() => stores.acquireProfile('alias', 'chromium', 'chromium'), code('CREDENTIAL_STORE_UNSAFE'));
  fs.rmSync(path.join(home, 'profiles/work/user-data'), { recursive: true }); fs.symlinkSync(home, path.join(home, 'profiles/work/user-data'));
  assert.throws(() => stores.acquireProfile('work', 'chromium', 'chromium'), code('CREDENTIAL_STORE_UNSAFE'));
  const sibling = home + '-link'; fs.symlinkSync(home, sibling); t.after(() => fs.unlinkSync(sibling));
  assert.throws(() => new CredentialStores(sibling).list('storage-states'), code('CREDENTIAL_STORE_UNSAFE'));
});

test('atomic no-overwrite across independent processes and overwrite metadata', async t => {
  const { home, stores } = fixture(t);
  stores.root('storage-states');
  const moduleURL = new URL('../../broker/src/credentialStores.js', import.meta.url).href;
  const script = `import { CredentialStores } from ${JSON.stringify(moduleURL)}; try { new CredentialStores(process.argv[1]).writeState('race', {cookies:[],origins:[]}); } catch(e) { if(e.code === 'STORAGE_STATE_EXISTS') process.exit(7); else process.exit(9); }`;
  const results = await Promise.all(Array.from({ length: 6 }, () => new Promise(resolve => { const child = spawn(process.execPath, ['--input-type=module', '-e', script, home], { stdio: 'ignore' }); child.on('exit', resolve); })));
  assert.equal(results.filter(n => n === 0).length, 1); assert.equal(results.filter(n => n === 7).length, 5);
  assert.deepEqual(stores.readState('race'), { cookies: [], origins: [] });
  assert.equal(fs.readdirSync(path.join(home, 'storage-states')).length, 1);
  stores.writeState('race', state(), { overwrite: true }); assert.deepEqual(stores.readState('race'), state());
});

test('foreign directory ownership is refused with a fix-it error', t => {
  const { stores } = fixture(t);
  const uid = process.getuid();
  t.mock.method(process, 'getuid', () => uid + 1);
  assert.throws(() => stores.list('profiles'), e => e.code === 'CREDENTIAL_STORE_PERMISSIONS' && /ownership.*chmod/.test(e.message));
});

test('fresh imports reject corrupt, oversized and unsupported state before launch', async t => {
  const { home, stores, calls, manager } = fixture(t);
  const root = stores.root('storage-states');
  for (const [name, content] of [['corrupt', '{private-cookie'], ['unsupported', JSON.stringify({ ...state(), sessionStorage: [] })], ['bad-cookie', JSON.stringify({ cookies: [{}], origins: [] })]]) {
    fs.writeFileSync(path.join(root, name + '.json'), content, { mode: 0o600 });
    await assert.rejects(manager.openSession('s', name, { storageState: name }), code('STORAGE_STATE_INVALID'));
  }
  const large = path.join(root, 'large.json'); fs.writeFileSync(large, '', { mode: 0o600 }); fs.truncateSync(large, MAX_STATE_BYTES + 1);
  await assert.rejects(manager.openSession('s', 'large', { storageState: 'large' }), code('STORAGE_STATE_INVALID'));
  assert.equal(calls.length, 0);
  await assert.rejects(manager.openSession('s', 'both', { profile: 'work', storageState: 'login' }), code('INVALID_ARGS'));
  stores.writeState('login', state()); await manager.openSession('s', 'good', { storageState: 'login' });
  assert.deepEqual(calls[1].context.storageState, state());
  assert.ok(!JSON.stringify(await manager.openSession('s', 'good', { storageState: 'login' })).includes('private-'));
  await manager.close();
  assert.ok(fs.existsSync(home));
});

test('IndexedDB schema accepts Playwright indexes, compound key paths and encoded records', async t => {
  const { stores, manager, calls } = fixture(t);
  const snapshot = state();
  snapshot.origins[0].indexedDB = [{ name: 'auth', version: 1, stores: [{ name: 'tokens', autoIncrement: false,
    keyPathArray: ['account', 'id'], indexes: [{ name: 'by-account', keyPath: 'account', multiEntry: false, unique: false }],
    records: [{ valueEncoded: { o: [{ k: 'token', v: 'private-token' }], id: 1 }, keyEncoded: { a: ['user', 1], id: 1 } }]
  }] }];
  stores.writeState('indexed', snapshot, { includeIndexedDB: true });
  await manager.openSession('s', 'indexed', { storageState: 'indexed' });
  assert.deepEqual(calls[1].context.storageState, snapshot);
  snapshot.origins[0].indexedDB[0].stores[0].indexes[0].unsupported = true;
  assert.throws(() => stores.writeState('bad-indexed', snapshot), code('STORAGE_STATE_INVALID'));
  await manager.close();
});

test('persistent API, engine binding, snapshots and shutdown proof govern lock release', async t => {
  const { home, stores, calls, context, manager } = fixture(t);
  await manager.openSession('s', 'ctx', { profile: 'work', proxy: { server: 'http://proxy:8080' } });
  assert.equal(calls[0].persistent, 'chromium'); assert.equal(calls[0].dir, path.join(home, 'profiles/work/user-data'));
  assert.deepEqual(calls[0].options.proxy, { server: 'http://proxy:8080' });
  assert.throws(() => stores.acquireProfile('work', 'chromium', 'chromium'), code('PROFILE_IN_USE'));
  assert.throws(() => stores.delete('profiles', 'work'), code('PROFILE_IN_USE'));
  const executor = new HeadlessExecutor(manager);
  const exported = await executor.execute({ action: 'EXPORT_STORAGE_STATE', args: { name: 'login', includeIndexedDB: true }, brokerSession: { sessionId: 's', executionContextId: 'ctx' } });
  assert.deepEqual(Object.keys(exported).sort(), ['success', 'name', 'size', 'timestamp', 'includedCategories'].sort());
  assert.deepEqual(calls.at(-1).export, { indexedDB: true });
  assert.ok(!JSON.stringify(exported).includes('private-'));
  context.storageState = async () => { throw new Error('private-cookie'); };
  const failure = await executor.execute({ action: 'EXPORT_STORAGE_STATE', args: { name: 'bad' }, brokerSession: { sessionId: 's', executionContextId: 'ctx' } });
  assert.equal(failure.code, 'STORAGE_STATE_EXPORT_FAILED'); assert.ok(!JSON.stringify(failure).includes('private-cookie'));
  let finish; context.close = () => new Promise(resolve => { finish = resolve; });
  const closing = manager.closeContext('s', 'ctx'); await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => stores.delete('profiles', 'work'), code('PROFILE_IN_USE'));
  finish(); await closing;
  assert.ok(fs.existsSync(path.join(home, 'profiles/work/user-data')));
  assert.throws(() => stores.acquireProfile('work', 'firefox', 'firefox'), code('PROFILE_ENGINE_MISMATCH'));
  assert.throws(() => stores.acquireProfile('work', 'chromium', 'firefox'), code('PROFILE_ENGINE_MISMATCH'));
  await manager.openSession('s', 'ctx2', { profile: 'work' });
  context.close = async () => { throw new Error('private-cookie'); };
  await assert.rejects(manager.closeContext('s', 'ctx2'), code('CONTEXT_CLOSE_FAILED'));
  assert.throws(() => stores.acquireProfile('work', 'chromium', 'chromium'), code('PROFILE_IN_USE'));
  context.close = async () => {}; await manager.closeContext('s', 'ctx2');
  stores.delete('profiles', 'work'); assert.ok(!fs.existsSync(path.join(home, 'profiles/work')));
});

test('failed launch and unproven context loss retain lock even with dead provider PID', async t => {
  const { home, stores, types, manager, context } = fixture(t);
  types.chromium.launchPersistentContext = async () => { throw new Error('private-cookie'); };
  await assert.rejects(manager.openSession('s', 'failed', { profile: 'orphan' }), code('ENGINE_LAUNCH_FAILED'));
  fs.writeFileSync(path.join(home, 'profiles/orphan/profile.lock'), JSON.stringify({ providerPid: 99999999 }));
  assert.throws(() => stores.acquireProfile('orphan', 'chromium', 'chromium'), code('PROFILE_IN_USE'));
  types.chromium.launchPersistentContext = async () => context;
  await manager.openSession('s', 'lost', { profile: 'lost' }); context.emit('close');
  assert.throws(() => stores.delete('profiles', 'lost'), code('PROFILE_IN_USE'));
});

test('CLI list/delete is local, metadata-only and refuses active profiles', async t => {
  const { home, stores } = fixture(t);
  stores.writeState('login', state()); const lease = stores.acquireProfile('work', 'chromium', 'chromium');
  const cli = (...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../../tools/browserctrl.mjs', import.meta.url)), ...args], { env: { ...process.env, BROWSERCTRL_HOME: home, BROWSERCTRL_MCP_SERVER: '/must-not-start' } });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject); child.on('close', status => resolve({ status, stdout, stderr }));
  });
  for (const kind of ['profiles', 'storage-states']) { const r = await cli(kind, 'list'); assert.equal(r.status, 0, r.stderr); assert.ok(!r.stdout.includes('private-')); assert.equal(JSON.parse(r.stdout).length, 1); }
  const locked = await cli('profiles', 'delete', 'work'); assert.equal(locked.status, 1); assert.match(locked.stderr, /PROFILE_IN_USE/);
  lease.release(); assert.equal((await cli('profiles', 'delete', 'work')).status, 0);
  assert.equal((await cli('storage-states', 'delete', 'login')).status, 0);
  assert.equal((await cli('profiles', 'delete', '../x')).status, 1);
  assert.deepEqual(stores.list('profiles'), []); assert.deepEqual(stores.list('storage-states'), []);
});
