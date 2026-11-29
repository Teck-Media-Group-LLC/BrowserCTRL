// Declarative, broker-owned automations. No eval, shell, or embedded scripts.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { checkFlowPlaceholders } from './secrets.js';

const READ = new Set(['get_page_text', 'get_page_snapshot', 'find_elements', 'inspect_element', 'read_field_value', 'resolve_target']);
const ACTIONS = new Set(['click_element', 'set_checkbox', 'select_option', 'type_text', 'press_key', 'wait_for_text', 'wait_for_selector']);
const ARGUMENTS = {
  click_element:['query','inputMode','button','clickCount'], set_checkbox:['query','checked','inputMode'],
  select_option:['query','value','label','index','inputMode'], type_text:['query','text','mode','inputMode'],
  press_key:['query','key','inputMode'], wait_for_text:['text','state','selector','timeoutMs'], wait_for_selector:['selector','timeoutMs'],
  get_page_text:['selector','maxChars'], get_page_snapshot:[], find_elements:['query','limit'], read_field_value:['query'], resolve_target:['target']
};
const NAME = /^[a-z0-9][a-z0-9-]{1,63}$/;
const forbidden = new Set(['__proto__', 'constructor', 'prototype', 'confirmSensitive', 'tabId', 'windowId', 'frameId', 'frameSelector', 'id', 'idempotencyKey']);
const RUN_STATES = new Set(['ready', 'running', 'paused', 'completed', 'canceled', 'needs_review', 'needs_agent', 'blocked']);
const RECOVERY_FIELDS = new Set(['key', 'label', 'tool', 'target', 'args', 'after', 'before']);
const TARGET_CONTAINER_KEYS = new Set(['selector', 'role', 'name', 'contains']);
const TARGET_ELEMENT_KEYS = new Set(['selector', 'role', 'name', 'label', 'tag', 'destinationHost', 'attributes']);
const STABLE_ATTRIBUTE = /^(?:data-[a-zA-Z0-9:_-]+|aria-[a-zA-Z0-9:_-]+|name|type|autocomplete|title)$/;
const fail = (code, message) => Object.assign(new Error(message), { code });
const clone = value => JSON.parse(JSON.stringify(value));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function ensure(ok, message) { if (!ok) throw fail('INVALID_AUTOMATION', message); }
function clean(value, depth = 0) {
  ensure(depth < 20, 'Definition is nested too deeply.');
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    ensure(!forbidden.has(key), `Runtime/security argument ${key} cannot be stored in a portable definition.`);
    clean(child, depth + 1);
  }
}
function validTargetText(value, max = 1000) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}
function validateTargetDescriptor(target) {
  ensure(target && typeof target === 'object' && !Array.isArray(target) &&
    Object.keys(target).length === 2 && target.container && target.element, 'Resolved targets need container and element descriptors.');
  const valid = (spec, keys) => spec && typeof spec === 'object' && !Array.isArray(spec) &&
    Object.keys(spec).length > 0 && Object.keys(spec).every(key => keys.has(key)) &&
    Object.entries(spec).every(([key, value]) => {
      if (key === 'contains') return Array.isArray(value) && value.length > 0 && value.length <= 10 && value.every(item => validTargetText(item, 500));
      if (key === 'attributes') return value && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length > 0 && Object.keys(value).length <= 10 &&
        Object.entries(value).every(([name, item]) => STABLE_ATTRIBUTE.test(name) && validTargetText(item, 500));
      return validTargetText(value);
    });
  ensure(valid(target.container, TARGET_CONTAINER_KEYS) && (target.container.selector || target.container.role),
    'Resolved target containers need a selector or role with bounded exact constraints.');
  ensure(valid(target.element, TARGET_ELEMENT_KEYS), 'Resolved target elements need bounded exact constraints.');
}
function validateResolve(resolve, tool) {
  ensure(resolve && typeof resolve === 'object' && !Array.isArray(resolve) &&
    Object.keys(resolve).every(key => ['target', 'preflight'].includes(key)) && resolve.target,
  'Resolved actions need a target descriptor.');
  ensure(['click_element', 'set_checkbox', 'select_option', 'type_text', 'press_key'].includes(tool),
    'Resolved targets are available only for element-targeting actions.');
  ensure(resolve.preflight === undefined || resolve.preflight === true,
    'Resolved target preflight must be true when supplied.');
  validateTargetDescriptor(resolve.target);
}
function checkRule(rule, bindings) {
  ensure(rule && READ.has(rule.tool) && bindings[rule.target], 'Check needs a supported read tool and declared target.');
  ensure(typeof rule.path === 'string' && /^[a-zA-Z0-9_.]+$/.test(rule.path), 'Check needs a result path.');
  ensure(!rule.path.split('.').some(p => ['__proto__', 'constructor', 'prototype'].includes(p)), 'Unsafe result path.');
  ensure(['equals', 'includes', 'excludes', 'exists'].includes(rule.op), 'Check op must be equals, includes, excludes or exists.');
  ensure(rule.op === 'exists' || Object.hasOwn(rule, 'value'), 'Check needs a value.');
  ensure(!['includes', 'excludes'].includes(rule.op) || typeof rule.value === 'string', `${rule.op} needs a string.`);
  ensure(rule.args && typeof rule.args === 'object' && !Array.isArray(rule.args), 'Check needs args.');
  ensure(rule.tool !== 'inspect_element', 'Portable checks cannot use transient element IDs.');
  validateArgs(rule.tool, rule.args);
  if (rule.tool === 'resolve_target') validateTargetDescriptor(rule.args.target);
  ensure(rule.tool !== 'read_field_value' || (typeof rule.args.query === 'string' && rule.args.query.length > 0), 'Portable field checks need a semantic query.');
  if (rule.choose !== undefined) {
    ensure(rule.tool === 'read_field_value' && typeof rule.args.query === 'string' && rule.args.query.length > 0, 'Candidate selection is supported for semantic field reads.');
    ensure(rule.choose && typeof rule.choose === 'object' && !Array.isArray(rule.choose) &&
      Object.keys(rule.choose).length > 0 && Object.entries(rule.choose).every(([key, value]) =>
        ['tag', 'role', 'label', 'context'].includes(key) && typeof value === 'string' && value.length > 0),
    'Unsupported candidate discriminator.');
  }
}
function validateArgs(tool,args) {
  ensure(Object.keys(args).every(k => ARGUMENTS[tool]?.includes(k)), `Unsupported argument for ${tool}.`);
  ensure(args.timeoutMs === undefined || (Number.isInteger(args.timeoutMs) && args.timeoutMs >= 0 && args.timeoutMs <= 10000), 'Wait timeout must be 0–10000ms.');
  ensure(args.inputMode === undefined || ['trusted','synthetic'].includes(args.inputMode), 'Invalid input mode.');
}
export function validateAutomation(flow) {
  checkFlowPlaceholders(flow);
  ensure([1, 2].includes(flow?.flowFormat) && flow.executionMode === 'automation-v1', 'Only explicit automation-v1 definitions are executable; agent-guided flows require conversion.');
  ensure(NAME.test(flow.name || ''), 'Use a lowercase kebab-case name (2–64 characters).');
  ensure(Buffer.byteLength(JSON.stringify(flow)) <= 256 * 1024, 'Definition exceeds 256 KB.');
  clean(flow);
  ensure(flow.bindings && Object.keys(flow.bindings).length > 0 && Object.keys(flow.bindings).length <= 10, 'Declare 1–10 tab bindings.');
  for (const [alias, spec] of Object.entries(flow.bindings)) {
    ensure(NAME.test(alias) && typeof spec.url === 'string', 'Each binding needs a name and parameterized absolute URL.');
    const template = spec.url.replace(/\{\{[a-zA-Z][a-zA-Z0-9_]*\}\}/g, 'example');
    const url = new URL(template);
    ensure(['https:', 'http:'].includes(url.protocol) && !url.username && !url.password, 'Only HTTP(S) bindings without credentials are supported.');
    ensure(!/\{\{/.test(new URL(spec.url).origin), 'Binding origins must be literal, not parameterized.');
  }
  ensure(Array.isArray(flow.guards) && flow.guards.length > 0 && flow.guards.length <= 20, 'Declare identity/eligibility guards.');
  flow.guards.forEach(r => checkRule(r, flow.bindings));
  ensure(flow.stopIf === undefined || (Array.isArray(flow.stopIf) && flow.stopIf.length <= 20), 'stopIf must be a bounded array.');
  for (const stop of flow.stopIf || []) {
    ensure(typeof stop.message === 'string' && Array.isArray(stop.all) && stop.all.length > 0 && stop.all.length <= 10, 'stopIf requires a message and all checks.');
    stop.all.forEach(r => checkRule(r, flow.bindings));
  }
  ensure(Array.isArray(flow.steps) && flow.steps.length > 0 && flow.steps.length <= 100, 'Declare 1–100 steps.');
  const keys = new Set();
  for (const step of flow.steps) {
    ensure(NAME.test(step.key || '') && !keys.has(step.key), 'Steps need unique stable keys.'); keys.add(step.key);
    ensure(typeof step.label === 'string' && step.label.length <= 240, 'Each step needs a short human-readable label.');
    ensure(ACTIONS.has(step.tool) && flow.bindings[step.target], 'Unsupported action or undeclared target.');
    ensure(step.args && typeof step.args === 'object' && !Array.isArray(step.args), 'Step needs args.');
    validateArgs(step.tool,step.args);
    if (!step.tool.startsWith('wait_')) ensure(step.resolve || (typeof step.args.query === 'string' && step.args.query.length > 0), 'Actions need semantic query targets or a resolved target.');
    ensure(step.returnToBinding === undefined || step.returnToBinding === true, 'returnToBinding must be true when supplied.');
    ensure(step.returnToBinding !== true || !step.tool.startsWith('wait_'), 'returnToBinding is available only after a dispatched action.');
    ensure(Array.isArray(step.after) && step.after.length > 0 && step.after.length <= 10, 'Every action needs local after checks.');
    step.after.forEach(r => checkRule(r, flow.bindings));
    for (const list of [step.before || [], step.skipIf || []]) {
      ensure(Array.isArray(list) && list.length <= 10, 'Checks must be bounded arrays.');
      list.forEach(r => checkRule(r, flow.bindings));
    }
    if (step.choose) {
      ensure(step.tool === 'click_element' && typeof step.args.query === 'string', 'Candidate selection is supported for semantic clicks.');
      ensure(Object.keys(step.choose).every(k => ['tag', 'role', 'label', 'context'].includes(k)), 'Unsupported candidate discriminator.');
    }
    if (step.resolve) {
      ensure(flow.flowFormat === 2, 'Resolved targets require automation flowFormat 2.');
      ensure(!step.choose, 'Use either candidate selection or a resolved target, not both.');
      validateResolve(step.resolve, step.tool);
    }
    if (step.recoveries !== undefined) {
      ensure(Array.isArray(step.recoveries) && step.recoveries.length <= 5, 'At most five reviewed UI recoveries per step.');
      const recoveryKeys = new Set();
      for (const recovery of step.recoveries) {
        ensure(recovery && typeof recovery === 'object' && !Array.isArray(recovery), 'Each recovery must be an action definition.');
        ensure(Object.keys(recovery).every(key => RECOVERY_FIELDS.has(key)), 'Recovery actions may contain only reviewed UI action fields.');
        ensure(!recovery.recoveries && recovery.target === step.target, 'Recovery must stay on the same target and cannot nest.');
        ensure(['click_element','press_key','wait_for_text','wait_for_selector'].includes(recovery.tool), 'Recovery is limited to reviewed UI navigation/waits.');
        ensure(!recoveryKeys.has(recovery.key), 'Recovery keys must be unique.'); recoveryKeys.add(recovery.key);
        validateAutomation({...flow, steps:[recovery]});
        ensure([...(recovery.before || []), ...recovery.after].every(rule => rule.target === recovery.target), 'Recovery checks must stay on the recovered target.');
      }
    }
  }
  return flow;
}
function substitute(value, params) {
  if (typeof value === 'string') return value.replace(/\{\{([a-zA-Z][a-zA-Z0-9_]*)\}\}/g, (_, key) => {
    if (!Object.hasOwn(params, key) || !['string', 'number', 'boolean'].includes(typeof params[key])) throw fail('MISSING_PARAMETER', `Missing scalar parameter: ${key}`);
    return String(params[key]);
  });
  if (Array.isArray(value)) return value.map(v => substitute(v, params));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, substitute(v, params)]));
  return value;
}
function at(value, key) { return key.split('.').reduce((v,k) => v != null && Object.hasOwn(Object(v), k) ? v[k] : undefined, value); }
function matches(rule, result) {
  const value = at(result, rule.path);
  if (rule.op === 'exists') return value !== undefined && value !== null;
  if (rule.op === 'includes') return typeof value === 'string' && value.includes(rule.value);
  if (rule.op === 'excludes') return typeof value === 'string' && !value.includes(rule.value);
  return JSON.stringify(value) === JSON.stringify(rule.value);
}
function compactCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  const attributes = candidate.attributes && typeof candidate.attributes === 'object' && !Array.isArray(candidate.attributes)
    ? Object.fromEntries(Object.entries(candidate.attributes).filter(([key, value]) =>
      STABLE_ATTRIBUTE.test(key) && typeof value === 'string' && value.length <= 160).slice(0, 6))
    : undefined;
  const labelSources = candidate.labelSources && typeof candidate.labelSources === 'object'
    ? Object.fromEntries(Object.entries(candidate.labelSources).filter(([key, value]) =>
      ['ariaLabel', 'labelledBy', 'nearbyText', 'dataHint'].includes(key) && typeof value === 'string' && value.length <= 240))
    : undefined;
  return {
    tag: typeof candidate.tag === 'string' ? candidate.tag : undefined,
    type: typeof candidate.type === 'string' ? candidate.type : undefined,
    role: typeof candidate.role === 'string' ? candidate.role : undefined,
    name: typeof candidate.name === 'string' ? candidate.name.slice(0, 240) : undefined,
    label: typeof candidate.label === 'string' ? candidate.label.slice(0, 240) : undefined,
    context: typeof candidate.context === 'string' ? candidate.context.slice(0, 240) : undefined,
    visible: candidate.visible === true,
    disabled: candidate.disabled === true,
    checked: typeof candidate.checked === 'boolean' ? candidate.checked : undefined,
    ...(labelSources && Object.keys(labelSources).length ? { labelSources } : {}),
    ...(attributes && Object.keys(attributes).length ? { attributes } : {})
  };
}
function compactDiagnostic(result) {
  const source = result?.diagnostic && typeof result.diagnostic === 'object' ? result.diagnostic : result;
  if (!source || typeof source !== 'object') return undefined;
  const candidates = Array.isArray(source.candidates) ? source.candidates.map(compactCandidate).filter(Boolean).slice(0, 12) : undefined;
  const containers = Array.isArray(source.containers) ? source.containers.map(compactCandidate).filter(Boolean).slice(0, 6) : undefined;
  const diagnostic = {
    ...(source.requested && typeof source.requested === 'object' ? { requested: clone(source.requested) } : {}),
    ...(Number.isInteger(source.containerCount) ? { containerCount: source.containerCount } : {}),
    ...(Number.isInteger(source.matchCount) ? { matchCount: source.matchCount } : {}),
    ...(Number.isInteger(source.totalMatches) ? { totalMatches: source.totalMatches } : {}),
    ...(Number.isInteger(source.returnedMatches) ? { returnedMatches: source.returnedMatches } : {}),
    ...(containers?.length ? { containers } : {}),
    ...(candidates?.length ? { candidates } : {})
  };
  return Object.keys(diagnostic).length ? diagnostic : undefined;
}
function defaultTiming() { return { setupMs: 0, runnerMs: 0, recoveryMs: 0 }; }
function ensureTiming(run) {
  if (!run.timing || typeof run.timing !== 'object' || Array.isArray(run.timing)) run.timing = defaultTiming();
  for (const key of Object.keys(defaultTiming())) if (!Number.isFinite(run.timing[key]) || run.timing[key] < 0) run.timing[key] = 0;
  return run.timing;
}
function recoveryFor(run, key) {
  return run.flow.steps[run.index]?.recoveries?.find(recovery => recovery.key === key);
}
function validBindings(run) {
  if (!run.bindings || typeof run.bindings !== 'object' || Array.isArray(run.bindings)) return false;
  const aliases = Object.keys(run.flow.bindings);
  if (Object.keys(run.bindings).length !== aliases.length) return false;
  const tabIds = new Set();
  return aliases.every(alias => {
    const binding = run.bindings[alias];
    if (!binding || typeof binding !== 'object' || Array.isArray(binding) || binding.url !== run.flow.bindings[alias].url ||
        !Number.isSafeInteger(binding.tabId) || binding.tabId <= 0 || tabIds.has(binding.tabId)) return false;
    tabIds.add(binding.tabId);
    return true;
  });
}
function validJournal(run) {
  if (!run || typeof run !== 'object' || Array.isArray(run) || !RUN_STATES.has(run.state) ||
      !Array.isArray(run.events) || !Number.isInteger(run.index) || run.index < 0 || run.index > run.flow.steps.length ||
      !validBindings(run)) return false;
  const step = run.flow.steps[run.index];
  if (run.pending != null && run.pending !== step?.key) return false;
  if (run.pendingRecovery != null && !recoveryFor(run, run.pendingRecovery)) return false;
  if (run.selectedRecovery != null && !recoveryFor(run, run.selectedRecovery)) return false;
  if (run.pending != null && run.pendingRecovery != null) return false;
  if (run.recoveryAttempts !== undefined && (!Number.isInteger(run.recoveryAttempts) || run.recoveryAttempts < 0 || run.recoveryAttempts > 3)) return false;
  if ((run.pendingRecovery != null || run.selectedRecovery != null) && (run.recoveryAttempts || 0) < 1) return false;
  if (run.state === 'needs_agent' && (run.pendingRecovery != null || run.selectedRecovery != null)) return false;
  if (run.state === 'completed' && (run.index !== run.flow.steps.length || run.pending != null || run.pendingRecovery != null || run.selectedRecovery != null)) return false;
  return true;
}

export class AutomationRunner {
  constructor({ dir, store, execute, openSession, closeSession }) {
    Object.assign(this, { dir, store, execute, openSession, closeSession });
    this.runs = new Map(); this.active = new Set(); this.sessions = new Map();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const file of fs.readdirSync(dir).filter(f => /^[a-f0-9-]{36}\.json$/.test(f))) {
      try {
        const run = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        if (`${run.runId}.json` !== file || hash(run.flow) !== run.digest || !Number.isInteger(run.index) || run.index < 0 || run.index > run.flow.steps.length) continue;
        validateAutomation(run.flow);
        if (!validJournal(run)) continue;
        let changed = false;
        if (run.recoveryAttempts === undefined) { run.recoveryAttempts = 0; changed = true; }
        if (!run.timing || typeof run.timing !== 'object') { ensureTiming(run); changed = true; }
        // A persisted in-flight recovery is just as uncertain as a normal action.
        // It may only be verified after restart, never dispatched again.
        if (run.state === 'running' || ((run.pending || run.pendingRecovery) && run.state !== 'canceled')) {
          run.state = 'needs_review';
          run.error = 'Broker restarted; reconcile the interrupted action before resume.';
          run.handoff = {
            kind: 'human-review', stepKey: run.flow.steps[run.index]?.key || null,
            reason: run.error, completedSteps: run.index,
            uncertainAction: run.pending || run.pendingRecovery || null,
            allowedRecoveries: [],
            instruction: 'Review the pinned account and approved path. Do not repeat an uncertain action.'
          };
          changed = true;
        }
        this.runs.set(run.runId, run);
        if (changed) this.persist(run);
      } catch { /* Corrupt journals are never executed. */ }
    }
  }
  persist(run) {
    run.updatedAt = new Date().toISOString();
    const file = path.join(this.dir, `${run.runId}.json`);
    fs.writeFileSync(file + '.tmp', JSON.stringify(run), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  }
  view(run) {
    return { runId: run.runId, name: run.flow.name, digest: run.digest, state: run.state, nextStep: run.index,
      totalSteps: run.flow.steps.length, pending: run.pending || null, error: run.error || null,
      handoff: clone(run.handoff || null), pendingRecovery: run.pendingRecovery || null,
      // Preview is the authorization surface, so include exact reviewed actions,
      // checks, and recovery choices rather than only human-readable summaries.
      steps: clone(run.flow.steps), guards: clone(run.flow.guards), stopIf: clone(run.flow.stopIf || []),
      bindings: clone(run.bindings), params: clone(run.params), events: clone(run.events.slice(-100)),
      timing: clone(ensureTiming(run)), updatedAt: run.updatedAt };
  }
  get(id) { const run = this.runs.get(id); if (!run) throw fail('RUN_NOT_FOUND', 'Run not found.'); return run; }
  async op(op, args = {}, binding = { providerId: 'real' }) {
    if (binding.providerId !== 'real') throw fail('AUTOMATION_REAL_BROWSER_ONLY', 'Automation runtime requires a real browser session.');
    if (op === 'runs') return { success: true, runs: [...this.runs.values()].slice(-100).reverse().map(r => ({ runId:r.runId, name:r.flow.name, state:r.state, nextStep:r.index, totalSteps:r.flow.steps.length, updatedAt:r.updatedAt })) };
    if (op === 'preview') {
      if(this.runs.size >= 1000) throw fail('RUN_LIMIT','Run history limit reached; archive old journals before creating more runs.');
      const { flow } = await this.store.get(args.name); validateAutomation(flow);
      const params = clone(args.params || {}); clean(params);
      const resolved = substitute(flow, params); validateAutomation(resolved);
      ensure(!JSON.stringify(resolved).replace(/\{\{(?:secret|totp):[a-z0-9][a-z0-9_.-]{0,63}\}\}/gi, '').includes('{{'), 'Unresolved parameters remain.');
      const bindings = {};
      for (const [alias, spec] of Object.entries(resolved.bindings)) {
        ensure(Number.isSafeInteger(args.tabs?.[alias]) && args.tabs[alias] > 0, `Supply tab ID for ${alias}.`);
        bindings[alias] = { tabId: args.tabs[alias], url: spec.url };
      }
      ensure(new Set(Object.values(bindings).map(b => b.tabId)).size === Object.keys(bindings).length, 'Bind distinct tabs.');
      const run = { runId:randomUUID(), flow:resolved, digest:hash(resolved), params, bindings, state:'ready', index:0, events:[], pending:null, timing:defaultTiming() };
      this.runs.set(run.runId,run); this.persist(run);
      return { success:true, run:this.view(run), note:'Preview creates a pinned local run; no browser action has executed. Review parameters, tabs, and steps before start.' };
    }
    const run = this.get(args.runId);
    if (op === 'status') return { success:true, run:this.view(run) };
    if (op === 'pause' || op === 'cancel') {
      // A needs_agent run is already idle at a mandatory recovery decision.
      // Preserve that state so pause/start cannot bypass the reviewed choice.
      if (op === 'pause' && run.state === 'needs_agent') return { success:true, run:this.view(run), note:'This run is already waiting for a reviewed recovery choice.' };
      if (!['completed','canceled'].includes(run.state)) { run.state = op === 'pause' ? 'paused' : 'canceled'; this.persist(run); }
      return { success:true, run:this.view(run), note:'An in-flight action may finish; no further action will start.' };
    }
    if (!['start','recover'].includes(op)) throw fail('UNKNOWN_AUTOMATION_OP', `Unknown operation: ${op}`);
    if (op === 'start' && run.state === 'needs_agent') throw fail('RECOVERY_REQUIRED', 'This pre-action handoff must use one reviewed recovery choice.');
    if (op === 'recover') {
      if (run.state !== 'needs_agent' || run.pending || run.pendingRecovery) throw fail('RECOVERY_NOT_ALLOWED','Only a pre-action UI handoff permits recovery; uncertain writes require reconciliation.');
      const recovery = recoveryFor(run, args.recoveryKey);
      if (!recovery || (run.recoveryAttempts || 0) >= 3) throw fail('RECOVERY_NOT_ALLOWED','Choose a reviewed recovery from the handoff; maximum three attempts per run.');
    }
    if (args.authorize !== true || args.digest !== run.digest) throw fail('AUTHORIZATION_REQUIRED', 'Review preview, then authorize this exact definition digest.');
    if (this.active.has(run.runId)) throw fail('RUN_BUSY','Run is still active; wait for the in-flight action.');
    if (['completed','canceled'].includes(run.state)) throw fail('RUN_FINISHED','Create a new preview for a new execution.');
    if (hash(run.flow) !== run.digest) throw fail('JOURNAL_CHANGED','Run definition has changed.');
    if (!validJournal(run)) throw fail('JOURNAL_CHANGED','Run journal no longer matches the approved definition.');
    if (op === 'recover') { run.selectedRecovery=args.recoveryKey; run.recoveryAttempts=(run.recoveryAttempts || 0)+1; }
    if (binding.callerSessionId) {
      run.callerSessionId = binding.callerSessionId;
      run.callerLane = binding.callerLane || '';
    }
    run.state='running'; run.error=null; run.handoff=null; this.persist(run); this.active.add(run.runId);
    this.drive(run).catch(error => { run.state='needs_review'; run.error=error.message; this.persist(run); }).finally(() => this.active.delete(run.runId));
    return { success:true, run:this.view(run) };
  }
  sessionBusy(sessionId) {
    for (const [runId, session] of this.sessions) if (session?.sessionId === sessionId && this.active.has(runId)) return true;
    return false;
  }
  interruptSession(sessionId) {
    for (const [runId, session] of this.sessions) {
      if (session?.sessionId !== sessionId) continue;
      const run = this.runs.get(runId);
      if (!run || run.state !== 'running') continue;
      if (run.pending || run.pendingRecovery) {
        run.state = 'needs_review';
        run.error = 'USER_RELEASED: user released this session during an in-flight action.';
      } else {
        run.state = 'blocked';
        run.error = 'USER_RELEASED: user released this session before the next step.';
      }
      run.events.push({ status: 'user-released', at: new Date().toISOString() });
      this.persist(run);
    }
  }
  async call(run, tool, args) {
    const result = await this.execute(this.sessions.get(run.runId), tool, args);
    if (result?.success !== true) {
      const error = fail(result?.code || 'ACTION_FAILED', result?.error || 'Tool did not confirm success.');
      error.tool = tool;
      error.diagnostic = compactDiagnostic(result);
      throw error;
    }
    return result;
  }
  async scope(run, alias) {
    const binding=run.bindings[alias];
    const result=await this.call(run,'get_page_snapshot',{tabId:binding.tabId,detail:'identity'});
    const actual=result._pageContext?.url || result.url;
    if (typeof actual !== 'string') throw fail('IDENTITY_CHANGED', `Tab bound to ${alias} no longer reports a URL.`);
    const expected=new URL(binding.url), url=new URL(actual);
    if (url.href !== expected.href) {
      throw fail('IDENTITY_CHANGED', `Tab bound to ${alias} no longer matches its preview URL.`);
    }
  }
  async returnToBinding(run, step) {
    const binding=run.bindings[step.target];
    // This is intentionally not a general automation navigation primitive:
    // the only destination is the exact, previewed binding of the action that
    // just dispatched. It restores a known record after a site redirect.
    const observed=await this.call(run,'get_page_snapshot',{tabId:binding.tabId,detail:'identity'});
    const actual=observed._pageContext?.url || observed.url;
    if (typeof actual !== 'string') throw fail('IDENTITY_CHANGED', `Tab bound to ${step.target} no longer reports a URL.`);
    if (new URL(actual).href === new URL(binding.url).href) return false;
    await this.call(run,'navigate_and_wait',{tabId:binding.tabId,url:binding.url,waitForNavigation:true,requireNavigation:true,
      idempotencyKey:`automation:${run.runId}:${step.key}:return`});
    await this.scope(run,step.target);
    return true;
  }
  async resolveDeclaredTarget(run, step, { preflight = false } = {}) {
    if (preflight) await this.scope(run, step.target);
    const result = await this.call(run, 'resolve_target', {
      tabId: run.bindings[step.target].tabId,
      target: step.resolve.target
    });
    if (result.unique !== true || typeof result.id !== 'string' || result.id.length === 0) {
      const error = fail('TARGET_RESOLUTION_INVALID', `Resolved target for ${step.key} did not return one fresh element.`);
      error.tool = 'resolve_target';
      error.diagnostic = compactDiagnostic(result);
      throw error;
    }
    return result.id;
  }
  async preflightResolvedTargets(run) {
    // Preflight is a fresh-run, read-only gate. On a resumed checkpoint, a
    // previously dispatched opener may have intentionally hidden its target;
    // reconciliation must reach the saved postcondition instead of trying to
    // rediscover that old control.
    if (run.index !== 0 || run.pending || run.pendingRecovery) return;
    for (const step of run.flow.steps) {
      if (step.resolve?.preflight !== true) continue;
      // A target that is already in its reviewed end state is not required for
      // a skipped action (for example, a field whose label changed after an
      // autosave). This keeps a resume from turning a harmless skip into a
      // broad re-discovery requirement.
      if (step.skipIf?.length && await this.checks(run, step.skipIf, true)) continue;
      await this.resolveDeclaredTarget(run, step, { preflight: true });
      run.events.push({ key: step.key, status: 'target-preflight', at: new Date().toISOString() });
    }
  }
  async chooseCandidate(run, alias, args, choose, noun) {
    const found = await this.call(run, 'find_elements', { tabId: args.tabId, query: args.query, limit: 50 });
    if (found.truncated || found.totalMatches > found.elements?.length) {
      const error = fail('INCOMPLETE_EVIDENCE', 'Candidate list was truncated; narrow the query.');
      error.tool = 'find_elements'; error.diagnostic = compactDiagnostic(found); throw error;
    }
    const unique = new Map((found.elements || []).filter(element => element.visible === true && element.disabled !== true &&
      Object.entries(choose).every(([key, value]) => element[key] === value)).map(element => [element.id, element]));
    if (unique.size !== 1) {
      const error = fail('AMBIGUOUS_TARGET', `Expected one ${noun} for ${alias}; found ${unique.size}.`);
      error.tool = 'find_elements';
      error.diagnostic = {
        requested: { query: args.query, choose: clone(choose) },
        totalMatches: Number.isInteger(found.totalMatches) ? found.totalMatches : (found.elements || []).length,
        returnedMatches: (found.elements || []).length,
        candidates: (found.elements || []).map(compactCandidate).filter(Boolean).slice(0, 12)
      };
      throw error;
    }
    return [...unique.keys()][0];
  }
  async checks(run, rules, soft=false) {
    for (const rule of rules) {
      await this.scope(run,rule.target);
      const args={...rule.args,tabId:run.bindings[rule.target].tabId};
      if (rule.choose) {
        args.id = await this.chooseCandidate(run, rule.target, args, rule.choose, 'field'); delete args.query;
      }
      const result=await this.call(run,rule.tool,args);
      if (result.truncated === true) throw fail('INCOMPLETE_EVIDENCE','Narrow the check selector; truncated text cannot decide a workflow condition.');
      if (!matches(rule,result)) { if (soft) return false; throw fail('CHECK_FAILED',rule.message || `Check failed: ${rule.target} ${rule.path} ${rule.op}`); }
    }
    return true;
  }
  async settle(run,rules,returnStep=null) {
    const deadline=Date.now()+5000;
    while(true) {
      try {
        // A macro can redirect only after its input has been dispatched. First
        // observe the original bound record: if it remains current, do not
        // navigate away from an in-flight save. On a later observed redirect,
        // return only to this action's exact previewed binding before checks.
        if (returnStep?.returnToBinding === true) await this.returnToBinding(run,returnStep);
        await this.checks(run,rules); return;
      }
      catch(error) {
        if(error.code !== 'CHECK_FAILED' || Date.now() >= deadline || run.state !== 'running') throw error;
        await new Promise(resolve=>setTimeout(resolve,250));
      }
    }
  }
  async drive(run) {
    let session;
    let stage='guards';
    const startedAt = Date.now();
    const setupStartedAt = startedAt;
    let setupRecorded = false;
    try {
      session=this.openSession(run); this.sessions.set(run.runId,session);
      // A navigation-triggering write may have moved the tab before its
      // response was journaled. Return only to that action's already-approved
      // binding before guards or postcondition reconciliation; never replay it.
      const pendingStep=run.pending ? run.flow.steps[run.index] : null;
      if (pendingStep?.returnToBinding === true) await this.returnToBinding(run,pendingStep);
      // Guards are required on start and resume, before any action.
      await this.checks(run,run.flow.guards);
      for(const stop of run.flow.stopIf || []) if(await this.checks(run,stop.all,true)) throw fail('ELIGIBILITY_STOP',stop.message);
      stage='target-preflight';
      await this.preflightResolvedTargets(run);
      ensureTiming(run).setupMs += Date.now() - setupStartedAt;
      setupRecorded = true;
      if (run.pendingRecovery || run.selectedRecovery) {
        const recoveryStartedAt = Date.now();
        const recovery=recoveryFor(run, run.pendingRecovery || run.selectedRecovery);
        try {
          if (!recovery) throw fail('JOURNAL_CHANGED', 'Recovery journal no longer matches the approved definition.');
          if (run.pendingRecovery) await this.checks(run,recovery.after);
          else {
            await this.checks(run,recovery.before || []); await this.scope(run,recovery.target);
            if (run.state !== 'running') return;
            if (recovery.args.inputMode === 'trusted') await this.call(run,'activate_tab',{tabId:run.bindings[recovery.target].tabId});
            if (run.state !== 'running') return;
            run.pendingRecovery=recovery.key; this.persist(run);
            await this.call(run,recovery.tool,{...recovery.args,tabId:run.bindings[recovery.target].tabId,idempotencyKey:`automation:${run.runId}:recovery:${run.recoveryAttempts}`});
            await this.settle(run,recovery.after);
          }
          run.events.push({key:recovery.key,status:'recovery-verified',at:new Date().toISOString()});
          run.pendingRecovery=null; run.selectedRecovery=null; this.persist(run);
          await this.checks(run,run.flow.guards);
          for(const stop of run.flow.stopIf || []) if(await this.checks(run,stop.all,true)) throw fail('ELIGIBILITY_STOP',stop.message);
        } finally { ensureTiming(run).recoveryMs += Date.now() - recoveryStartedAt; }
      }
      if (run.pending) {
        // Never blindly replay a mutation after a crash/timeout. Its explicit
        // postcondition is the only automatic resolution of uncertainty.
        await this.settle(run,run.flow.steps[run.index].after,run.flow.steps[run.index]);
        run.events.push({key:run.pending,status:'reconciled',at:new Date().toISOString()});
        run.pending=null; run.index++; this.persist(run);
      }
      while (run.state === 'running' && run.index < run.flow.steps.length) {
        stage='step';
        const step=run.flow.steps[run.index];
        if (step.skipIf?.length && await this.checks(run,step.skipIf,true)) {
          run.events.push({key:step.key,status:'skipped',at:new Date().toISOString()}); run.index++; this.persist(run); continue;
        }
        await this.checks(run,step.before || []); await this.scope(run,step.target);
        if (run.state === 'blocked' || run.state === 'needs_review') break; // user released the session; a pause still finishes the in-flight step
        const args={...step.args,tabId:run.bindings[step.target].tabId};
        if (step.resolve) { args.id = await this.resolveDeclaredTarget(run, step); delete args.query; }
        else if (step.choose) { args.id = await this.chooseCandidate(run, step.target, args, step.choose, `target for ${step.key}`); delete args.query; }
        if (run.state === 'blocked' || run.state === 'needs_review') break; // user released the session; a pause still finishes the in-flight step
        // Trusted pointer input also requires the foreground tab (some web apps'
        // background clicks can dispatch without opening their editor/modal).
        if (args.inputMode === 'trusted') await this.call(run,'activate_tab',{tabId:args.tabId});
        if (run.state === 'blocked' || run.state === 'needs_review') break; // user released the session; a pause still finishes the in-flight step
        run.pending=step.key; this.persist(run); // journal BEFORE dispatch
        if (step.sensitive === true) args.confirmSensitive=true;
        args.idempotencyKey=`automation:${run.runId}:${step.key}`;
        await this.call(run,step.tool,args);
        if (run.state === 'blocked' || run.state === 'needs_review') break; // user released the session; a pause still finishes the in-flight step
        await this.settle(run,step.after,step);
        if (run.state === 'blocked' || run.state === 'needs_review') break; // user released the session; a pause still finishes the in-flight step
        run.events.push({key:step.key,status:'verified',at:new Date().toISOString()});
        run.pending=null; run.index++; this.persist(run);
      }
      if (run.state === 'running') run.state='completed';
    } catch (error) {
      if (!['canceled','paused'].includes(run.state)) {
        const step=run.flow.steps[run.index];
        const eligible=stage==='step' && !run.pending && !run.pendingRecovery && ['CHECK_FAILED','AMBIGUOUS_TARGET','INCOMPLETE_EVIDENCE'].includes(error.code) && step?.recoveries?.length && (run.recoveryAttempts || 0)<3;
        run.state=eligible ? 'needs_agent' : (run.pending || run.pendingRecovery) ? 'needs_review' : 'blocked';
        run.handoff={kind:eligible?'ui-recovery':'human-review',stepKey:step?.key || null,reason:error.message,
          completedSteps:run.index,uncertainAction:run.pending || run.pendingRecovery || null,
          allowedRecoveries:eligible?step.recoveries:[],
          ...(error.diagnostic ? { targetDiagnostic: clone(error.diagnostic) } : {}),
          instruction:'Stay on the pinned account and approved path. Choose only a reviewed recovery key. Never change eligibility, account, business outcome, or blindly repeat an uncertain write.'};
      }
      run.error=`${error.code || 'ERROR'}: ${error.message}`;
    } finally {
      if (!setupRecorded) ensureTiming(run).setupMs += Date.now() - setupStartedAt;
      ensureTiming(run).runnerMs += Date.now() - startedAt;
      this.persist(run); this.sessions.delete(run.runId);
      if(session) this.closeSession(session);
    }
  }
}

// Exports contain definitions only, never run journals, cookies, tab IDs or
// runtime parameters. Templates themselves may still contain personal data.
export function exportAutomation(flow) {
  validateAutomation(flow);
  const definition=clone(flow);
  return { format:'browserctrl-automation', version:1, digest:hash(definition), definition };
}
export function importAutomation(bundle) {
  ensure(bundle?.format === 'browserctrl-automation' && bundle.version === 1, 'Unsupported automation package.');
  validateAutomation(bundle.definition);
  ensure(bundle.digest === hash(bundle.definition), 'Package integrity check failed (not a trust signature).');
  return clone(bundle.definition);
}
