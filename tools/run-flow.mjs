#!/usr/bin/env node
// Reference flow runner — executes a *.flow.json (docs/flows.md, flowFormat 1)
// against the BrowserCTRL bridge over MCP stdio. Any agent/harness can implement
// this contract; this runner is the executable specification.
//
//   node flows/run-flow.mjs <flow.json> [--param k=v ...] [--complete] [--keep-tab]
//
// Stops before the first `sensitive: true` step unless --complete is passed.
// Steps use query targeting; per-step `expect` is verified from the tool's
// own after-evidence. Exit code 0 = every executed step passed.

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The override keeps the runner independently testable against a deterministic
// MCP fixture. Normal use always starts the bundled bridge.
const MCP_SERVER = process.env.BROWSERCTRL_MCP_SERVER || path.join(HERE, '..', 'mcp-server', 'index.js');

// ---------- args ----------
const argv = process.argv.slice(2);
const flowRef = argv.find((a) => !a.startsWith('--'));
if (!flowRef) { console.error('usage: run-flow.mjs <flow.json | flow-name> [--param k=v ...] [--complete] [--keep-tab]'); process.exit(2); }
const COMPLETE = argv.includes('--complete');
const KEEP_TAB = argv.includes('--keep-tab');
const tabArgIndex = argv.indexOf('--tab-id');
const CLI_TAB_ID = tabArgIndex >= 0 && Number.isInteger(Number(argv[tabArgIndex + 1]))
  ? Number(argv[tabArgIndex + 1])
  : null;
const params = {};
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--param' && argv[i + 1]) {
    const [k, ...rest] = argv[i + 1].split('=');
    params[k] = rest.join('=');
  }
}

// A path that exists on disk is read directly; anything else is a flow NAME
// resolved from the bridge's flow memory (get_flow) once the session is up.
let flow = null;
if (fs.existsSync(flowRef)) {
  flow = JSON.parse(fs.readFileSync(flowRef, 'utf8'));
}

function validateFlowAndParams() {
  if (flow.flowFormat !== 1) { console.error(`Unsupported flowFormat: ${flow.flowFormat}`); process.exit(2); }
  for (const [index, step] of (flow.steps || []).entries()) {
    if (step.saveAs === 'entry') {
      console.error(`Invalid step ${index + 1}: saveAs \"entry\" is reserved for the supplied/original tab.`);
      process.exit(2);
    }
    if (step.expect !== undefined) {
      const expect = step.expect;
      const allowed = new Set(['urlChanged', 'urlIncludes', 'textVisible']);
      if (!expect || typeof expect !== 'object' || Array.isArray(expect) || Object.keys(expect).length === 0
          || Object.keys(expect).some((key) => !allowed.has(key))
          || ('urlChanged' in expect && expect.urlChanged !== true)
          || ('urlIncludes' in expect && (typeof expect.urlIncludes !== 'string' || !expect.urlIncludes.trim()))
          || ('textVisible' in expect && (typeof expect.textVisible !== 'string' || !expect.textVisible.trim()))) {
        console.error(`Invalid step ${index + 1}: expect only supports urlChanged: true, nonempty urlIncludes, and nonempty textVisible.`);
        process.exit(2);
      }
    }
  }
  for (const [name, spec] of Object.entries(flow.params || {})) {
    if (spec.required && !(name in params)) {
      console.error(`Missing required param --param ${name}=…  (${spec.description}; e.g. "${spec.example}")`);
      process.exit(2);
    }
  }
  params.startUrl = flow.startUrl;
  params.origin = flow.origin;
}
if (flow) validateFlowAndParams();

const substitute = (value) => {
  if (typeof value === 'string') {
    return value.replace(/\{\{(\w+)\}\}/g, (_, k) => (k in params ? params[k] : `{{${k}}}`));
  }
  if (Array.isArray(value)) return value.map(substitute);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v)]));
  return value;
};

const unresolvedSubstitutions = (value) => {
  const missing = new Set();
  const visit = (candidate) => {
    if (typeof candidate === 'string') {
      for (const match of candidate.matchAll(/\{\{(\w+)\}\}/g)) {
        const name = match[1];
        if (!Object.prototype.hasOwnProperty.call(params, name) || params[name] === undefined || params[name] === null) missing.add(name);
      }
    } else if (Array.isArray(candidate)) candidate.forEach(visit);
    else if (candidate && typeof candidate === 'object') Object.values(candidate).forEach(visit);
  };
  visit(value);
  return [...missing];
};

// ---------- MCP session ----------
const server = spawn('node', [MCP_SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
let nextId = 1; const pending = new Map(); let buf = '';
let closingServer = false;
let transportFailure = null;
let stderrTail = '';
const failPending = (err) => {
  for (const request of pending.values()) {
    clearTimeout(request.timer);
    request.reject(err);
  }
  pending.clear();
};
server.stderr.on('data', (chunk) => {
  stderrTail = (stderrTail + chunk.toString()).slice(-1200);
});
server.on('error', (err) => {
  transportFailure = err;
  failPending(err);
});
server.on('exit', (code, signal) => {
  if (closingServer) return;
  transportFailure = new Error(`MCP server exited${signal ? ` (${signal})` : ` with code ${code}`}${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`);
  failPending(transportFailure);
});
server.stdin.on('error', (err) => {
  if (closingServer) return;
  transportFailure = err;
  failPending(err);
});
server.stdout.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!l) continue;
    try {
      const m = JSON.parse(l);
      if (m.id !== undefined && pending.has(m.id)) {
        const request = pending.get(m.id);
        pending.delete(m.id);
        clearTimeout(request.timer);
        if (m.error) request.reject(new Error(`JSON-RPC ${request.method} failed: ${m.error.message || m.error.code || 'unknown error'}`));
        else request.resolve(m);
      }
    } catch {}
  }
});
const rpc = (method, p = {}, tmo = 120000) => new Promise((res, rej) => {
  if (transportFailure) { rej(transportFailure); return; }
  const id = nextId++;
  const timer = setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, tmo);
  pending.set(id, { resolve: res, reject: rej, method, timer });
  try {
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: p }) + '\n');
  } catch (err) {
    clearTimeout(timer);
    pending.delete(id);
    rej(err);
  }
});
const tool = async (name, args) => {
  try {
    const r = await rpc('tools/call', { name, arguments: args });
    const content = r.result?.content;
    if (!Array.isArray(content)) return { text: '', isError: true, malformed: true, error: 'MCP tool response had no content array' };
    const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    return { text, isError: r.result?.isError === true, malformed: text.length === 0 };
  } catch (err) {
    return { text: '', isError: true, malformed: true, error: err?.message || String(err) };
  }
};

let tabId = null;
tabId = CLI_TAB_ID;
const tabRefs = new Map();
const ownedTabs = new Set();
const TABLESS_TOOLS = new Set([
  'get_bridge_status', 'list_tabs', 'list_sessions',
  'list_recordings', 'read_recording',
  'list_flows', 'get_flow', 'save_flow', 'delete_flow'
]);
let failed = false;

const parseToolJson = (text) => {
  const match = text.match(/==== BEGIN UNTRUSTED PAGE CONTENT ====\n([\s\S]*?)\n==== END UNTRUSTED PAGE CONTENT ====/);
  try { return JSON.parse(match ? match[1] : text); } catch { return null; }
};

const responseUrl = (payload) => {
  for (const candidate of [payload?.finalUrl, payload?.after?.finalUrl, payload?.after?.url, payload?.url]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return '';
};

const responseFailed = (res, payload, requireSuccess = false) => res.isError || res.malformed
  || !payload || typeof payload !== 'object' || Array.isArray(payload)
  || payload.success === false || typeof payload.error === 'string'
  || (requireSuccess && payload.success !== true);

const checkpointArgs = (args, tabId) => ({
  tabId,
  ...(Number.isInteger(args.frameId) && args.frameId >= 0 ? { frameId: args.frameId } : {}),
  ...(typeof args.frameSelector === 'string' && args.frameSelector.trim() ? { frameSelector: args.frameSelector } : {})
});

try {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'browserctrl-flow-runner', version: '1.0.0' } });
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');

  if (!flow) {
    const res = await tool('get_flow', { name: flowRef });
    const payload = parseToolJson(res.text);
    if (responseFailed(res, payload, true)) {
      console.error(`Could not load flow "${flowRef}" from the bridge flow store: ${(res.text.match(/"error"\s*:\s*"([^"]+)"/) || [])[1] || res.text.slice(0, 200)}`);
      process.exit(2);
    }
    flow = payload.flow;
    if (!flow || typeof flow !== 'object') {
      console.error(`Could not load flow "${flowRef}" from the bridge flow store: malformed flow payload`);
      process.exit(2);
    }
    validateFlowAndParams();
  }

  if (flow.entry?.mode === 'current-tab' && !tabId) {
    const listed = await tool('list_tabs', {});
    const payload = parseToolJson(listed.text);
    if (responseFailed(listed, payload, true) || !Array.isArray(payload.tabs)) {
      throw new Error(`current-tab flow could not list tabs: ${listed.error || payload?.code || 'malformed response'}`);
    }
    const candidates = (payload?.tabs || []).filter((tab) => tab.active === true && (!flow.origin || tab.origin === flow.origin));
    if (candidates.length !== 1) {
      throw new Error(`current-tab flow needs one active tab${flow.origin ? ` at ${flow.origin}` : ''}; found ${candidates.length}. Pass --tab-id explicitly.`);
    }
    tabId = candidates[0].tabId;
    console.log(`entry: current tab ${tabId} (${candidates[0].url || candidates[0].origin})`);
  }
  if (flow.entry?.mode === 'current-tab' && tabId) tabRefs.set('entry', tabId);

  console.log(`flow: ${flow.name} (${flow.steps.length} steps)${COMPLETE ? '' : ' — stopping before sensitive steps (--complete to run them)'}`);

  for (let i = 0; i < flow.steps.length; i++) {
    const step = flow.steps[i];
    const n = `${i + 1}/${flow.steps.length}`;

    if (step.skipIfParamMissing && !(step.skipIfParamMissing in params)) {
      console.log(`  SKIP  ${n} ${step.tool} — param ${step.skipIfParamMissing} not provided`);
      continue;
    }
    if (step.sensitive && !COMPLETE) {
      console.log(`  STOP  ${n} ${step.tool} — sensitive step (${(step.note || '').slice(0, 80)}); rerun with --complete`);
      break;
    }

    const substitutionScope = { args: step.args || {}, expect: step.expect, markMatch: step.markMatch };
    const unresolved = unresolvedSubstitutions(substitutionScope);
    if (unresolved.length) {
      console.log(`  FAIL  ${n} ${step.tool} — unresolved substitution${unresolved.length === 1 ? '' : 's'}: ${unresolved.map((name) => `{{${name}}}`).join(', ')}`);
      failed = true;
      break;
    }
    const args = substitute(step.args || {});
    const createsTab = step.tool === 'create_tab' || step.tool === 'create_tab_and_wait';
    if (step.saveAs && !createsTab) {
      console.log(`  FAIL  ${n} ${step.tool} — saveAs is valid only on create_tab/create_tab_and_wait steps`);
      failed = true;
      break;
    }
    let targetTabId = tabId;
    const hasExplicitTabId = Object.prototype.hasOwnProperty.call(args, 'tabId');
    const explicitTabId = hasExplicitTabId && Number.isInteger(args.tabId) && args.tabId > 0
      ? args.tabId
      : null;
    if (hasExplicitTabId && !explicitTabId) {
      console.log(`  FAIL  ${n} ${step.tool} — args.tabId must be a positive integer`);
      failed = true;
      break;
    }
    if (step.target) {
      targetTabId = tabRefs.get(step.target) || null;
      if (!targetTabId) {
        console.log(`  FAIL  ${n} ${step.tool} — unknown tab target ${JSON.stringify(step.target)}`);
        failed = true;
        break;
      }
      if (explicitTabId && explicitTabId !== targetTabId) {
        console.log(`  FAIL  ${n} ${step.tool} — target ${JSON.stringify(step.target)} resolves to tab ${targetTabId}, but args.tabId names tab ${explicitTabId}`);
        failed = true;
        break;
      }
    } else if (explicitTabId) {
      targetTabId = explicitTabId;
    }
    if (flow.entry?.mode === 'current-tab' && createsTab && !step.saveAs) {
      console.log(`  FAIL  ${n} ${step.tool} — current-tab sidecar creation requires saveAs so the entry tab remains addressable`);
      failed = true;
      break;
    }
    if (!targetTabId && !createsTab && !TABLESS_TOOLS.has(step.tool)) {
      console.log(`  FAIL  ${n} ${step.tool} — no flow-owned or explicitly targeted tab remains; create or target a named tab instead of falling back to the user's active tab`);
      failed = true;
      break;
    }
    if (targetTabId && !('tabId' in args) && !createsTab) args.tabId = targetTabId;

    // Visual step (flowFormat 1, computer-use tier): `markMatch` resolves the
    // target via set-of-marks instead of a DOM query — capture numbered marks,
    // pick the one whose label matches, and inject its id. Works on DOM-thin
    // visual pages where a query wouldn't resolve; replayable because it keys
    // on the mark LABEL (data), and screenshot-anchored (marks come from a
    // capture). Drift = the label no longer appears among the marks.
    if (step.markMatch) {
      const mm = substitute(step.markMatch);
      if ((Number.isInteger(args.frameId) && args.frameId > 0)
          || (typeof args.frameSelector === 'string' && args.frameSelector.trim())) {
        console.log(`  FAIL  ${n} ${step.tool} [visual] — markMatch cannot target an iframe; use a query/id action with the same frameId/frameSelector instead`);
        failed = true;
        break;
      }
      const cap = await tool('capture_marked', { tabId: targetTabId, maxMarks: step.maxMarks || 60, grid: step.grid === true });
      const capPayload = parseToolJson(cap.text);
      if (responseFailed(cap, capPayload, true) || !Array.isArray(capPayload.marks)) {
        console.log(`  FAIL  ${n} ${step.tool} [visual] — capture_marked returned no valid marks (${cap.error || capPayload?.code || 'malformed response'})`);
        failed = true;
        break;
      }
      const marks = capPayload.marks;
      let re;
      try { re = new RegExp(mm, 'i'); } catch (err) {
        console.log(`  FAIL  ${n} ${step.tool} [visual] — invalid markMatch regex /${mm}/i: ${err.message}`);
        failed = true;
        break;
      }
      const hits = marks.filter((m) => re.test(m.label || ''));
      if (hits.length !== 1) {
        console.log(`  FAIL  ${n} ${step.tool} [visual] — ${hits.length ? `${hits.length} marks matched` : 'no mark matched'} /${mm}/i among ${marks.length} marks`);
        marks.slice(0, 12).forEach((m) => console.log(`        mark ${m.mark}: ${(m.label || '').slice(0, 60)}`));
        if (flow.lessons?.length) console.log(`  lessons:\n    - ${flow.lessons.join('\n    - ')}`);
        failed = true; break;
      }
      const hit = hits[0];
      args.id = hit.id;
      console.log(`  visual ${n} → mark ${hit.mark} "${(hit.label || '').slice(0, 50)}"`);
    }

    // URL change is only meaningful relative to a URL known before the action.
    // A newly-created tab has no predecessor, so it must report explicit
    // after.urlChanged evidence instead of borrowing its nonempty final URL.
    const expected = step.expect ? substitute(step.expect) : null;
    if (expected && (('urlIncludes' in expected && (typeof expected.urlIncludes !== 'string' || !expected.urlIncludes.trim()))
        || ('textVisible' in expected && (typeof expected.textVisible !== 'string' || !expected.textVisible.trim())))) {
      console.log(`  FAIL  ${n} ${step.tool} — expectation substitution produced an empty urlIncludes/textVisible value`);
      failed = true;
      break;
    }
    let beforeUrl = '';
    if (expected?.urlChanged && targetTabId && !createsTab) {
      const before = await tool('get_page_snapshot', checkpointArgs(args, targetTabId));
      const beforePayload = parseToolJson(before.text);
      beforeUrl = responseUrl(beforePayload);
      if (responseFailed(before, beforePayload, true) || !beforeUrl) {
        console.log(`  FAIL  ${n} ${step.tool} — could not establish a valid pre-action URL for urlChanged (${before.error || beforePayload?.code || 'malformed response'})`);
        failed = true;
        break;
      }
    }

    const res = await tool(step.tool, args);
    const payload = parseToolJson(res.text);
    const createdTabId = Number.isInteger(payload?.tabId) && payload.tabId > 0 ? payload.tabId : null;
    if (createsTab && createdTabId) {
      if (step.saveAs) tabRefs.set(step.saveAs, createdTabId);
      tabId = createdTabId;
      targetTabId = createdTabId;
      ownedTabs.add(createdTabId);
    }

    if (responseFailed(res, payload, true)) {
      const code = payload?.code || (res.error ? 'MCP_TRANSPORT_ERROR' : 'MALFORMED_RESPONSE');
      console.log(`  FAIL  ${n} ${step.tool} — ${code}`);
      const candidates = res.text.match(/"candidates"[\s\S]{0,600}/);
      if (candidates) console.log(`        ${candidates[0].slice(0, 400)}`);
      if (flow.lessons?.length) console.log(`  lessons for the repairing agent:\n    - ${flow.lessons.join('\n    - ')}`);
      failed = true;
      break;
    }

    // expect verification
    let expectNote = '';
    if (expected) {
      let currentUrl = responseUrl(payload);
      const needsUrlRefresh = expected.urlChanged || (expected.urlIncludes && !currentUrl.includes(expected.urlIncludes));
      if (needsUrlRefresh) {
        // Late SPA routes can finish after the action's after-evidence. Settle
        // in the same document, then require a successful parsed snapshot.
        const idle = await tool('wait_for_idle', { ...checkpointArgs(args, targetTabId), quietMs: 400, timeoutMs: 5000 });
        const idlePayload = parseToolJson(idle.text);
        if (responseFailed(idle, idlePayload, true)) {
          console.log(`  FAIL  ${n} ${step.tool} — URL checkpoint wait failed (${idle.error || idlePayload?.code || 'malformed response'})`);
          failed = true;
          break;
        }
        const snap = await tool('get_page_snapshot', checkpointArgs(args, targetTabId));
        const snapPayload = parseToolJson(snap.text);
        const snapshotUrl = responseUrl(snapPayload);
        if (responseFailed(snap, snapPayload, true) || !snapshotUrl) {
          console.log(`  FAIL  ${n} ${step.tool} — URL checkpoint returned no valid URL (${snap.error || snapPayload?.code || 'malformed response'})`);
          failed = true;
          break;
        }
        currentUrl = snapshotUrl;
      }
      if (expected.urlIncludes) {
        const ok = currentUrl.includes(expected.urlIncludes);
        expectNote = ` [expect urlIncludes ${expected.urlIncludes}: ${ok ? 'ok' : 'FAILED'}]`;
        if (!ok) { console.log(`  FAIL  ${n} ${step.tool} — expectation not met${expectNote} (at ${currentUrl.slice(0, 90)})`); failed = true; break; }
      }
      if (expected.urlChanged) {
        const explicitChange = payload?.urlChanged === true || payload?.after?.urlChanged === true;
        const observedChange = !!beforeUrl && !!currentUrl && beforeUrl !== currentUrl;
        const ok = explicitChange || observedChange;
        expectNote += ` [urlChanged: ${ok ? 'ok' : 'FAILED'}]`;
        if (!ok) { console.log(`  FAIL  ${n} ${step.tool} — expected navigation${expectNote}`); failed = true; break; }
      }
      if (expected.textVisible) {
        const w = await tool('wait_for_text', { ...checkpointArgs(args, targetTabId), text: expected.textVisible, timeoutMs: 8000 });
        const wPayload = parseToolJson(w.text);
        const ok = !responseFailed(w, wPayload, true);
        expectNote += ` [textVisible "${expected.textVisible}": ${ok ? 'ok' : 'FAILED'}]`;
        if (!ok) { console.log(`  FAIL  ${n} ${step.tool} — expected text not visible${expectNote}`); failed = true; break; }
      }
    }
    const resolved = typeof payload?.resolvedFromQuery?.label === 'string' ? payload.resolvedFromQuery.label.slice(0, 60) : '';
    console.log(`  PASS  ${n} ${step.tool}${resolved ? ` → "${resolved}"` : ''}${expectNote}`);
    if (step.tool === 'close_tab' && targetTabId) {
      ownedTabs.delete(targetTabId);
      for (const [name, id] of tabRefs.entries()) if (id === targetTabId) tabRefs.delete(name);
      if (tabId === targetTabId) tabId = tabRefs.get('entry') || tabRefs.values().next().value || null;
    }
  }
} catch (err) {
  console.error('FATAL:', err.message);
  failed = true;
} finally {
  if (!KEEP_TAB) {
    for (const ownedTabId of [...ownedTabs]) {
      try {
        const closed = await tool('close_tab', { tabId: ownedTabId });
        const closedPayload = parseToolJson(closed.text);
        if (responseFailed(closed, closedPayload, true)) {
          console.log(`  warn  could not close flow tab ${ownedTabId}: ${closed.error || closedPayload?.code || 'malformed response'}`);
          continue;
        }
        ownedTabs.delete(ownedTabId);
        for (const [name, id] of tabRefs.entries()) if (id === ownedTabId) tabRefs.delete(name);
        if (tabId === ownedTabId) tabId = tabRefs.get('entry') || tabRefs.values().next().value || null;
        console.log(`  info  closed flow tab ${ownedTabId}`);
      } catch {}
    }
  } else {
    for (const ownedTabId of ownedTabs) console.log(`  info  flow tab left open: ${ownedTabId}`);
  }
  const entryTabId = tabRefs.get('entry') || (tabId && !ownedTabs.has(tabId) ? tabId : null);
  if (entryTabId) console.log(`  info  current/supplied tab left open: ${entryTabId}`);
  console.log(failed ? '--- FLOW FAILED ---' : '--- FLOW OK ---');
  closingServer = true;
  server.kill();
  process.exit(failed ? 1 : 0);
}
