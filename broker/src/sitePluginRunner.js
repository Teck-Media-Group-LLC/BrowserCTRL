import { randomUUID, createHash } from 'node:crypto';
import { bindParameters, bindValue, canonicalJSON, pluginError } from './sitePluginSchema.js';
import { contextFromUrl, patternsAllow } from './sitePatterns.js';
import { maskResult, maskStrings } from './secrets.js';
import { boundNativeResult, nativeToolIsSensitive, safeToolOrigin, validateNativeArguments } from './nativeToolStore.js';
const fail = pluginError;
const hash = v => createHash('sha256').update(canonicalJSON(v)).digest('hex');
const mutations = new Set(['click_element', 'type_text', 'press_key', 'set_checkbox', 'select_option']);
// pluginRank accepts a candidate at score >= 70. A unique automation-id anchor
// records family anchor (weight 20), so attribute 50 + anchor 20 meets 70.
// Structural evidence is weight 40 and still needs an attribute or role/name family.
// A lower score is not a tie.
const ACCEPTANCE_SCORE = 70;
const DEFAULT_STEP_WAIT_MS = 5000;
const CONDITION_WAIT_MS = 1000;
const RESOLVE_POLL_MS = 125;
const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });
function acceptanceMiss(error) {
  if (error?.code !== 'ELEMENT_AMBIGUOUS') return false;
  const candidates = error.payload?.diagnostic?.candidates;
  if (!Array.isArray(candidates) || !candidates.length) return false;
  if (candidates.some(candidate => !candidate || typeof candidate.score !== 'number' || !Number.isFinite(candidate.score))) return false;
  return !candidates.some(candidate => candidate.visible !== false && candidate.score >= ACCEPTANCE_SCORE);
}
function stepWaitMs(step) {
  return Number.isInteger(step?.waitMs) && step.waitMs >= 100 && step.waitMs <= 10000 ? step.waitMs : DEFAULT_STEP_WAIT_MS;
}
function boundedDiagnostic(diagnostic) {
  const candidates = Array.isArray(diagnostic?.candidates) ? diagnostic.candidates.slice(0, 12).map(candidate => Object.fromEntries(['tag', 'role', 'name', 'label', 'score', 'visible', 'disabled'].filter(k => Object.hasOwn(candidate, k)).map(k => [k, typeof candidate[k] === 'string' ? candidate[k].slice(0, 240) : candidate[k]]).filter(([,v]) => ['string', 'number', 'boolean'].includes(typeof v)))) : [];
  return { candidateCount: Number.isFinite(diagnostic?.candidateCount) ? Math.max(0, Math.min(25000, diagnostic.candidateCount)) : candidates.length, candidates };
}
const keyOf = c => `${c.tool}:${c.element}:${c.path}`;
const getPath = (v, p) => p.split('.').reduce((x, k) => x && Object.hasOwn(x, k) ? x[k] : undefined, v);
// An image-only editor reads as "". That must not satisfy a "composer is empty" guard.
// The flag is absent for ordinary empty editors, inputs, and textareas.
export function emptyContentEditableBlocked(check, result, expected) {
  return check?.tool === 'read_field_value' && check?.path === 'value' && check?.op === 'equals'
    && expected === '' && result?.hasNonTextContent === true;
}
export function maskPluginResult(value, params = {}) {
  const used = Object.entries(params).filter(([,v]) => typeof v === 'string' && v.length).map(([name, value]) => ({ name, value }));
  const masked = maskResult(value);
  const walk = v => typeof v === 'string' ? maskStrings(v, used).replace(/\{\{\s*(?:secret|totp)\s*:[^}]+\}\}/gi, '[REDACTED]') : Array.isArray(v) ? v.map(walk) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  return walk(masked);
}
export function compileDescriptor(definition, name, params) {
  const chain = []; let e = definition.elements[name];
  if (!e) throw fail('ELEMENT_NOT_FOUND', 'Undefined element.');
  let parent = e.container;
  while (parent !== null) { chain.unshift({ name: parent, ...definition.elements[parent] }); parent = definition.elements[parent].container; }
  const frame = e.frame || [...chain].reverse().find(c => c.frame)?.frame || { kind: 'top' };
  return { descriptor: bindValue({ element: { name, ...e }, containers: chain }, params), frame };
}
export class SitePluginRunner {
  constructor({ state, store, command, native = null }) { this.state = state; this.store = store; this.command = command; this.native = native; this.tabs = new Map(); this.active = new Set(); this.activeRuns = new Map(); }
  sessionBusy(sessionId) { for (const id of this.activeRuns.values()) if (id === sessionId) return true; return false; }
  async op(operation, args, session) {
    let lane = '';
    try { lane = this.state.normalizeLane(args.lane); }
    catch (error) { return { success: false, code: error.code || 'INVALID_ARGS', error: error.message }; }
    // A proxy, not a field on the session: a concurrent command must not
    // inherit this lane. call() copies it onto each browser command.
    if (lane) {
      const laneName = lane;
      session = new Proxy(session, { get: (target, key) => key === 'invocationLane' ? laneName : target[key] });
    }
    switch (operation) {
      case 'list_site_plugins': return { success: true, ...this.store.list() };
      case 'get_site_plugin': return { success: true, ...this.store.get(args.pluginId, args.revision) };
      case 'propose_site_plugin': return this.store.propose(args.definition, { baseRevision: args.baseRevision, sessionId: session.sessionId, reason: typeof args.reason === 'string' ? args.reason : '' });
      case 'propose_site_verb': {
        if (!/^[a-z][a-z0-9_]{0,47}$/.test(args.name) || ['constructor','prototype','__proto__'].includes(args.name)) throw fail('INVALID_SITE_PLUGIN', 'Invalid verb name.');
        const record = this.store.get(args.pluginId, args.baseRevision);
        record.definition.verbs[args.name] = args.verb;
        return this.store.propose(record.definition, { baseRevision: args.baseRevision, sessionId: session.sessionId, reason: args.reason });
      }
      case 'propose_site_element': {
        if (!/^[a-z][a-z0-9_]{0,47}$/.test(args.name) || ['constructor','prototype','__proto__'].includes(args.name)) throw fail('INVALID_SITE_PLUGIN', 'Invalid element name.');
        if (!this.state.isProviderHealthy(session.providerId)) throw fail('PROVIDER_UNAVAILABLE', 'Capture provider is unavailable.');
        const supported = this.state.effectiveCapabilities(session)?.supportedTools;
        if (!Array.isArray(supported) || !supported.includes('capture_descriptor')) throw Object.assign(fail('CAPABILITY_UNAVAILABLE', 'Capture is unavailable on this provider.'), { missing: ['capture_descriptor'] });
        const record = this.store.get(args.pluginId, args.baseRevision);
        const captured = await this.call(session, 'capture_descriptor', { tabId: args.tabId, elementId: args.elementId, ...(args.frameId !== undefined ? { frameId: args.frameId } : {}) });
        // Client-supplied source is ignored. MCP capture is always an agent proposal.
        return this.proposalFromCapture(record, args.name, captured, { source: 'agent', reason: args.reason, sessionId: session.sessionId, baseRevision: args.baseRevision });
      }
      case 'list_site_verbs': return this.catalog(session, args.tabId);
      case 'test_site_verb': return this.test(session, args);
      case 'run_site_verb': return this.run(session, args);
      case 'run_native_tool': return this.runNative(session, args);
      case 'get_site_verb_run': {
        const run = this.store.getRun(args.runId, { reconcile: !this.active.has(args.runId) });
        return { ...run, ...(run.error ? { error: maskPluginResult(run.error) } : {}), ...(run.refusal ? { refusal: maskPluginResult(run.refusal) } : {}) };
      }
      case 'export_site_plugin': return { success: true, bundle: this.store.export(args.pluginId, args.revision) };
      case 'import_site_plugin': return this.store.import(args.bundle, { baseRevision: args.baseRevision, sessionId: session.sessionId, reason: typeof args.reason === 'string' ? args.reason : '' });
      case 'get_site_plugin_history': return this.store.history(args.pluginId);
      case 'restore_site_plugin_revision': return this.store.restore(args.pluginId, args.revision, { baseRevision: args.baseRevision, sessionId: session.sessionId, reason: args.reason });
      default: throw fail('FORBIDDEN', 'This operation is unavailable to MCP clients.');
    }
  }
  proposalFromCapture(record, name, captured, meta) {
    const element = captured?.element;
    if (!element || typeof element !== 'object' || Array.isArray(element)) throw fail(captured?.code || 'CAPTURE_INSUFFICIENT_EVIDENCE', 'Capture did not return a descriptor.');
    let origin, host;
    try { const url = new URL(captured.origin); origin = url.origin; host = url.host; } catch { throw fail('SITE_SCOPE_MISMATCH', 'Captured origin is outside plugin scope.'); }
    const scope = record.definition.siteScope;
    // patternsAllow([]) is allow-all. An empty plugin scope never matches.
    if (!Array.isArray(scope) || !scope.length || !patternsAllow(origin, host, scope).ok) throw fail('SITE_SCOPE_MISMATCH', 'Captured origin is outside plugin scope.');
    // Evidence is page-authored. Persist the validated element only, never sibling approval or runtime fields.
    // The page does not know the element name. A one-item chain is stored as <name>_container.
    // A longer chain is outermost <name>_c0 … and the narrowest <name>_container, each pointing at the next outer.
    const chain = Array.isArray(captured.containers) && captured.containers.length
      ? captured.containers
      : (captured.container != null ? [captured.container] : null);
    if (chain) {
      if (chain.length > 6) throw fail('CAPTURE_INSUFFICIENT_EVIDENCE', 'Capture returned too many containers.');
      let outerName = null;
      for (let index = 0; index < chain.length; index++) {
        const container = chain[index];
        if (!container || typeof container !== 'object' || Array.isArray(container)) throw fail('CAPTURE_INSUFFICIENT_EVIDENCE', 'Capture did not return a container.');
        const containerName = index === chain.length - 1 ? `${name}_container` : `${name}_c${index}`;
        if (!/^[a-z][a-z0-9_]{0,47}$/.test(containerName)) throw fail('INVALID_SITE_PLUGIN', 'Captured container name is too long.');
        record.definition.elements[containerName] = { ...container, container: outerName };
        outerName = containerName;
      }
      record.definition.elements[name] = { ...element, container: outerName };
    } else record.definition.elements[name] = element;
    return this.store.propose(record.definition, { baseRevision: meta.baseRevision, sessionId: meta.sessionId ?? null, source: meta.source, reason: meta.reason || '', evidence: { observedOrigin: captured.origin, documentId: captured.documentId, frameId: captured.frameId } });
  }
  // Pre-mutation resolution failure. baseRevision is the compare-and-swap token (latest).
  // activeRevision is null when nothing is approved, and otherwise the active revision.
  drift(error, definition, record, tabId) {
    const elements = definition?.elements || {};
    const element = Object.hasOwn(elements, error.element) ? error.element : (error.element || 'unknown');
    const descriptor = elements[element];
    const activeRevision = record.local?.active?.revision ?? null;
    const baseRevision = record.local?.revision || record.revision;
    const reported = Array.isArray(error.payload?.signals) ? error.payload.signals : [];
    const signals = Array.isArray(descriptor?.signals) ? descriptor.signals.map((signal, index) => {
      const hit = reported.find(item => item && item.index === index);
      const row = { index, kind: signal.kind, required: signal.required === true, matched: hit?.matched === true };
      if (signal.kind === 'attribute' && typeof signal.name === 'string') row.attribute = signal.name;
      if ((signal.kind === 'role_name' || signal.kind === 'structural') && typeof signal.role === 'string') row.role = signal.role;
      return row;
    }) : [];
    const pluginId = definition.id;
    return {
      code: 'SITE_ELEMENT_DRIFT', element, pluginId, revision: activeRevision, resolutionCode: error.code, signals,
      repair: { tool: 'propose_site_element', pluginId, name: element, tabId, baseRevision, activeRevision, hint: `propose_site_element(${pluginId}, ${element}, ${tabId}, elementId, baseRevision=${baseRevision})` },
      message: `Element ${element} no longer resolves (${error.code}). The active revision stays unchanged and this run will not resume.`
    };
  }
  async proposePicked(args) {
    if (!/^[a-z][a-z0-9_]{0,47}$/.test(args.name) || ['constructor','prototype','__proto__'].includes(args.name)) throw fail('INVALID_SITE_PLUGIN', 'Invalid element name.');
    const record = this.store.get(args.pluginId, args.baseRevision);
    const captured = await this.state.contextCommand({ providerId: 'real', sessionId: null, bindingRevision: 0, executionContextId: null }, 'CAPTURE_DESCRIPTOR', { tabId: args.tabId, elementId: args.elementId, ...(Number.isInteger(args.frameId) && args.frameId > 0 ? { frameId: args.frameId } : {}) });
    if (!captured || captured.success === false) throw Object.assign(fail(captured?.code || 'COMMAND_FAILED', 'Picker capture was refused.'), { payload: captured });
    return this.proposalFromCapture(record, args.name, captured, { source: 'picker', reason: args.reason || 'Picked in the side panel', sessionId: null, baseRevision: args.baseRevision });
  }
  async call(session, tool, args, token) {
    const lane = session.invocationLane;
    const next = lane && args?.lane == null ? { ...args, lane } : args;
    const r = await this.command(session, tool, next, token);
    if (!r || r.success === false) throw Object.assign(fail(r?.code || 'COMMAND_FAILED', 'Browser command refused or interrupted.'), { payload: r });
    return r;
  }
  async tab(session, tabId, token) {
    if (tabId === undefined) throw fail('EXPLICIT_TAB_REQUIRED', 'Pass an explicit tabId.');
    const native = this.state.resolveTabHandle(session, tabId);
    const result = await this.call(session, 'list_tabs', {}, token);
    const tab = result.tabs?.find(t => {
      const id = t.id ?? t.tabId;
      return id === native || id === tabId;
    });
    if (!tab) throw fail('TAB_NOT_FOUND', 'Explicit tab is absent.');
    const context = contextFromUrl(tab.url);
    if (!context.origin || context.origin === 'null') throw fail('SITE_SCOPE_MISMATCH', 'Tab needs an HTTP(S) origin.');
    return { tabId: native, ...context };
  }
  availability(session, verb) {
    if (!this.state.isProviderHealthy(session.providerId)) return { available: false, code: 'PROVIDER_UNAVAILABLE' };
    const supported = this.state.effectiveCapabilities(session)?.supportedTools;
    const steps = Array.isArray(verb?.steps) ? verb.steps : [];
    const checks = [verb?.guards, verb?.postconditions, ...steps.map(s => [...(s.before || []), ...(s.after || []), ...(s.checks || [])])].flat().filter(Boolean);
    const required = new Set(['resolve_descriptor', 'list_tabs', 'inspect_element', 'read_field_value', ...steps.filter(s => s.tool).map(s => s.tool), ...checks.map(c => c.tool === 'resolve_target' ? 'resolve_descriptor' : c.tool)]);
    // JavaScript and file upload never become plugin steps, even if a provider advertises them elsewhere.
    const blocked = steps.map(s => s.tool).filter(tool => tool === 'evaluate_script' || tool === 'upload_file');
    const missing = [...new Set([...required].filter(tool => !Array.isArray(supported) || !supported.includes(tool)).concat(blocked))];
    if (missing.length) return { available: false, code: 'CAPABILITY_UNAVAILABLE', missing };
    return { available: true };
  }
  async catalog(session, tabId) {
    const tab = await this.tab(session, tabId), verbs = [];
    for (const local of this.store.list().plugins) {
      if (!local.active) continue;
      let record; try { record = this.store.active(local.id); } catch { continue; }
      if (!patternsAllow(tab.origin, tab.host, record.definition.siteScope).ok) continue;
      for (const [name, verb] of Object.entries(record.definition.verbs)) verbs.push({ name: `${local.id}.${name}`, pluginId: local.id, verb: name, title: verb.description, inputSchema: { type: 'object', properties: Object.fromEntries(Object.entries(verb.params).map(([k, p]) => [k, Object.fromEntries(Object.entries(p).filter(([key]) => !['required','sensitive','allowSecret'].includes(key)))])), required: Object.keys(verb.params).filter(k => verb.params[k].required), additionalProperties: false }, source: 'site-plugin', origin: tab.origin, revision: record.revision, digest: record.digest, effects: verb.steps.filter(s => mutations.has(s.tool)).map(s => s.tool), availability: this.availability(session, verb) });
    }
    if (!this.native) return { success: true, catalogRevision: this.state.sitePluginCatalogRevision || 0, provider: session.providerId, verbs };
    const discovered = await this.discoverNative(session, tab);
    const nativeVerbs = discovered.tools.map(record => this.nativeVerb(record, tab.origin)).filter(verb => verb.reviewState !== 'rejected');
    const preferred = nativeVerbs.filter(verb => verb.runnable);
    const pending = nativeVerbs.filter(verb => !verb.runnable);
    return { success: true, catalogRevision: this.state.sitePluginCatalogRevision || 0, provider: session.providerId, verbs: [...preferred, ...verbs, ...pending], webmcp: discovered.webmcp };
  }
  async test(session, args) {
    const record = this.store.get(args.pluginId, args.revision), verb = record.definition.verbs[args.verb];
    if (!verb) throw fail('VERB_NOT_FOUND', 'Unknown verb.');
    const params = bindParameters(verb, args.params), report = { success: true, dryRun: true, revision: record.revision, digest: record.digest, availability: this.availability(session, verb), steps: [], postconditions: 'structurally_valid_untested', limitations: ['No click, type, focus, navigation, scripts or native tools.', 'Future controls may be unavailable until a prior step executes.', 'Optional conditions are judged on the current page. A condition a prior step might change is undetermined when its element is not visible yet.'] };
    if (!report.availability.available) return report;
    const tab = await this.tab(session, args.tabId);
    if (!patternsAllow(tab.origin, tab.host, record.definition.siteScope).ok) throw fail('SITE_SCOPE_MISMATCH', 'Tab is outside scope.');
    const driftCodes = new Set(['ELEMENT_NOT_FOUND', 'ELEMENT_AMBIGUOUS', 'ELEMENT_SIGNAL_CONFLICT']);
    let driftError = null;
    const remember = error => { if (!driftError && driftCodes.has(error?.code)) driftError = error; };
    const dryCheck = async c => {
      try {
        const r = await this.resolve(session, record.definition, c.element, params, args.tabId);
        const result = c.tool === 'resolve_target' ? { ...r, unique: true } : await this.call(session, c.tool, { tabId: args.tabId, frameId: r.frameId, ...(c.tool === 'get_page_text' ? { selector: '[data-browserctrl-id="' + r.elementId + '"]', maxChars: 200000 } : { id: r.elementId }) });
        const actual = getPath(result, c.path), expected = c.op === 'exists' ? undefined : bindValue(c.value, params);
        if (result.truncated || result.totalCharsExact === false) return { status: 'failed', code: 'INCOMPLETE_CHECK_EVIDENCE' };
        const ok = c.op === 'exists' ? actual !== undefined && actual !== null : c.op === 'equals' ? !emptyContentEditableBlocked(c, result, expected) && canonicalJSON(actual) === canonicalJSON(expected) : typeof actual === 'string' && (c.op === 'includes' ? actual.includes(expected) : !actual.includes(expected));
        return { status: ok ? 'passed' : 'failed', ...(ok ? {} : { code: 'CHECK_FAILED' }) };
      } catch (error) { remember(error.element ? error : Object.assign(error, { element: c.element })); return { status: 'failed', code: error.code }; }
    };
    report.guards = await Promise.all(verb.guards.map(dryCheck));
    report.success = report.guards.every(g => g.status === 'passed');
    report.initialBefore = verb.steps[0].before ? await Promise.all(verb.steps[0].before.map(dryCheck)) : [];
    let reachedAction = false;
    const dryOptional = async when => {
      try {
        await this.resolve(session, record.definition, when.element, params, args.tabId);
        return when.state === 'visible' ? 'would_run' : 'would_skip';
      } catch (error) {
        const tagged = error.element ? error : Object.assign(error, { element: when.element });
        // A missing condition may be changed by an earlier step. Ambiguity on the condition is drift, including a weak look-alike.
        if (tagged.code === 'ELEMENT_NOT_FOUND') return !reachedAction ? (when.state === 'visible' ? 'would_skip' : 'would_run') : 'undetermined';
        remember(tagged);
        return 'undetermined';
      }
    };
    for (const step of verb.steps) {
      const optional = step.optional === true ? await dryOptional(step.when) : undefined;
      const mark = row => optional ? { ...row, optional } : row;
      if (optional === 'would_skip') { report.steps.push(mark({ key: step.key, target: 'skipped' })); continue; }
      if (!step.element) { report.steps.push(mark({ key: step.key, checks: 'structurally_valid_untested' })); continue; }
      try { await this.resolve(session, record.definition, step.element, params, args.tabId); report.steps.push(mark({ key: step.key, target: 'resolved', before: 'untested', after: 'untested' })); reachedAction = true; }
      catch (error) {
        const tagged = error.element ? error : Object.assign(error, { element: step.element });
        const laterMiss = reachedAction && (tagged.code === 'ELEMENT_NOT_FOUND' || acceptanceMiss(tagged));
        if (!laterMiss) remember(tagged);
        report.steps.push(mark({ key: step.key, target: laterMiss || !driftCodes.has(tagged.code) ? 'deferred_until_step' : 'unresolved', code: tagged.code }));
      }
    }
    if (driftError) {
      const drifted = this.drift(driftError, record.definition, record, args.tabId);
      report.success = false; report.code = drifted.code; report.dispatched = false; report.element = drifted.element; report.resolutionCode = drifted.resolutionCode; report.signals = drifted.signals; report.repair = drifted.repair; report.pluginId = record.definition.id;
    }
    return maskPluginResult(report);
  }
  async resolve(session, definition, name, params, tabId, token) {
    const compiled = compileDescriptor(definition, name, params);
    let r;
    try { r = await this.call(session, 'resolve_descriptor', { ...compiled, tabId }, token); }
    catch (error) { error.element = name; throw error; }
    if (typeof r.elementId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(r.elementId) || typeof r.documentId !== 'string' || !r.documentId || !Number.isInteger(r.frameId) || r.frameId < 0 || !Number.isFinite(r.score) || !Array.isArray(r.families)) throw fail('INVALID_RESOLUTION_RECEIPT', 'Descriptor response lacks fresh document identity.');
    if (compiled.frame.kind === 'top' && r.frameId !== 0) throw fail('DOCUMENT_CHANGED', 'Top descriptor resolved in another frame.');
    return { ...r, frame: compiled.frame };
  }
  async run(session, args) {
    const tabId = this.state.resolveTabHandle(session, args.tabId), key = `${session.providerId}:${tabId}`;
    const previous = this.tabs.get(key) || Promise.resolve();
    let release; const barrier = new Promise(r => { release = r; }); this.tabs.set(key, barrier);
    await previous;
    try { return await this.execute(session, args); }
    finally { release(); if (this.tabs.get(key) === barrier) this.tabs.delete(key); }
  }
  async execute(session, args) {
    const run = { runId: randomUUID(), pluginId: args.pluginId, verb: args.verb, sessionId: session.sessionId, tabId: args.tabId, state: 'running', success: false, completedSteps: 0, dispatched: false, events: [] };
    this.active.add(run.runId); this.activeRuns.set(run.runId, session.sessionId);
    let params = {}, token, inDispatch = false, uncertain, lastMutation, record, definition;
    const maskedRun = () => ({ ...run, ...(run.error ? { error: maskPluginResult(run.error, params) } : {}), ...(run.refusal ? { refusal: maskPluginResult(run.refusal, params) } : {}), ...(run.diagnostic ? { diagnostic: maskPluginResult(run.diagnostic, params) } : {}) });
    const persist = () => {
      const journal = maskedRun();
      // Candidate names stay in the immediate untrusted response, not history.
      if (journal.diagnostic) journal.diagnostic = { candidateCount: journal.diagnostic.candidateCount };
      this.store.saveRun(journal);
    };
    try {
      token = this.state.beginSitePluginExecution(session);
      record = this.store.active(args.pluginId); definition = record.definition; const verb = definition.verbs[args.verb];
      if (!verb) throw fail('VERB_NOT_FOUND', 'Unknown verb.');
      const available = this.availability(session, verb); if (!available.available) throw Object.assign(fail(available.code, 'Required plugin capabilities are unavailable.'), { missing: available.missing });
      params = bindParameters(verb, args.params);
      run.revision = record.revision; run.digest = record.digest; run.parameters = Object.fromEntries(Object.keys(params).map(k => [k, '[REDACTED]']));
      const pin = { providerId: session.providerId, bindingRevision: session.bindingRevision, executionContextId: session.executionContextId, generation: this.state.providers.get(session.providerId)?.connectionGeneration };
      run.binding = pin;
      const start = await this.tab(session, args.tabId, token); run.origin = start.origin;
      const lease = this.state.leasesFor(session.providerId).get(start.tabId);
      if (!lease || lease.sessionId !== session.sessionId || lease.expiresAt <= Date.now()) throw fail('TAB_LEASE_REQUIRED', 'The caller must already own a live lease on the explicit tab.');
      if ((lease.lane || '') !== (session.invocationLane || '')) throw fail('LANE_TAB_MISMATCH', `that tab is held by ${lease.lane ? `lane ${lease.lane}` : 'the default lane'}`);
      const documents = new Map(), elementFrames = new Map(), identities = new Map(), initial = new Map();
      const verifyBinding = () => {
        if (session.providerId !== pin.providerId || session.bindingRevision !== pin.bindingRevision || session.executionContextId !== pin.executionContextId || this.state.providers.get(session.providerId)?.connectionGeneration !== pin.generation || !this.state.getSession(session.sessionId)) throw fail('PROVIDER_CHANGED', 'Pinned caller context changed.');
        const admission = this.state.browserExecutionAdmission(session, token); if (admission) throw fail(admission.code, admission.message);
        const capabilities = this.availability(session, verb); if (!capabilities.available) throw Object.assign(fail(capabilities.code, 'Plugin capabilities changed.'), { missing: capabilities.missing });
        const active = this.store.active(args.pluginId); if (active.revision !== record.revision || active.digest !== record.digest) throw fail('PLUGIN_REVISION_CHANGED', 'Active revision changed.');
        const own = this.state.leasesFor(session.providerId).get(start.tabId); if (!own || own.sessionId !== session.sessionId || own.expiresAt <= Date.now()) throw fail('TAB_LEASE_REQUIRED', 'Caller lease expired or changed.');
        if ((own.lane || '') !== (session.invocationLane || '')) throw fail('LANE_TAB_MISMATCH', `that tab is held by ${own.lane ? `lane ${own.lane}` : 'the default lane'}`);
      };
      let waitBudget = null;
      const withBudget = async (budget, fn) => {
        const previous = waitBudget;
        waitBudget = budget;
        try { return await fn(); }
        finally { waitBudget = previous; }
      };
      const automationPaused = () => this.state.providers.get(session.providerId)?.status?.paused === true;
      const target = async name => {
        const once = async () => {
          verifyBinding();
          const r = await this.resolve(session, definition, name, params, args.tabId, token);
          if (elementFrames.has(name) && elementFrames.get(name) !== r.frameId) throw fail('DOCUMENT_CHANGED', 'Pinned descriptor frame changed.');
          elementFrames.set(name, r.frameId);
          const previous = documents.get(r.frameId);
          if (previous && previous !== r.documentId) throw fail('DOCUMENT_CHANGED', 'Pinned document changed.');
          documents.set(r.frameId, r.documentId); run.documents = Object.fromEntries(documents);
          return r;
        };
        // Poll only a missing target, and only under an open step or condition budget. A present element returns on the first resolve.
        if (!waitBudget) return once();
        const started = Date.now();
        const until = started + waitBudget.remaining;
        let delayed = false;
        try {
          for (;;) {
            try { return await once(); }
            catch (error) {
              if (error.code !== 'ELEMENT_NOT_FOUND') throw error;
              if (Date.now() >= until) throw error;
              delayed = true;
              verifyBinding();
              if (automationPaused()) throw fail('AUTOMATION_PAUSED', 'Automation is paused.');
              const next = Math.min(until, Date.now() + RESOLVE_POLL_MS);
              while (Date.now() < next) {
                const left = next - Date.now();
                if (left <= 0) break;
                await sleep(Math.min(25, left));
                verifyBinding();
                if (automationPaused()) throw fail('AUTOMATION_PAUSED', 'Automation is paused.');
              }
            }
          }
        } finally {
          if (delayed) {
            const spent = Math.min(waitBudget.remaining, Math.max(0, Date.now() - started));
            waitBudget.remaining -= spent;
            waitBudget.used += spent;
          }
        }
      };
      const runtime = r => ({ tabId: args.tabId, frameId: r.frameId, sitePlugin: { runId: run.runId, pluginId: run.pluginId, revision: run.revision, digest: run.digest, origin: start.origin, documentId: r.documentId, frameId: r.frameId, siteScope: definition.siteScope, frameScope: r.frame.kind === 'iframe' ? r.frame.siteScope : definition.siteScope } });
      const read = async c => {
        const r = await target(c.element);
        if (c.tool === 'resolve_target') return { ...r, unique: true };
        const selector = `[data-browserctrl-id="${r.elementId}"]`;
        const args = runtime(r); args.sitePlugin.readPath = c.path;
        return this.call(session, c.tool, { ...args, ...(c.tool === 'get_page_text' ? { selector, maxChars: 200000 } : { id: r.elementId }) }, token);
      };
      const textValue = (result, c) => {
        const v = getPath(result, c.path);
        if (result.truncated || result.totalCharsExact === false || typeof v !== 'string') throw fail('INCOMPLETE_CHECK_EVIDENCE', 'Text evidence is truncated or absent.');
        return v;
      };
      const evaluate = async (checks, baseline = initial) => {
        for (const c of checks) {
          const r = await read(c), actual = getPath(r, c.path), expected = c.op === 'exists' ? undefined : bindValue(c.value, params);
          if (typeof actual === 'string' && (r.truncated || r.totalCharsExact === false)) throw fail('INCOMPLETE_CHECK_EVIDENCE', 'Comparison evidence is incomplete.');
          let ok = false;
          if (c.op === 'exists') ok = actual !== undefined && actual !== null;
          if (c.op === 'equals') ok = !emptyContentEditableBlocked(c, r, expected) && canonicalJSON(actual) === canonicalJSON(expected);
          if (c.op === 'includes' || c.op === 'excludes') { const text = textValue(r, c); ok = c.op === 'includes' ? text.includes(expected) : !text.includes(expected); }
          if (c.op === 'newIncludes') { const text = textValue(r, c), old = baseline.get(keyOf(c)); ok = typeof old === 'string' && expected.length > 0 && text.length > old.length && text.startsWith(old) && text.slice(old.length).includes(expected); }
          if (!ok) throw fail('CHECK_FAILED', `Plugin check failed (${c.tool}.${c.path}, ${c.op}).`);
        }
      };
      const safety = async () => {
        verifyBinding(); const current = await this.tab(session, args.tabId, token);
        if (current.origin !== start.origin || !patternsAllow(current.origin, current.host, definition.siteScope).ok) throw fail('SITE_SCOPE_MISMATCH', 'Pinned tab origin changed or is outside scope.');
        for (const name of verb.identityElements) {
          const r = await read({ tool: 'read_field_value', element: name, path: 'value' });
          if (r.truncated || !Object.hasOwn(r, 'value')) throw fail('IDENTITY_UNAVAILABLE', 'Identity read is incomplete.');
          const value = hash(r.value); if (identities.has(name) && identities.get(name) !== value) throw fail('IDENTITY_CHANGED', 'Pinned record identity changed.'); identities.set(name, value);
        }
        run.identities = Object.fromEntries(identities);
      };
      await safety(); await evaluate(verb.guards);
      for (const c of verb.postconditions.filter(c => c.op === 'newIncludes')) initial.set(keyOf(c), textValue(await read(c), c));
      persist();
      const retried = new Set();
      for (const step of verb.steps) {
        run.stepKey = step.key; run.dispatched = false; inDispatch = false; uncertain = undefined;
        const budgetMs = stepWaitMs(step);
        const stepBudget = { remaining: budgetMs, used: 0 };
        const conditionBudget = { remaining: Math.min(CONDITION_WAIT_MS, budgetMs), used: 0 };
        const recordWait = () => {
          const waitedMs = conditionBudget.used + stepBudget.used;
          if (waitedMs > 0 && !run.events.some(event => event.phase === 'wait' && event.stepKey === step.key)) run.events.push({ stepKey: step.key, phase: 'wait', waitedMs, at: new Date().toISOString() });
        };
        try {
        if (step.optional === true) {
          if (step.when?.state !== 'visible' && step.when?.state !== 'absent') throw fail('INVALID_SITE_PLUGIN', 'Optional condition state is invalid.');
          let present = false;
          try {
            await withBudget(conditionBudget, () => target(step.when.element));
            present = true;
          } catch (error) {
            if (error.code !== 'ELEMENT_NOT_FOUND') throw error;
          }
          const matched = step.when.state === 'visible' ? present : !present;
          if (!matched) {
            recordWait();
            run.events.push({ stepKey: step.key, phase: 'skipped', skipped: true, waitedMs: conditionBudget.used + stepBudget.used, at: new Date().toISOString() });
            run.completedSteps++;
            persist();
            continue;
          }
        }
        if (step.checks) { await withBudget(stepBudget, () => evaluate(step.checks)); recordWait(); run.completedSteps++; persist(); continue; }
        await safety();
        await withBudget(stepBudget, () => evaluate(step.before || []));
        const baseline = new Map();
        for (const c of step.after.filter(c => c.op === 'newIncludes')) baseline.set(keyOf(c), textValue(await read(c), c));
        // Resolve after all checks; inspect the fresh handle used by dispatch. The stale retry below resolves once, outside this budget.
        await safety(); const fresh = await withBudget(stepBudget, () => target(step.element));
        const dispatchStep = async (resolved, retrying) => {
          let navigation = false;
          if (step.tool === 'click_element') {
            const info = await this.call(session, 'inspect_element', { ...runtime(resolved), id: resolved.elementId }, token);
            if (info.tag === 'a' || info.href || info.attributes?.href) {
              const destination = info.href || info.attributes?.href;
              let url; try { url = new URL(destination, start.origin); } catch { throw fail('DESTINATION_NOT_ALLOWED', 'Link destination is invalid.'); }
              if (!destination || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || !patternsAllow(url.origin, url.host, definition.siteScope).ok) throw fail('DESTINATION_NOT_ALLOWED', 'Link destination is outside scope.');
              navigation = verb.identityElements.length === 0;
            }
          }
          verifyBinding();
          const selector = `[data-browserctrl-id="${resolved.elementId}"]`;
          const callArgs = { ...bindValue(step.args, params), ...runtime(resolved), ...(step.tool.startsWith('wait_') ? { selector } : { id: resolved.elementId }) };
          if (step.tool === 'click_element') callArgs.sitePlugin.checkLinkDestination = true;
          run.events.push({ stepKey: step.key, tool: step.tool, phase: 'before_dispatch', documentId: resolved.documentId, frameId: resolved.frameId, origin: start.origin, identities: { ...run.identities }, at: new Date().toISOString(), ...(retrying ? { retry: true } : {}) });
          run.dispatched = true; inDispatch = true; uncertain = step.key; if (mutations.has(step.tool)) lastMutation = step.key; persist(); // durable intent precedes the wire
          try { await this.call(session, step.tool, callArgs, token); }
          catch (error) {
            if (error.code === 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION' || error.payload?.dispatched === false) { run.dispatched = false; inDispatch = false; uncertain = undefined; }
            // One re-resolve when the handle was replaced before the action. Never retry a dispatched mutation.
            if (error.code === 'STALE_ELEMENT' && error.payload?.dispatched === false && !retried.has(step.key)) {
              retried.add(step.key);
              run.events.push({ stepKey: step.key, tool: step.tool, phase: 'stale_retry', at: new Date().toISOString() });
              persist();
              await safety();
              return dispatchStep(await target(step.element), true);
            }
            throw error;
          }
          return navigation;
        };
        const navigation = await dispatchStep(fresh, false);
        // An approved link click in a navigation verb may replace the document.
        // Rebind only after its successful result and an observed scoped origin;
        // identity-pinned verbs never receive this exception.
        if (navigation) {
          verifyBinding();
          const current = await this.tab(session, args.tabId, token);
          if (!patternsAllow(current.origin, current.host, definition.siteScope).ok) throw fail('SITE_SCOPE_MISMATCH', 'Navigation left approved scope.');
          start.origin = current.origin; start.host = current.host;
          documents.clear(); elementFrames.clear(); run.documents = {}; run.finalOrigin = current.origin;
          run.events.push({ stepKey: step.key, phase: 'navigation_repin', origin: current.origin, at: new Date().toISOString() });
          persist();
        }
        // Successful dispatch still needs after evidence before it is certain. Waiting here reads; it does not dispatch again.
        await withBudget(stepBudget, () => evaluate(step.after, baseline));
        inDispatch = false; uncertain = undefined; run.dispatched = false; run.completedSteps++;
        recordWait();
        run.events.push({ stepKey: step.key, tool: step.tool, phase: 'verified', at: new Date().toISOString() }); persist();
        } catch (error) { recordWait(); throw error; }
      }
      inDispatch = !!lastMutation; uncertain = lastMutation; run.dispatched = inDispatch; persist();
      await safety(); await evaluate(verb.postconditions);
      inDispatch = false; run.dispatched = false;
      run.state = 'completed'; run.success = true; run.verified = true;
    } catch (error) {
      run.state = inDispatch ? 'needs_review' : 'blocked'; run.dispatched = inDispatch; run.code = error.code || 'RUN_FAILED'; run.error = error.message;
      if (inDispatch) run.uncertainAction = uncertain;
      if (error.element) run.element = error.element;
      if (error.missing) run.missing = error.missing;
      if (['ELEMENT_AMBIGUOUS','ELEMENT_SIGNAL_CONFLICT','ELEMENT_NOT_FOUND'].includes(error.code)) {
        run.healingAllowed = !inDispatch;
        run.diagnostic = boundedDiagnostic(error.payload?.diagnostic);
        // After a dispatched mutation the run stays needs_review. Drift is only a pre-mutation block, and it is never resumed.
        if (!inDispatch && !lastMutation && definition && error.element) {
          const drifted = this.drift(error, definition, record, args.tabId);
          run.code = drifted.code; run.error = drifted.message; run.element = drifted.element; run.resolutionCode = drifted.resolutionCode; run.signals = drifted.signals; run.repair = drifted.repair;
        }
      }
      if (error.code === 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION') {
        run.refusal = error.payload;
        run.error = error.payload?.error || error.message;
      }
    } finally {
      try { persist(); } finally { if (token) this.state.endSitePluginExecution(session, token); this.active.delete(run.runId); this.activeRuns.delete(run.runId); }
    }
    return maskedRun();
  }
  async discoverNative(session, tab) {
    if (!this.native || session.providerId !== 'real') return { tools: [], webmcp: { supported: false, code: 'CAPABILITY_UNAVAILABLE', missing: ['webmcp'] } };
    let outcome;
    try { outcome = await this.command(session, 'discover_webmcp', { tabId: tab.tabId, fromOrigins: this.native.listingOrigins(tab.origin) }); }
    catch { outcome = null; }
    if (!outcome || outcome.supported !== true || outcome.success === false) {
      return { tools: [], webmcp: outcome?.code === 'BLOCKED_BY_ORIGIN_POLICY' ? { supported: false, code: 'BLOCKED_BY_ORIGIN_POLICY' } : { supported: false, code: 'CAPABILITY_UNAVAILABLE', missing: ['webmcp'] } };
    }
    let tools = [];
    try { tools = this.native.observe(Array.isArray(outcome.tools) ? outcome.tools : [], tab.origin); }
    catch { tools = []; }
    return { tools, webmcp: { supported: true, world: outcome.world === 'MAIN' ? 'MAIN' : 'ISOLATED' } };
  }
  nativeVerb(record, tabOrigin) {
    const runnable = this.native.runnable(record, tabOrigin);
    const verb = {
      name: record.name, title: record.title, description: record.description, inputSchema: record.inputSchema,
      source: 'webmcp', origin: record.origin, frameOrigin: record.frameOrigin, annotations: record.annotations,
      declarative: record.declarative === true, schemaFingerprint: record.schemaFingerprint, reviewState: record.state,
      runnable, crossOrigin: record.crossOrigin === true
    };
    if (!runnable) verb.code = record.state === 'needs_review' || record.uncertain ? 'NATIVE_TOOL_NEEDS_REVIEW' : record.state === 'disabled' ? 'NATIVE_TOOL_DISABLED' : 'NATIVE_TOOL_UNREVIEWED';
    return verb;
  }
  nativeRefusal(record) {
    if (!record) return { success: false, code: 'NATIVE_TOOL_UNREVIEWED', reviewState: 'discovered', runnable: false, dispatched: false };
    if (record.uncertain === true) return { success: false, state: 'needs_review', code: 'NATIVE_TOOL_NEEDS_REVIEW', dispatched: true, retry: false };
    if (record.state === 'disabled') return { success: false, code: 'NATIVE_TOOL_DISABLED', reviewState: 'disabled', dispatched: false };
    if (record.state === 'needs_review') return { success: false, state: 'needs_review', code: 'NATIVE_TOOL_NEEDS_REVIEW', dispatched: false, retry: false };
    if (record.state !== 'approved') return { success: false, code: 'NATIVE_TOOL_UNREVIEWED', reviewState: record.state, runnable: false, dispatched: false };
    return null;
  }
  async runNative(session, args) {
    if (!this.native || session.providerId !== 'real') return { success: false, code: 'CAPABILITY_UNAVAILABLE', missing: ['webmcp'], dispatched: false };
    const origin = safeToolOrigin(args.origin);
    const name = typeof args.name === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(args.name) && !['constructor', 'prototype', '__proto__'].includes(args.name) ? args.name : null;
    if (!origin || !name) return { success: false, code: 'INVALID_NATIVE_TOOL', dispatched: false };
    let input;
    try { input = validateNativeArguments(args.arguments); }
    catch (error) { return { success: false, code: error.code || 'INVALID_NATIVE_TOOL', error: error.message, dispatched: false }; }
    let nativeId;
    try { nativeId = this.state.resolveTabHandle(session, args.tabId); }
    catch (error) { return { success: false, code: error.code || 'INVALID_TAB_HANDLE', error: error.message, dispatched: false }; }
    const lease = this.state.leasesFor(session.providerId).get(nativeId);
    if (!lease || lease.sessionId !== session.sessionId || !(lease.expiresAt > Date.now())) {
      return { success: false, code: 'TAB_LEASE_REQUIRED', dispatched: false, error: 'Native tools require an existing lease on the explicit tab.' };
    }
    let tab;
    try { tab = await this.tab(session, args.tabId); }
    catch (error) { return { success: false, code: error.code || 'TAB_NOT_FOUND', error: error.message, dispatched: false }; }
    let record;
    try { record = this.native.read(origin, name); }
    catch { return { success: false, code: 'NATIVE_TOOL_DIGEST_MISMATCH', dispatched: false }; }
    const blocked = this.nativeRefusal(record);
    if (blocked) return blocked;
    const fresh = await this.discoverNative(session, tab);
    if (fresh.webmcp.supported !== true) return { success: false, code: fresh.webmcp.code || 'CAPABILITY_UNAVAILABLE', ...(fresh.webmcp.missing ? { missing: fresh.webmcp.missing } : {}), dispatched: false };
    try { record = this.native.read(origin, name); }
    catch { return { success: false, code: 'NATIVE_TOOL_DIGEST_MISMATCH', dispatched: false }; }
    const again = this.nativeRefusal(record);
    if (again) return again;
    if (!this.native.runnable(record, tab.origin)) {
      if (record.crossOrigin && record.crossOriginPermission !== true) return { success: false, code: 'CROSS_ORIGIN_PERMISSION_REQUIRED', dispatched: false };
      if (record.topOrigin !== tab.origin || record.schemaFingerprint !== record.approvedFingerprint) return { success: false, state: 'needs_review', code: 'NATIVE_TOOL_NEEDS_REVIEW', dispatched: false, retry: false };
      return { success: false, code: 'NATIVE_TOOL_NEEDS_REVIEW', dispatched: false };
    }
    const annotations = record.approvedSnapshot?.annotations || record.annotations;
    const sensitive = nativeToolIsSensitive(annotations);
    if (sensitive && this.state.extensionStatus?.paused === true) return { success: false, code: 'AUTOMATION_PAUSED', dispatched: false };
    let outcome;
    try {
      outcome = await this.command(session, 'invoke_webmcp', {
        tabId: tab.tabId, origin: record.origin, name: record.name, fingerprint: record.approvedFingerprint,
        arguments: input, timeoutMs: 10000, sensitive, confirmSensitive: args.confirmSensitive === true,
        annotations, fromOrigins: record.crossOrigin ? [record.origin] : []
      });
    } catch {
      this.native.markUncertain(record.origin, record.name);
      return { success: false, state: 'needs_review', code: 'NATIVE_TOOL_FAILED', dispatched: true, retry: false, recoveryHint: 'The native tool invocation is uncertain and needs review. Do not retry it and do not send a local site verb in its place.' };
    }
    if (outcome?.success === true) {
      const bounded = boundNativeResult(outcome.result);
      return { success: true, source: 'webmcp', origin: record.origin, name: record.name, dispatched: true, result: maskPluginResult(bounded.result, input), ...(bounded.truncated ? { truncated: true } : {}) };
    }
    const code = outcome?.code || 'NATIVE_TOOL_FAILED';
    const preDispatch = new Set(['SENSITIVE_ACTION_REQUIRES_CONFIRMATION', 'AUTOMATION_PAUSED', 'BLOCKED_BY_ORIGIN_POLICY', 'FINGERPRINT_MISMATCH', 'NATIVE_TOOL_NOT_FOUND', 'RECORDING_TAB_PROTECTED', 'GATE_PROBE_FAILED', 'CAPABILITY_UNAVAILABLE', 'UNSUPPORTED_TOOL', 'PROVIDER_UNAVAILABLE', 'EXPLICIT_TAB_REQUIRED', 'SECRET_ORIGIN_MISMATCH', 'TARGET_TAB_NOT_FOUND']);
    if (outcome?.dispatched !== true && (outcome?.dispatched === false || preDispatch.has(code))) {
      if (code === 'FINGERPRINT_MISMATCH') return { success: false, state: 'needs_review', code: 'NATIVE_TOOL_NEEDS_REVIEW', dispatched: false, retry: false };
      return { success: false, code, dispatched: false, ...(outcome?.error ? { error: outcome.error } : {}), ...(outcome?.recoveryHint ? { recoveryHint: outcome.recoveryHint } : {}) };
    }
    this.native.markUncertain(record.origin, record.name);
    return { success: false, state: 'needs_review', code, dispatched: true, retry: false, recoveryHint: 'The native tool invocation is uncertain and needs review. Do not retry it and do not send a local site verb in its place.' };
  }
}
