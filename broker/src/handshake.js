// Shared between the broker and any MCP-server thin client.
// Defines: the on-disk handshake file, the lockfile, and the token format.
//
// The handshake file lives under $BROWSERCTRL_HOME (default ~/.browserctrl)
// and is chmod 0600 so only the running user can read it. Any process that can
// read the file is, by definition, running as the same user — that is the trust
// boundary. We don't try to defend against other users on the same Unix
// account; the token exists to keep *unrelated* loopback processes (a stray
// Electron app, a curious npm script) from impersonating an MCP client.

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { readEnvNonEmpty } from './env.js';

export const HANDSHAKE_VERSION = 1;

export const LEGACY_HOME_BASENAME = '.webctrl';
export const HOME_BASENAME = '.browserctrl';

// Resolved once per process. The state directory must not change underneath a
// running broker (it holds broker.lock, broker.json and the extension token),
// so we memoize the first answer and reuse it for the process lifetime.
let resolvedHome = null;

// Default state dir is ~/.browserctrl. When only the pre-rename ~/.webctrl
// exists we migrate it in place — see migrateLegacyHome() for the ordering
// rules that keep this safe next to a live broker.
export function browserctrlHome() {
  if (resolvedHome !== null) return resolvedHome;

  const explicit = readEnvNonEmpty('HOME');
  if (explicit) {
    resolvedHome = explicit;
    return resolvedHome;
  }

  const current = path.join(os.homedir(), HOME_BASENAME);
  const legacy = path.join(os.homedir(), LEGACY_HOME_BASENAME);
  resolvedHome = migrateLegacyHome(current, legacy);
  return resolvedHome;
}

// Migrate ~/.webctrl → ~/.browserctrl, returning the directory to actually use.
//
// Ordering matters, and the safe order is:
//   1. If the new dir already exists, use it. Never merge — a half-merge of
//      two broker.json files is worse than leaving the legacy dir behind.
//   2. If the legacy dir doesn't exist, this is a fresh install. Use the new
//      path (it gets created lazily by ensureHomeDir()).
//   3. If a LIVE broker holds ~/.webctrl/broker.lock, do NOT migrate. Moving
//      the directory out from under a running broker would leave it writing
//      its handshake to an unlinked inode while new clients read a stale one.
//      Keep using the legacy dir for this process and say so loudly; the
//      operator can cut over after stopping the broker.
//   4. Otherwise rename(2). EXDEV (separate filesystems) falls back to a
//      recursive copy + unlink of the original.
//
// Concurrency: two processes racing here both attempt the rename; the loser
// sees ENOENT/ENOTEMPTY, re-checks, and finds the new dir present. Idempotent
// on every subsequent run because step 1 short-circuits.
export function migrateLegacyHome(current, legacy) {
  if (dirExists(current)) return current;
  if (!dirExists(legacy)) return current;

  const holder = liveLockPid(path.join(legacy, 'broker.lock'));
  if (holder) {
    console.error(
      `[browserctrl] ${legacy} is in use by a running broker (pid ${holder}); ` +
      `keeping the legacy state directory for this process. ` +
      `Stop the broker and re-run to migrate it to ${current}.`
    );
    return legacy;
  }

  try {
    fs.renameSync(legacy, current);
    console.error(`[browserctrl] migrated state directory ${legacy} -> ${current}`);
    return current;
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      try {
        copyDirRecursive(legacy, current);
        fs.rmSync(legacy, { recursive: true, force: true });
        console.error(`[browserctrl] migrated state directory ${legacy} -> ${current} (cross-device copy)`);
        return current;
      } catch (copyErr) {
        // Leave a partial copy rather than deleting the source; the legacy dir
        // is still authoritative and usable.
        try { fs.rmSync(current, { recursive: true, force: true }); } catch {}
        console.error(
          `[browserctrl] could not migrate ${legacy} -> ${current}: ${copyErr.message}; ` +
          `continuing with the legacy directory.`
        );
        return legacy;
      }
    }
    // Lost a rename race (or the dir vanished): if the new dir is there now,
    // somebody else migrated it for us.
    if (dirExists(current)) return current;
    console.error(
      `[browserctrl] could not migrate ${legacy} -> ${current}: ${err.message}; ` +
      `continuing with the legacy directory.`
    );
    return legacy;
  }
}

function dirExists(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// Returns the pid holding the given lockfile when that process is still alive,
// otherwise null (missing lock, unparseable, or stale pid).
function liveLockPid(lockFile) {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    if (Number.isInteger(pid) && pid > 0 && processAlive(pid)) return pid;
    // A lockfile with no readable pid means a broker is mid-startup (it opens
    // O_EXCL then writes its pid). Treat that as live: refusing to migrate is
    // always the safe side of this call.
    if (raw === '') return -1;
  } catch {}
  return null;
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(from, to);
    } else if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(from), to);
    } else {
      fs.copyFileSync(from, to);
      try { fs.chmodSync(to, fs.statSync(from).mode & 0o777); } catch {}
    }
  }
  try { fs.chmodSync(dest, 0o700); } catch {}
}

// Test seam: drop the memoized home so a test can change HOME/env mid-process.
export function resetHomeCache() {
  resolvedHome = null;
}

export function handshakePath() {
  return path.join(browserctrlHome(), 'broker.json');
}

export function lockPath() {
  return path.join(browserctrlHome(), 'broker.lock');
}

export function logPath() {
  return path.join(browserctrlHome(), 'broker.log');
}

export function ensureHomeDir() {
  const dir = browserctrlHome();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
  return dir;
}

export function newToken() {
  return crypto.randomBytes(32).toString('hex');
}

export function extensionTokenPath() {
  return path.join(browserctrlHome(), 'extension-token');
}

// The extension pairing secret must survive broker restarts — the options
// page promises "paste once", and shutdown() deletes broker.json by design
// (its presence means "broker alive" to thin clients). So the secret lives in
// its own 0600 file and is only minted when absent/malformed. Same trust
// boundary as the handshake file: same-user reads are in-scope by definition.
export function loadOrCreateExtensionToken() {
  ensureHomeDir();
  try {
    const raw = fs.readFileSync(extensionTokenPath(), 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(raw)) return raw;
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      console.error('[browserctrl-broker] could not read extension-token file:', err.message);
    }
  }
  const token = newToken();
  try {
    fs.writeFileSync(extensionTokenPath(), token + '\n', { mode: 0o600 });
    fs.chmodSync(extensionTokenPath(), 0o600);
  } catch (err) {
    // Unwritable home: still serve the in-memory token; it just won't persist.
    console.error('[browserctrl-broker] could not persist extension-token file:', err.message);
  }
  return token;
}

export function readHandshake() {
  try {
    const raw = fs.readFileSync(handshakePath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.version !== HANDSHAKE_VERSION) return null;
    return parsed;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    return null;
  }
}

export function writeHandshake(info) {
  ensureHomeDir();
  const body = {
    version: HANDSHAKE_VERSION,
    ...info
  };
  const tmp = handshakePath() + `.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {}
  fs.renameSync(tmp, handshakePath());
  try {
    fs.chmodSync(handshakePath(), 0o600);
  } catch {}
}

export function removeHandshake() {
  try {
    fs.unlinkSync(handshakePath());
  } catch {}
}

// O_CREAT | O_EXCL lockfile. Returns the file descriptor on success, throws
// EEXIST if another process already holds it. We do not write anything to the
// lock — its existence is the lock. The broker removes it on clean exit.
//
// The caller is responsible for stale-lock recovery: if a handshake file
// exists but its pid is dead, the caller should remove both lock + handshake
// before retrying. See acquireLockOrTakeover().
export function tryAcquireLock() {
  ensureHomeDir();
  const fd = fs.openSync(lockPath(), 'wx', 0o600);
  // Write our pid into the lock so a racing peer can see who actually holds
  // it. Sync to disk so the peer can read it back immediately.
  try {
    fs.writeFileSync(fd, String(process.pid));
    fs.fsyncSync(fd);
  } catch {}
  return fd;
}

export function releaseLock(fd) {
  if (typeof fd === 'number') {
    try {
      fs.closeSync(fd);
    } catch {}
  }
  try {
    fs.unlinkSync(lockPath());
  } catch {}
}

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

// Acquire the broker lock. If a stale lock + dead handshake exists, clear it
// and retry once. Returns { fd } on success or throws EBROKERRUNNING when a
// living broker already holds the lock.
//
// Race-safety: when we lose the lock, a peer broker may have just acquired
// it but not yet written its handshake. We can't tell "stale lock" from
// "peer is mid-startup" by looking at the handshake alone. Instead, we read
// the pid out of the lockfile itself — `tryAcquireLock` writes its own pid
// in there — and check whether that process is alive. We only fall through
// to the stale-lock cleanup when the pid in the lock is dead.
export function acquireLockOrTakeover() {
  try {
    const fd = tryAcquireLock();
    return { fd, takenOver: false };
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }

  // If the lockfile is empty, the holder is still mid-init. Poll briefly for
  // it to write its pid before deciding the lock is stale. Without this, two
  // brokers racing through tryAcquireLock at the same time would both
  // conclude "stale" and unlink each other's lock.
  const lockHolderPid = waitForLockPid(2000);
  if (lockHolderPid && processAlive(lockHolderPid)) {
    const handshake = waitForHandshake(lockHolderPid, 1500);
    const e = new Error(`Broker already running (pid ${lockHolderPid})`);
    e.code = 'EBROKERRUNNING';
    e.handshake = handshake || { pid: lockHolderPid };
    throw e;
  }

  // Lock present but either has no pid after the grace window or names a
  // dead pid. Clear it and retry.
  try {
    fs.unlinkSync(lockPath());
  } catch {}
  removeHandshake();
  const fd = tryAcquireLock();
  return { fd, takenOver: true };
}

function shortSleep(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function waitForLockPid(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let pid = readLockPid();
  while (!pid && Date.now() < deadline) {
    shortSleep(Math.min(50, Math.max(1, deadline - Date.now())));
    pid = readLockPid();
  }
  return pid;
}

function readLockPid() {
  try {
    const raw = fs.readFileSync(lockPath(), 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    if (Number.isInteger(pid) && pid > 0) return pid;
  } catch {}
  return null;
}

function waitForHandshake(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hs = readHandshake();
    if (hs && hs.pid === pid) return hs;
    // Tiny sleep: 25ms busy loop is fine for a short bounded wait.
    const wait = Math.min(50, Math.max(1, deadline - Date.now()));
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait); } catch {
      const end = Date.now() + wait;
      while (Date.now() < end) {} // fallback spin if Atomics.wait isn't usable
    }
  }
  return readHandshake();
}
