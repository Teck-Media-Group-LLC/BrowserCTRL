// Local-only secret management; broker substitution and result redaction.
import { normalizeSitePattern as normalizeOriginPattern } from './sitePatterns.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { browserctrlHome } from './handshake.js';

const NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
const placeholders = () => /\{\{(secret|totp):([^{}]*)\}\}/g;
const fail = (code, message, action) => { throw Object.assign(new Error(message), { success: false, error: message, code, action }); };
let cache;
const secretPath = () => path.join(browserctrlHome(), 'secrets.json');

function normalizeOrigins(origins) {
  if (!Array.isArray(origins) || !origins.length) {
    fail('SECRET_INVALID', 'At least one non-empty origin pattern is required.');
  }
  const normalized = origins.map(normalizeOriginPattern);
  if (normalized.some((pattern) => !pattern || /\s|[{},]/.test(pattern))) {
    fail('SECRET_INVALID', 'At least one non-empty origin pattern is required.');
  }
  return normalized;
}

function normalizeSeed(input) {
  let seed = String(input || '').trim();
  if (/^otpauth:/i.test(seed)) {
    let uri;
    try { uri = new URL(seed); } catch { fail('SECRET_INVALID', 'Invalid TOTP URI.'); }
    if (uri.protocol !== 'otpauth:' || uri.hostname !== 'totp'
        || (uri.searchParams.has('algorithm') && uri.searchParams.get('algorithm').toUpperCase() !== 'SHA1')
        || (uri.searchParams.has('digits') && uri.searchParams.get('digits') !== '6')
        || (uri.searchParams.has('period') && uri.searchParams.get('period') !== '30')) {
      fail('SECRET_INVALID', 'TOTP requires SHA1, six digits and a 30 second period.');
    }
    seed = uri.searchParams.get('secret') || '';
  }
  seed = seed.toUpperCase();
  if (!/^[A-Z2-7]+={0,6}$/.test(seed)) fail('SECRET_INVALID', 'Expected a base32 TOTP seed.');
  const bare = seed.replace(/=+$/, '');
  if (![0, 2, 4, 5, 7].includes(bare.length % 8)) fail('SECRET_INVALID', 'Invalid base32 length.');
  let bits = 0, value = 0;
  const bytes = [];
  for (const char of bare) {
    value = (value << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char);
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((value >>> bits) & 255); }
  }
  if (!bytes.length || (value & ((1 << bits) - 1))) fail('SECRET_INVALID', 'Invalid base32 seed.');
  return { seed: bare, bytes: Buffer.from(bytes) };
}

export function totp(seed, seconds = Date.now() / 1000) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(seconds / 30)));
  const digest = createHmac('sha1', normalizeSeed(seed).bytes).update(counter).digest();
  return String((digest.readUInt32BE(digest[19] & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
}

function validate(entry) {
  if (!NAME.test(entry?.name || '')) fail('SECRET_INVALID', 'Invalid secret name.');
  if (!Array.isArray(entry.origins) || !entry.origins.length
      || entry.origins.some(p => !normalizeOriginPattern(p) || /\s|[{},]/.test(p))) {
    fail('SECRET_INVALID', 'At least one non-empty origin pattern is required.');
  }
  if (entry.kind === 'password') {
    if (typeof entry.value !== 'string' || entry.value.length < 6) fail('SECRET_INVALID', 'Passwords must contain at least six characters.');
  } else if (entry.kind === 'totp') normalizeSeed(entry.seed);
  else fail('SECRET_INVALID', 'Secret kind must be password or totp.');
}

function readStore() {
  const file = secretPath();
  let stat;
  try { stat = fs.statSync(file); }
  catch (error) { if (error.code === 'ENOENT') { cache = undefined; return { entries: [], masks: [] }; } fail('SECRETS_UNAVAILABLE', 'Cannot read local secrets.'); }
  const stamp = `${file}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
  if (cache?.stamp === stamp) return cache;
  try {
    const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(entries)) throw new Error();
    entries.forEach(validate);
    cache = { stamp, entries, masks: entries.filter(e => e.kind === 'password').map(e => ({ name: e.name, value: e.value })) };
    return cache;
  } catch { fail('SECRETS_UNAVAILABLE', 'Local secrets file is invalid or unreadable.'); }
}

function writeStore(entries) {
  const file = secretPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
    cache = undefined;
  } finally { try { fs.unlinkSync(temp); } catch {} }
}

export function listSecrets() {
  return readStore().entries.map(({ name, kind, origins }) => ({ name, kind, origins: [...origins] }));
}
export function setSecret(name, kind, input, origins) {
  const entry = { name, kind, origins: normalizeOrigins(origins), ...(kind === 'totp' ? { seed: normalizeSeed(input).seed } : { value: input }) };
  validate(entry);
  const entries = readStore().entries.filter(e => e.name !== name);
  const old = readStore().entries.find(e => e.name === name);
  const now = new Date().toISOString();
  writeStore([...entries, { ...entry, createdAt: old?.createdAt || now, updatedAt: now }]);
}
export function deleteSecret(name) {
  if (!NAME.test(name || '')) fail('SECRET_INVALID', 'Invalid secret name.');
  writeStore(readStore().entries.filter(e => e.name !== name));
}

export function checkPlaceholders(action, payload, allowed = true) {
  function visit(value, route = []) {
    if (typeof value === 'string' && placeholders().test(value)) {
      const ok = allowed && ((action === 'TYPE' && route.length === 1 && route[0] === 'text')
        || (action === 'FILL_FORM' && route.length === 3 && route[0] === 'fields' && /^\d+$/.test(route[1]) && route[2] === 'value'));
      if (!ok) fail('SECRET_NOT_ALLOWED_HERE', 'Secret placeholders are allowed only in TYPE.text and FILL_FORM fields[].value.', action);
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) { visit(key, []); visit(child, [...route, key]); }
    }
  }
  visit(payload);
}

export function substituteSecrets(action, payload, seconds) {
  checkPlaceholders(action, payload);
  const args = structuredClone(payload);
  // Reserved transport fields are broker-owned; a client cannot forge guards.
  delete args._secretGuards;
  delete args._secretRedactions;
  delete args._textTemplate;
  const used = [];
  const replace = text => typeof text !== 'string' ? text : text.replace(placeholders(), (_, kind, name) => {
    const entry = readStore().entries.find(e => e.name === name);
    if (!entry) fail('SECRET_NOT_FOUND', `Secret ${NAME.test(name) ? name : '(invalid name)'} was not found.`, action);
    if (entry.kind !== (kind === 'secret' ? 'password' : 'totp')) fail('SECRET_KIND_MISMATCH', `Secret ${name} has a different kind.`, action);
    const value = entry.kind === 'password' ? entry.value : totp(entry.seed, seconds);
    used.push({ name, value, origins: entry.origins });
    return value;
  });
  if (action === 'TYPE') args.text = replace(args.text);
  if (action === 'FILL_FORM' && Array.isArray(args.fields)) args.fields = args.fields.map(f => ({ ...f, value: replace(f.value) }));
  if (used.length) {
    args._secretGuards = used.map(({ name, origins }) => ({ name, origins }));
    args._secretRedactions = used.map(({ name, value }) => ({ name, value }));
    args._textTemplate = action === 'TYPE' ? payload.text : payload.fields;
  }
  return { args, used };
}

export function maskStrings(value, masks) {
  const variants = masks.flatMap(({ name, value }) => [...new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])]
    .filter(Boolean).map(text => ({ text, replacement: `«secret:${name}»` }))).sort((a, b) => b.text.length - a.text.length);
  const regex = variants.length ? new RegExp(variants.map(v => v.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;
  const redact = text => regex ? text.replace(regex, match => variants.find(v => v.text === match).replacement) : text;
  const walk = item => typeof item === 'string' ? redact(item)
    : Array.isArray(item) ? item.map(walk)
    : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).map(([k, v]) => [redact(k), walk(v)])) : item;
  return walk(value);
}
export function maskResult(result, used = []) {
  return maskStrings(result, [...readStore().masks, ...used]);
}

// Saved definitions retain templates, but only actual step arguments may
// contain placeholders. Names, parameters, checks and metadata are refused.
export function checkFlowPlaceholders(message) {
  function walk(value, route = []) {
    if (!value || typeof value !== 'object') return checkPlaceholders('FLOW_OP', value, false);
    if (Array.isArray(value)) return value.forEach((child, index) => walk(child, [...route, String(index)]));
    for (const [key, child] of Object.entries(value)) {
      checkPlaceholders('FLOW_OP', key, false);
      if (key === 'args' && route.at(-2) === 'steps' && /^\d+$/.test(route.at(-1)) && typeof value.tool === 'string') {
        const action = ({ type_text: 'TYPE', type_and_submit: 'TYPE', fill_form: 'FILL_FORM' })[value.tool] || value.tool;
        checkPlaceholders(action, child);
      } else walk(child, [...route, key]);
    }
  }
  walk(message);
}

// Proxy authentication is a separate purpose: website origin wildcards do not authorize it.
export function resolveProxySecrets(proxy) {
  const host = new URL(proxy.server).host.toLowerCase();
  const resolved = { server: proxy.server, ...(proxy.bypass !== undefined ? { bypass: proxy.bypass } : {}) };
  const used = [];
  for (const [reference, field] of [['usernameSecret', 'username'], ['passwordSecret', 'password']]) {
    if (!proxy[reference]) continue;
    const entry = readStore().entries.find(e => e.name === proxy[reference]);
    if (!entry) fail('SECRET_NOT_FOUND', 'Proxy secret was not found.');
    if (entry.kind !== 'password') fail('SECRET_KIND_MISMATCH', 'Proxy credentials require password secrets.');
    if (!entry.origins.some(origin => origin.toLowerCase() === `proxy:${host}`)) fail('SECRET_ORIGIN_MISMATCH', 'Proxy secret requires an exact proxy:<host> origin marker (including non-default port).');
    resolved[field] = entry.value;
    used.push({ name: entry.name, value: entry.value });
  }
  return { proxy: resolved, used };
}
