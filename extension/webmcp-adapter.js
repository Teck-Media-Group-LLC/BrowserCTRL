// Native WebMCP page adapter. The service worker loads this with importScripts.
// chrome.scripting serializes pageWebmcp into the page. webmcpSensitiveDecision
// and selectWebmcpWorld stay in the worker; they are not part of the page function.
// The two-space indent on pageWebmcp is the offline extractor's marker.
// Page metadata is untrusted. A missing or partial document.modelContext is absence.

function webmcpSensitiveDecision(annotations, gateMode, confirmSensitive, remembered) {
  const sensitive = !annotations || typeof annotations !== 'object' || annotations.consequentialHint === true || annotations.readOnlyHint !== true;
  if (!sensitive) return { sensitive: false, allow: true };
  if (gateMode === 'bypass') return { sensitive: true, allow: true, bypass: true };
  if (confirmSensitive === true) return { sensitive: true, allow: true, userApproved: true };
  if (gateMode === 'ask-once' && remembered === true) return { sensitive: true, allow: true, autoApproved: true };
  return { sensitive: true, allow: false, code: 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION' };
}

async function selectWebmcpWorld(invoke, args) {
  let isolated;
  try { isolated = await invoke('ISOLATED', args); }
  catch { isolated = { supported: false, reason: 'not-visible' }; }
  if (isolated && isolated.supported !== false) return { ...isolated, world: 'ISOLATED' };
  const reason = isolated && isolated.reason;
  if (reason && reason !== 'not-visible' && reason !== 'threw') return { supported: false };
  let main;
  try { main = await invoke('MAIN', args); }
  catch { main = { supported: false }; }
  if (main && main.supported !== false) return { ...main, world: 'MAIN' };
  return { supported: false };
}

  async function pageWebmcp(options = {}) {
    const ANNOTATIONS = ['consequentialHint', 'debugging', 'readOnlyHint', 'untrustedContentHint'];
    const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
    const BANNED = ['constructor', 'prototype', '__proto__'];

    function safeOrigin(value) {
      if (typeof value !== 'string' || value.length > 200) return null;
      try {
        const url = new URL(value);
        if (url.origin !== value || url.username || url.password) return null;
        if (url.protocol === 'https:') return url.origin;
        if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) return url.origin;
      } catch { /* not an origin */ }
      return null;
    }

    function canonicalJSON(value) {
      if (Array.isArray(value)) return '[' + value.map(canonicalJSON).join(',') + ']';
      if (value !== null && typeof value === 'object') {
        return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJSON(value[key])).join(',') + '}';
      }
      return JSON.stringify(value);
    }

    function copySchema(value, depth) {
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

    function annotationsOf(value) {
      if (value == null) return {};
      if (typeof value !== 'object' || Array.isArray(value)) return null;
      const copy = {};
      for (const key of Object.keys(value)) {
        if (ANNOTATIONS.indexOf(key) < 0) continue;
        if (typeof value[key] !== 'boolean') return null;
        copy[key] = value[key];
      }
      return copy;
    }

    async function fingerprintOf(parts) {
      const text = canonicalJSON({
        origin: parts.origin,
        name: parts.name,
        description: parts.description,
        inputSchema: parts.inputSchema,
        annotations: parts.annotations
      });
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    }

    function loadModelContext() {
      try {
        const model = document.modelContext;
        if (!model || typeof model.getTools !== 'function' || typeof model.executeTool !== 'function') {
          return { supported: false, reason: 'not-visible' };
        }
        return { supported: true, model };
      } catch {
        return { supported: false, reason: 'threw' };
      }
    }

    function frameOrigin() {
      try { return safeOrigin(location.origin); }
      catch { return null; }
    }

    function namedOrigins(list) {
      if (!Array.isArray(list)) return [];
      const out = [];
      for (const item of list) {
        const origin = safeOrigin(item);
        if (!origin || out.indexOf(origin) >= 0) continue;
        out.push(origin);
        if (out.length >= 8) break;
      }
      return out;
    }

    async function readTools(model, query) {
      const listed = await Promise.resolve(query ? model.getTools(query) : model.getTools());
      if (!Array.isArray(listed)) throw new Error('getTools');
      return listed;
    }

    function takeUnique(list, frame) {
      const groups = new Map();
      for (const tool of list) {
        if (!tool || typeof tool !== 'object') continue;
        const origin = safeOrigin(typeof tool.origin === 'string' ? tool.origin : frame) || frame;
        const key = origin + '\n' + String(tool.name);
        const bucket = groups.get(key);
        if (bucket) bucket.push(tool);
        else groups.set(key, [tool]);
      }
      const kept = [];
      for (const items of groups.values()) if (items.length === 1) kept.push(items[0]);
      return kept;
    }

    function boundResult(value) {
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
      catch { return { truncated: true }; }
      try {
        if (JSON.stringify(result).length > 16384) return { truncated: true };
      } catch { return { truncated: true }; }
      return result;
    }

    async function normalize(raw, frame) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      const origin = safeOrigin(typeof raw.origin === 'string' ? raw.origin : frame);
      if (!origin) return null;
      if (typeof raw.name !== 'string' || !NAME.test(raw.name) || BANNED.indexOf(raw.name) >= 0) return null;
      if (typeof raw.description !== 'string' || raw.description.length > 1024) return null;
      if (!raw.inputSchema || typeof raw.inputSchema !== 'object' || Array.isArray(raw.inputSchema)) return null;
      const inputSchema = copySchema(raw.inputSchema, 0);
      if (!inputSchema || Array.isArray(inputSchema)) return null;
      if (canonicalJSON(inputSchema).length > 16384) return null;
      const annotations = annotationsOf(raw.annotations);
      if (!annotations) return null;
      const schemaFingerprint = await fingerprintOf({ origin, name: raw.name, description: raw.description, inputSchema, annotations });
      if (typeof raw.schemaFingerprint === 'string' && raw.schemaFingerprint !== schemaFingerprint) return null;
      const title = typeof raw.title === 'string' && raw.title.trim() && raw.title.length <= 120 ? raw.title : raw.name;
      return {
        name: raw.name, title, description: raw.description, inputSchema, source: 'webmcp',
        origin, frameOrigin: frame, annotations, declarative: raw.declarative === true, schemaFingerprint
      };
    }

    async function listTools(model, frame) {
      const fromOrigins = namedOrigins(options.fromOrigins).filter(origin => origin !== frame);
      const same = takeUnique(await readTools(model), frame);
      const extra = fromOrigins.length ? takeUnique(await readTools(model, { fromOrigins }), frame) : [];
      const merged = new Map();
      for (const tool of same.concat(extra)) {
        const origin = safeOrigin(typeof tool.origin === 'string' ? tool.origin : frame) || frame;
        const key = origin + '\n' + String(tool.name);
        if (!merged.has(key)) merged.set(key, tool);
      }
      const allowed = new Set([frame, ...fromOrigins]);
      const tools = [];
      for (const tool of merged.values()) {
        const normalized = await normalize(tool, frame);
        if (!normalized || !allowed.has(normalized.origin)) continue;
        tools.push(normalized);
      }
      tools.sort((left, right) => left.name.localeCompare(right.name) || left.origin.localeCompare(right.origin));
      return tools.slice(0, 64);
    }

    function notifyChange() {
      let sent = false;
      try {
        if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.id === 'string' && typeof chrome.runtime.sendMessage === 'function') {
          chrome.runtime.sendMessage({ type: 'WEBMCP_CHANGED' });
          sent = true;
        }
      } catch { /* isolated messaging can be absent in MAIN */ }
      if (sent) return;
      try {
        if (typeof options.token === 'string' && options.token && document.documentElement) {
          document.documentElement.setAttribute('data-browserctrl-webmcp-change', options.token + ':' + Date.now());
        }
      } catch { /* attribute bridge is best-effort */ }
    }

    const loaded = loadModelContext();
    if (!loaded.supported) return loaded;
    if (options.op === 'detect') return { supported: true };
    const frame = frameOrigin();
    if (!frame) return { supported: false, reason: 'origin' };
    try {
      if (options.op === 'watch') {
        if (!globalThis.__browserctrlWebmcpWatch) {
          globalThis.__browserctrlWebmcpWatch = true;
          loaded.model.addEventListener('toolchange', notifyChange);
        }
        return { supported: true, watching: true };
      }
      if (options.op === 'invoke') {
        const wanted = typeof options.name === 'string' ? options.name : '';
        const origin = safeOrigin(options.origin) || frame;
        const fromOrigins = namedOrigins(options.fromOrigins).filter(item => item !== frame);
        const matching = list => {
          const found = [];
          for (const tool of list) {
            if (!tool || typeof tool !== 'object' || tool.name !== wanted) continue;
            const toolOrigin = safeOrigin(typeof tool.origin === 'string' ? tool.origin : frame) || frame;
            if (toolOrigin === origin) found.push(tool);
          }
          return found;
        };
        const primary = matching(await readTools(loaded.model));
        const secondary = fromOrigins.length ? matching(await readTools(loaded.model, { fromOrigins })) : [];
        const matches = primary.length ? primary : secondary;
        if (matches.length !== 1) return { success: false, code: 'NATIVE_TOOL_NOT_FOUND', dispatched: false };
        const normalized = await normalize(matches[0], frame);
        if (!normalized || normalized.schemaFingerprint !== options.fingerprint || normalized.origin !== origin) {
          return { success: false, code: 'FINGERPRINT_MISMATCH', dispatched: false, reviewState: 'needs_review' };
        }
        const timeoutMs = Math.min(30000, Math.max(1000, Number.isFinite(options.timeoutMs) ? options.timeoutMs : 10000));
        const controller = new AbortController();
        let timer;
        let timedOut = false;
        const timeout = new Promise(resolve => {
          timer = setTimeout(() => {
            timedOut = true;
            try { controller.abort(); } catch { /* abort is best-effort */ }
            resolve({ timeout: true });
          }, timeoutMs);
        });
        let executed;
        try {
          executed = Promise.resolve(loaded.model.executeTool(matches[0], options.arguments || {}, { signal: controller.signal }))
            .then(result => ({ result }), () => ({ failed: true }));
        } catch {
          clearTimeout(timer);
          return { success: false, code: 'NATIVE_TOOL_FAILED', dispatched: true, state: 'needs_review', retry: false };
        }
        try {
          const outcome = await Promise.race([executed, timeout]);
          if (outcome.timeout || timedOut) {
            return { success: false, code: 'NATIVE_TOOL_TIMEOUT', dispatched: true, state: 'needs_review', retry: false };
          }
          if (outcome.failed) {
            return { success: false, code: 'NATIVE_TOOL_FAILED', dispatched: true, state: 'needs_review', retry: false };
          }
          return { success: true, dispatched: true, result: boundResult(outcome.result) };
        } finally {
          clearTimeout(timer);
        }
      }
      const tools = await listTools(loaded.model, frame);
      return { supported: true, tools };
    } catch {
      return { supported: false, reason: 'threw' };
    }
  }
  // end pageWebmcp
