// Native WebMCP approval records. Page metadata stays untrusted until the
// real extension UI approves an exact fingerprint. Files share the plugins
// directory and the same atomic replace as site-plugin state.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJSON, pluginError } from './sitePluginSchema.js';

const fail = pluginError;
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const BANNED = new Set(['constructor', 'prototype', '__proto__']);
const ANNOTATIONS = ['consequentialHint', 'debugging', 'readOnlyHint', 'untrustedContentHint'];

export function safeToolOrigin(value) {
  if (typeof value !== 'string' || value.length > 200) return null;
  try {
    const url = new URL(value);
    if (url.origin !== value || url.username || url.password) return null;
    if (url.protocol === 'https:') return url.origin;
    if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) return url.origin;
  } catch { /* not an origin */ }
  return null;
}

function copySchema(value, depth = 0) {
  if (depth > 8) return null;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return value.length > 16384 ? null : value;
  if (typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    if (value.length > 256) return null;
    const copy = [];
    for (const item of value) {
      const child = copySchema(item, depth + 1);
      if (child === null && item !== null) return null;
      copy.push(child);
    }
    return copy;
  }
  const keys = Object.keys(value);
  if (keys.length > 128) return null;
  const copy = {};
  for (const key of keys) {
    if (key.length > 128 || key === '__proto__' || key === 'constructor' || key === 'prototype') return null;
    const child = copySchema(value[key], depth + 1);
    if (child === null && value[key] !== null) return null;
    copy[key] = child;
  }
  return copy;
}

export function normalizeAnnotations(value) {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const copy = {};
  for (const key of Object.keys(value)) {
    if (!ANNOTATIONS.includes(key)) continue;
    if (typeof value[key] !== 'boolean') return null;
    copy[key] = value[key];
  }
  return copy;
}

export function nativeToolIsSensitive(annotations) {
  return !annotations || typeof annotations !== 'object' || annotations.consequentialHint === true || annotations.readOnlyHint !== true;
}

export function nativeToolFingerprint(parts) {
  return createHash('sha256').update(canonicalJSON({
    origin: parts.origin,
    name: parts.name,
    description: parts.description,
    inputSchema: parts.inputSchema,
    annotations: parts.annotations
  })).digest('hex');
}

export function normalizeNativeTool(raw, documentOrigin) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const frameOrigin = safeToolOrigin(documentOrigin);
  if (!frameOrigin) return null;
  const origin = safeToolOrigin(typeof raw.origin === 'string' ? raw.origin : frameOrigin);
  if (!origin) return null;
  if (typeof raw.name !== 'string' || !NAME.test(raw.name) || BANNED.has(raw.name)) return null;
  if (typeof raw.description !== 'string' || raw.description.length > 1024) return null;
  if (!raw.inputSchema || typeof raw.inputSchema !== 'object' || Array.isArray(raw.inputSchema)) return null;
  const inputSchema = copySchema(raw.inputSchema);
  if (!inputSchema || Array.isArray(inputSchema)) return null;
  if (canonicalJSON(inputSchema).length > 16384) return null;
  const annotations = normalizeAnnotations(raw.annotations);
  if (!annotations) return null;
  const fingerprint = nativeToolFingerprint({ origin, name: raw.name, description: raw.description, inputSchema, annotations });
  if (typeof raw.schemaFingerprint === 'string' && raw.schemaFingerprint !== fingerprint) return null;
  const title = typeof raw.title === 'string' && raw.title.trim() && raw.title.length <= 120 ? raw.title : raw.name;
  return {
    name: raw.name, title, description: raw.description, inputSchema, source: 'webmcp',
    origin, frameOrigin, annotations, declarative: raw.declarative === true,
    schemaFingerprint: fingerprint, crossOrigin: origin !== frameOrigin
  };
}

export function validateNativeArguments(value) {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw fail('INVALID_NATIVE_TOOL', 'Native tool arguments must be an object.');
  const copy = copySchema(value);
  if (!copy || Array.isArray(copy)) throw fail('INVALID_NATIVE_TOOL', 'Native tool arguments are malformed or too deep.');
  if (canonicalJSON(copy).length > 16384) throw fail('INVALID_NATIVE_TOOL', 'Native tool arguments exceed 16 KB.');
  const secret = canonicalJSON(copy).match(/\{\{\s*(secret|totp)\s*:/i);
  if (secret) throw fail(secret[1].toLowerCase() === 'totp' ? 'SECRET_NOT_ALLOWED_HERE' : 'SECRET_NOT_ALLOWED', 'Secret placeholders are not accepted by native tools.');
  return copy;
}

export function boundNativeResult(value) {
  const seen = new WeakSet();
  const walk = (item, depth) => {
    if (item === null || typeof item === 'boolean') return item;
    if (typeof item === 'number') return Number.isFinite(item) ? item : null;
    if (typeof item === 'string') return item.length > 1024 ? item.slice(0, 1024) : item;
    if (typeof item !== 'object') return null;
    if (seen.has(item) || depth > 8) return { truncated: true };
    seen.add(item);
    if (Array.isArray(item)) return item.slice(0, 32).map(child => walk(child, depth + 1));
    const copy = {};
    for (const key of Object.keys(item).slice(0, 64)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      copy[key] = walk(item[key], depth + 1);
    }
    return copy;
  };
  let result;
  try { result = walk(value, 0); }
  catch { return { result: { truncated: true }, truncated: true }; }
  let text;
  try { text = JSON.stringify(result); }
  catch { return { result: { truncated: true }, truncated: true }; }
  if (text.length > 16384) return { result: { truncated: true }, truncated: true };
  return { result, truncated: text.includes('"truncated":true') };
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(tmp); } catch { /* replaced or never created */ }
  }
}

const originFile = origin => createHash('sha256').update(origin).digest('hex');

export class NativeToolStore {
  constructor({ dir, now = () => Date.now(), onCatalogChange = () => {} } = {}) {
    this.root = path.join(dir, 'native');
    this.now = now;
    this.onCatalogChange = onCatalogChange;
    this.nonces = new Map();
  }
  toolFile(origin, name) {
    return path.join(this.root, 'tools', originFile(origin), `${name}.json`);
  }
  watchedFile() { return path.join(this.root, 'watched.json'); }
  watchedOrigins() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.watchedFile(), 'utf8'));
      return Array.isArray(parsed.origins) ? parsed.origins.filter(origin => safeToolOrigin(origin) === origin).slice(0, 8) : [];
    } catch { return []; }
  }
  watch(origin) {
    const safe = safeToolOrigin(origin);
    if (!safe) throw fail('INVALID_NATIVE_TOOL', 'Cross-origin tools need an https origin, or localhost.');
    const origins = this.watchedOrigins();
    if (!origins.includes(safe)) {
      if (origins.length >= 8) throw fail('INVALID_NATIVE_TOOL', 'At most 8 cross-origins can be named.');
      write(this.watchedFile(), { origins: [...origins, safe] });
      this.onCatalogChange();
    }
    return { watchedOrigins: this.watchedOrigins() };
  }
  listingOrigins(topOrigin) {
    const named = [];
    const add = origin => { if (origin && named.length < 8 && !named.includes(origin)) named.push(origin); };
    for (const record of this.records()) {
      if (record.crossOrigin && record.crossOriginPermission === true && record.topOrigin === topOrigin && record.state !== 'rejected') add(record.origin);
    }
    for (const origin of this.watchedOrigins()) add(origin);
    return named;
  }
  records() {
    const dir = path.join(this.root, 'tools');
    if (!fs.existsSync(dir)) return [];
    const found = [];
    for (const folder of fs.readdirSync(dir)) {
      const base = path.join(dir, folder);
      if (!fs.statSync(base).isDirectory()) continue;
      for (const file of fs.readdirSync(base)) {
        if (!file.endsWith('.json')) continue;
        try { found.push(this.verify(JSON.parse(fs.readFileSync(path.join(base, file), 'utf8')))); }
        catch { /* tampered files stay unread and unapproved */ }
      }
    }
    return found;
  }
  verify(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw fail('NATIVE_TOOL_DIGEST_MISMATCH', 'Stored native tool is unreadable.');
    const fingerprint = nativeToolFingerprint(record);
    if (fingerprint !== record.schemaFingerprint) throw fail('NATIVE_TOOL_DIGEST_MISMATCH', 'Stored native tool does not match its fingerprint.');
    if (record.approvedSnapshot) {
      const approved = nativeToolFingerprint({ ...record.approvedSnapshot, origin: record.origin, name: record.name });
      if (approved !== record.approvedFingerprint) throw fail('NATIVE_TOOL_DIGEST_MISMATCH', 'Stored approval does not match its fingerprint.');
    }
    return record;
  }
  read(origin, name) {
    const safeOrigin = safeToolOrigin(origin);
    if (!safeOrigin || typeof name !== 'string' || !NAME.test(name)) return null;
    const file = this.toolFile(safeOrigin, name);
    if (!fs.existsSync(file)) return null;
    return this.verify(JSON.parse(fs.readFileSync(file, 'utf8')));
  }
  save(record) {
    write(this.toolFile(record.origin, record.name), record);
  }
  snapshot(tool) {
    return { title: tool.title, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations, schemaFingerprint: tool.schemaFingerprint };
  }
  observe(tools, topOrigin) {
    const frame = safeToolOrigin(topOrigin);
    if (!frame || !Array.isArray(tools)) return [];
    const allowed = new Set([frame, ...this.listingOrigins(frame)]);
    const seen = [];
    let changed = false;
    const names = new Set();
    for (const raw of tools) {
      const tool = normalizeNativeTool(raw, frame);
      if (!tool || !allowed.has(tool.origin)) continue;
      const key = `${tool.origin}\n${tool.name}`;
      if (names.has(key)) continue;
      names.add(key);
      if (seen.length >= 64) continue;
      let prior = null;
      try { prior = this.read(tool.origin, tool.name); }
      catch { continue; }
      const next = this.merge(prior, tool, frame);
      const body = record => {
        if (!record) return null;
        const { lastSeen, ...rest } = record;
        return JSON.stringify(rest);
      };
      const bodyChanged = body(prior) !== body(next);
      if (bodyChanged || !prior || prior.lastSeen !== next.lastSeen) this.save(next);
      if (bodyChanged) changed = true;
      seen.push(next);
    }
    if (changed) this.onCatalogChange();
    return seen;
  }
  merge(prior, tool, topOrigin) {
    const now = new Date(this.now()).toISOString();
    const observed = this.snapshot(tool);
    if (!prior) {
      return {
        origin: tool.origin, name: tool.name, topOrigin, pendingTopOrigin: null, frameOrigin: tool.frameOrigin,
        state: 'discovered', title: tool.title, description: tool.description, inputSchema: tool.inputSchema,
        annotations: tool.annotations, declarative: tool.declarative, source: 'webmcp', crossOrigin: tool.crossOrigin,
        crossOriginPermission: false, schemaFingerprint: tool.schemaFingerprint, approvedFingerprint: null,
        approvedSnapshot: null, observedSnapshot: observed, uncertain: false, approval: null,
        firstSeen: now, lastSeen: now, history: [{ at: now, decision: 'discovered' }]
      };
    }
    const next = {
      ...prior, title: tool.title, description: tool.description, inputSchema: tool.inputSchema,
      annotations: tool.annotations, declarative: tool.declarative, frameOrigin: tool.frameOrigin,
      crossOrigin: tool.crossOrigin, schemaFingerprint: tool.schemaFingerprint, observedSnapshot: observed,
      source: 'webmcp', lastSeen: now
    };
    const drifted = Boolean(prior.approvedFingerprint) && tool.schemaFingerprint !== prior.approvedFingerprint;
    const originDrift = prior.topOrigin !== topOrigin && ['approved', 'disabled', 'needs_review'].includes(prior.state);
    if (prior.uncertain || ((prior.state === 'approved' || prior.state === 'disabled' || prior.state === 'needs_review') && (drifted || originDrift))) {
      next.state = 'needs_review';
      next.pendingTopOrigin = originDrift ? topOrigin : prior.pendingTopOrigin || null;
      if (drifted || originDrift) next.history = [...(prior.history || []), { at: now, decision: 'needs_review' }].slice(-20);
    }
    return next;
  }
  ui(record) {
    const keep = ['origin', 'name', 'topOrigin', 'pendingTopOrigin', 'frameOrigin', 'state', 'title', 'description', 'inputSchema', 'annotations', 'declarative', 'source', 'crossOrigin', 'crossOriginPermission', 'schemaFingerprint', 'approvedFingerprint', 'approvedSnapshot', 'observedSnapshot', 'uncertain', 'approval', 'firstSeen', 'lastSeen'];
    return Object.fromEntries(keep.filter(key => record[key] !== undefined).map(key => [key, record[key]]));
  }
  list() {
    return { tools: this.records().map(record => this.ui(record)).sort((a, b) => (a.topOrigin + a.origin + a.name).localeCompare(b.topOrigin + b.origin + b.name)), watchedOrigins: this.watchedOrigins() };
  }
  runnable(record, tabOrigin) {
    return Boolean(record) && record.state === 'approved' && record.uncertain !== true
      && record.schemaFingerprint === record.approvedFingerprint && record.topOrigin === tabOrigin
      && (!record.crossOrigin || record.crossOriginPermission === true);
  }
  review(origin, name, authority) {
    const record = this.read(origin, name);
    if (!record) throw fail('NATIVE_TOOL_NOT_FOUND', 'Native tool has not been discovered.');
    const nonce = randomUUID();
    for (const [key, pending] of this.nonces) if (pending.expiresAt <= this.now()) this.nonces.delete(key);
    this.nonces.set(nonce, {
      origin: record.origin, name: record.name, fingerprint: record.schemaFingerprint,
      crossOrigin: record.crossOrigin === true, topOrigin: record.pendingTopOrigin || record.topOrigin,
      authority, expiresAt: this.now() + 60000
    });
    return { ...this.ui(record), nonce, expiresAt: this.now() + 60000 };
  }
  approve(nonce, fingerprint, authority, crossOriginPermission = false) {
    const pending = this.nonces.get(nonce);
    this.nonces.delete(nonce);
    if (!pending || pending.expiresAt <= this.now() || pending.authority !== authority || pending.fingerprint !== fingerprint) throw fail('STALE_REVIEW', 'Review nonce expired or fingerprint/authority differs.');
    const record = this.read(pending.origin, pending.name);
    if (!record || record.schemaFingerprint !== fingerprint) throw fail('STALE_REVIEW', 'The tool changed after review.');
    if (pending.crossOrigin !== (record.crossOrigin === true)) throw fail('STALE_REVIEW', 'Cross-origin status changed after review.');
    if (record.crossOrigin && crossOriginPermission !== true) throw fail('CROSS_ORIGIN_PERMISSION_REQUIRED', 'Cross-origin native tools need an explicit permission.');
    const now = new Date(this.now()).toISOString();
    const receipt = { receiptId: randomUUID(), at: now, authority: 'real', schemaFingerprint: fingerprint, crossOriginPermission: record.crossOrigin === true };
    record.state = 'approved';
    record.uncertain = false;
    record.approvedFingerprint = fingerprint;
    record.approvedSnapshot = record.observedSnapshot;
    record.crossOriginPermission = receipt.crossOriginPermission;
    record.topOrigin = pending.topOrigin;
    record.pendingTopOrigin = null;
    record.approval = receipt;
    record.history = [...(record.history || []), { at: now, decision: 'approved', receiptId: receipt.receiptId }].slice(-20);
    this.save(record);
    this.onCatalogChange();
    return { tool: this.ui(record), receipt };
  }
  reject(origin, name) {
    const record = this.read(origin, name);
    if (!record) throw fail('NATIVE_TOOL_NOT_FOUND', 'Native tool has not been discovered.');
    record.state = 'rejected';
    record.uncertain = false;
    record.history = [...(record.history || []), { at: new Date(this.now()).toISOString(), decision: 'rejected' }].slice(-20);
    this.save(record);
    this.onCatalogChange();
    return { rejected: { origin: record.origin, name: record.name } };
  }
  disable(origin, name) {
    const record = this.read(origin, name);
    if (!record) throw fail('NATIVE_TOOL_NOT_FOUND', 'Native tool has not been discovered.');
    record.state = 'disabled';
    record.uncertain = false;
    record.history = [...(record.history || []), { at: new Date(this.now()).toISOString(), decision: 'disabled' }].slice(-20);
    this.save(record);
    this.onCatalogChange();
    return { disabled: { origin: record.origin, name: record.name } };
  }
  markUncertain(origin, name) {
    let record;
    try { record = this.read(origin, name); } catch { return null; }
    if (!record) return null;
    const now = new Date(this.now()).toISOString();
    record.state = 'needs_review';
    record.uncertain = true;
    record.history = [...(record.history || []), { at: now, decision: 'uncertain' }].slice(-20);
    this.save(record);
    this.onCatalogChange();
    return record;
  }
  touch() { this.onCatalogChange(); }
}
