// Local credential persistence. Never include input contents or filesystem errors
// in public errors. A stale profile lock is deliberately not auto-reclaimed.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { browserctrlHome } from './handshake.js';

export const MAX_STATE_BYTES = 10 * 1024 * 1024;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
export function validateStoreName(name) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) fail('INVALID_STORE_NAME', 'Use a name matching [a-z0-9][a-z0-9_-]{0,63}; paths are forbidden.');
  return name;
}
const exists = file => { try { return fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
function secureStat(file, directory) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) fail('CREDENTIAL_STORE_UNSAFE', 'Credential stores must use regular files and directories, without symlinks.');
  if ((process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077)) fail('CREDENTIAL_STORE_PERMISSIONS', `Credential store access is unsafe. Set ownership to the running user and chmod ${directory ? '0700 on directories' : '0600 on files'}.`);
  return stat;
}
function directory(file) {
  if (process.platform === 'win32') fail('CREDENTIAL_STORE_UNSAFE', 'Credential persistence requires owner-only filesystem permissions; Windows ACL support is not yet available.');
  // Reject symlink ancestors as well as symlink store entries.
  for (let p = path.resolve(file); p !== path.dirname(p); p = path.dirname(p)) {
    if (exists(p)?.isSymbolicLink()) fail('CREDENTIAL_STORE_UNSAFE', 'Symlink credential-store paths are forbidden.');
  }
  if (!exists(file)) {
    try { fs.mkdirSync(file, { mode: 0o700 }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  secureStat(file, true);
  return file;
}
function readJSON(file, cap = MAX_STATE_BYTES) {
  secureStat(file, false);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (fs.fstatSync(fd).size > cap) fail('STORAGE_STATE_INVALID', 'Credential metadata or snapshot exceeds the size limit.');
    // Bounded read also protects against a file growing after fstat.
    const buffer = Buffer.alloc(cap + 1);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes > cap) fail('STORAGE_STATE_INVALID', 'Snapshot exceeds the size limit.');
    try { return JSON.parse(buffer.subarray(0, bytes).toString('utf8')); }
    catch { fail('STORAGE_STATE_INVALID', 'Credential metadata or snapshot is invalid JSON.'); }
  } finally { fs.closeSync(fd); }
}
function publish(file, value, overwrite) {
  const old = exists(file);
  if (old) secureStat(file, false);
  const data = JSON.stringify(value) + '\n';
  const size = Buffer.byteLength(data);
  if (size > MAX_STATE_BYTES) fail('STORAGE_STATE_INVALID', 'Snapshot exceeds the size limit.');
  const temp = path.join(path.dirname(file), `.tmp-${randomUUID()}`);
  try {
    fs.writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
    if (overwrite) fs.renameSync(temp, file);
    else {
      // link is atomic and fails if the destination exists; rename alone
      // cannot implement race-safe no-overwrite on POSIX.
      try { fs.linkSync(temp, file); }
      catch (e) { if (e.code === 'EEXIST') fail('STORAGE_STATE_EXISTS', 'Snapshot already exists; choose another name or explicitly overwrite.'); throw e; }
    }
    return size;
  } finally { if (exists(temp)) fs.unlinkSync(temp); }
}
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const keys = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
const keyPath = value => (!('keyPath' in value) || typeof value.keyPath === 'string')
  && (!('keyPathArray' in value) || (Array.isArray(value.keyPathArray) && value.keyPathArray.every(k => typeof k === 'string')))
  && !(('keyPath' in value) && ('keyPathArray' in value));
export function validateStorageState(state) {
  const invalid = () => fail('STORAGE_STATE_INVALID', 'Snapshot has invalid or unsupported storage fields.');
  if (!keys(state, ['cookies', 'origins']) || !Array.isArray(state.cookies) || !Array.isArray(state.origins)) invalid();
  for (const cookie of state.cookies) {
    if (!keys(cookie, ['name', 'value', 'domain', 'path', 'expires', 'httpOnly', 'secure', 'sameSite', 'partitionKey', '_crHasCrossSiteAncestor'])
      || !['name', 'value', 'domain', 'path'].every(key => typeof cookie[key] === 'string')
      || !Number.isFinite(cookie.expires) || !['httpOnly', 'secure'].every(key => typeof cookie[key] === 'boolean')
      || !['Strict', 'Lax', 'None'].includes(cookie.sameSite)
      || ('partitionKey' in cookie && typeof cookie.partitionKey !== 'string')
      || ('_crHasCrossSiteAncestor' in cookie && typeof cookie._crHasCrossSiteAncestor !== 'boolean')) invalid();
  }
  for (const origin of state.origins) {
    if (!keys(origin, ['origin', 'localStorage', 'indexedDB']) || typeof origin.origin !== 'string' || !Array.isArray(origin.localStorage)) invalid();
    try { const url = new URL(origin.origin); if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin.origin) invalid(); } catch { invalid(); }
    if (origin.localStorage.some(entry => !keys(entry, ['name', 'value']) || typeof entry.name !== 'string' || typeof entry.value !== 'string')) invalid();
    if (origin.indexedDB !== undefined) {
      if (!Array.isArray(origin.indexedDB)) invalid();
      for (const db of origin.indexedDB) {
        if (!keys(db, ['name', 'version', 'stores']) || typeof db.name !== 'string' || !Number.isInteger(db.version) || db.version < 1 || !Array.isArray(db.stores)) invalid();
        for (const store of db.stores) {
          if (!keys(store, ['name', 'autoIncrement', 'keyPath', 'keyPathArray', 'records', 'indexes']) || typeof store.name !== 'string' || typeof store.autoIncrement !== 'boolean'
            || !keyPath(store) || !Array.isArray(store.records) || !Array.isArray(store.indexes)
            || store.records.some(r => !keys(r, ['key', 'keyEncoded', 'value', 'valueEncoded']) || (!('value' in r) && !('valueEncoded' in r))
              || (('value' in r) && ('valueEncoded' in r)) || (('key' in r) && ('keyEncoded' in r)))
            || store.indexes.some(i => !keys(i, ['name', 'keyPath', 'keyPathArray', 'multiEntry', 'unique']) || typeof i.name !== 'string'
              || !keyPath(i) || typeof i.multiEntry !== 'boolean' || typeof i.unique !== 'boolean')) invalid();
        }
      }
    }
  }
  return state;
}

export class CredentialStores {
  constructor(home) { this.home = home; }
  root(kind) {
    if (!['profiles', 'storage-states'].includes(kind)) fail('INVALID_ARGS', 'Unknown credential store.');
    const home = directory(this.home || browserctrlHome());
    return directory(path.join(home, kind));
  }
  readState(name) { return this.guard(() => {
    validateStoreName(name);
    return validateStorageState(readJSON(path.join(this.root('storage-states'), `${name}.json`)));
  }); }
  writeState(name, state, { overwrite = false, includeIndexedDB = false } = {}) {
    return this.guard(() => {
      validateStoreName(name);
      if (typeof overwrite !== 'boolean' || typeof includeIndexedDB !== 'boolean') fail('INVALID_ARGS', 'Snapshot options must be boolean.');
      validateStorageState(state);
      const size = publish(path.join(this.root('storage-states'), `${name}.json`), state, overwrite);
      return { name, size, timestamp: new Date().toISOString(), includedCategories: ['cookies', 'localStorage', ...(includeIndexedDB ? ['IndexedDB'] : [])] };
    });
  }
  acquireProfile(name, engine, launchFamily) {
    return this.guard(() => {
      validateStoreName(name);
      const dir = directory(path.join(this.root('profiles'), name));
      const lock = path.join(dir, 'profile.lock');
      let fd;
      try { fd = fs.openSync(lock, 'wx', 0o600); }
      catch (e) { if (e.code === 'EEXIST') fail('PROFILE_IN_USE', 'Profile is in use or its browser shutdown has not been proven.'); throw e; }
      const identity = fs.fstatSync(fd);
      const release = () => this.guard(() => {
        const current = secureStat(lock, false);
        if (current.dev !== identity.dev || current.ino !== identity.ino) fail('CREDENTIAL_STORE_UNSAFE', 'Profile lock identity changed; refusing to remove it.');
        fs.unlinkSync(lock);
      });
      // A failed launch may have spawned a browser before rejecting. Callers
      // retain this lock in that case, rather than guess that it is stopped.
      try {
        fs.writeFileSync(fd, JSON.stringify({ providerPid: process.pid, acquiredAt: new Date().toISOString() }));
      } finally { fs.closeSync(fd); }
      try {
        const metadataFile = path.join(dir, 'profile.json');
        const previous = exists(metadataFile) ? this.profileMetadata(metadataFile) : null;
        if (previous && (previous.engine !== engine || previous.launchFamily !== launchFamily)) fail('PROFILE_ENGINE_MISMATCH', 'Profile engine or launch family does not match.');
        const now = new Date().toISOString();
        publish(metadataFile, { engine, launchFamily, createdAt: previous?.createdAt || now, lastUsedAt: now }, true);
        const userDataDir = directory(path.join(dir, 'user-data'));
        return { userDataDir, release };
      } catch (e) { release(); throw e; }
    });
  }
  profileMetadata(file) {
    const m = readJSON(file, 4096);
    if (!keys(m, ['engine', 'launchFamily', 'createdAt', 'lastUsedAt']) || !['chromium', 'firefox', 'webkit'].includes(m.engine)
      || !['chromium', 'firefox', 'webkit'].includes(m.launchFamily) || ![m.createdAt, m.lastUsedAt].every(v => typeof v === 'string' && Number.isFinite(Date.parse(v)))) fail('CREDENTIAL_STORE_INVALID', 'Profile metadata is invalid.');
    return { engine: m.engine, launchFamily: m.launchFamily, createdAt: m.createdAt, lastUsedAt: m.lastUsedAt };
  }
  list(kind) {
    return this.guard(() => {
      const root = this.root(kind);
      return fs.readdirSync(root).filter(entry => kind === 'profiles' ? /^[a-z0-9][a-z0-9_-]{0,63}$/.test(entry) : /^[a-z0-9][a-z0-9_-]{0,63}\.json$/.test(entry)).sort().map(entry => {
        const file = path.join(root, entry);
        if (kind === 'profiles') {
          secureStat(file, true);
          return { name: entry, ...this.profileMetadata(path.join(file, 'profile.json')), inUse: Boolean(exists(path.join(file, 'profile.lock'))) };
        }
        const stat = secureStat(file, false);
        return { name: entry.slice(0, -5), size: stat.size, timestamp: stat.mtime.toISOString() };
      });
    });
  }
  delete(kind, name) {
    return this.guard(() => {
      validateStoreName(name);
      const file = path.join(this.root(kind), kind === 'profiles' ? name : `${name}.json`);
      if (kind !== 'profiles') { secureStat(file, false); fs.unlinkSync(file); return; }
      secureStat(file, true);
      let fd;
      try { fd = fs.openSync(path.join(file, 'profile.lock'), 'wx', 0o600); }
      catch (e) { if (e.code === 'EEXIST') fail('PROFILE_IN_USE', 'Profile is in use or its browser shutdown has not been proven.'); throw e; }
      fs.closeSync(fd);
      // Remove the name atomically while holding the same lock as launch.
      const retired = path.join(path.dirname(file), `.deleted-${randomUUID()}`);
      fs.renameSync(file, retired);
      fs.rmSync(retired, { recursive: true });
    });
  }
  guard(operation) {
    try { return operation(); }
    catch (e) { if (['INVALID_STORE_NAME', 'INVALID_ARGS', 'CREDENTIAL_STORE_UNSAFE', 'CREDENTIAL_STORE_PERMISSIONS', 'CREDENTIAL_STORE_INVALID', 'STORAGE_STATE_INVALID', 'STORAGE_STATE_EXISTS', 'PROFILE_IN_USE', 'PROFILE_ENGINE_MISMATCH'].includes(e.code)) throw e;
      fail('CREDENTIAL_STORE_UNAVAILABLE', 'Credential store is unavailable; check local ownership and permissions.'); }
  }
}
