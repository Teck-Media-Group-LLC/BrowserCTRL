// Flow memory, native to the bridge (v2.13.0).
//
// A flow (docs/flows.md, flowFormat 1) is executable knowledge: a captured,
// parameterized, verifiable workflow. The bridge server OWNS flow storage —
// flows are data, not repo content — behind a backend chosen by edition:
//
//   standalone   Agent-guided flows live in the configured flows directory;
//                automation definitions live under automations/definitions.
//                Fully offline; no external dependencies.
//   centralctrl  Flows live in CentralCtrl as FLOW-kind knowledge artifacts —
//                the durable shared memory any agent/device can reach.
//                (Scaffolded; activates when the FLOW kind unlock deploys —
//                an internal ticket / an internal ticket.)
//
// Edition is read from $BROWSERCTRL_HOME/config.json:
//   { "edition": "standalone" }                            // default
//   { "edition": "centralctrl",
//     "centralctrl": { "endpoint": "https://…", "tokenFile": "…",
//                      "projectKey": "YOUR-PROJECT" } }
// BROWSERCTRL_EDITION env var overrides the file.

import fs from 'fs';
import path from 'path';
import { browserctrlHome } from './handshake.js';
import { readEnv } from './env.js';
import { validateAutomation } from './automation.js';
import { storagePaths } from './storageSettings.js';

const NAME_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const REVISION_RE = /^[a-z0-9-]{3,80}$/;

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

export function readEditionConfig() {
  let config = {};
  try {
    config = JSON.parse(fs.readFileSync(path.join(browserctrlHome(), 'config.json'), 'utf8'));
  } catch {}
  const edition = readEnv('EDITION') || config.edition || 'standalone';
  return { edition, config };
}

function validateFlow(flow) {
  if (!flow || typeof flow !== 'object') throw err('INVALID_FLOW', 'Flow must be a JSON object.');
  if (flow.executionMode === 'automation-v1') {
    validateAutomation(flow);
    return;
  }
  if (flow.flowFormat !== 1) throw err('INVALID_FLOW', `Unsupported flowFormat: ${flow.flowFormat} (expected 1 for agent-guided flows).`);
  if (!NAME_RE.test(flow.name || '')) throw err('INVALID_FLOW', 'Flow name must be lowercase kebab-case (2-64 chars).');
  if (!Array.isArray(flow.steps) || flow.steps.length === 0) throw err('INVALID_FLOW', 'Flow must have a non-empty steps array.');
}

function flowSummary(flow, meta = {}) {
  return {
    name: flow.name,
    description: flow.description || null,
    executionMode: flow.executionMode || 'agent-guided',
    origin: flow.origin || null,
    entryMode: flow.entry?.mode || (flow.startUrl ? 'start-url' : null),
    ticketType: flow.ticketType || null,
    params: Object.keys(flow.params || {}),
    steps: flow.steps.length,
    sensitiveSteps: flow.steps.filter((s) => s && s.sensitive === true).length,
    capturedAt: flow.capturedAt || null,
    verifiedAt: flow.verifiedAt || null,
    ...meta
  };
}

class LocalFlowStore {
  constructor(dir) {
    this.edition = 'standalone';
    // Resolve once at construction. Existing store instances never follow a
    // changed storage.json during an active broker process.
    this.dir = dir || storagePaths().flows;
  }

  _pathFor(name) {
    if (!NAME_RE.test(name || '')) throw err('INVALID_FLOW_NAME', 'Flow name must be lowercase kebab-case (2-64 chars).');
    return path.join(this.dir, `${name}.flow.json`);
  }

  _historyDir(name) {
    if (!NAME_RE.test(name || '')) throw err('INVALID_FLOW_NAME', 'Flow name must be lowercase kebab-case (2-64 chars).');
    return path.join(this.dir, '.history', name);
  }

  _archive(flow, reason) {
    const savedAt = new Date().toISOString();
    const suffix = Math.random().toString(36).slice(2, 8);
    const revisionId = `${Date.now().toString(36)}-${String(reason || 'update').replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-${suffix}`;
    const dir = this._historyDir(flow.name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, `${revisionId}.json`), JSON.stringify({ revisionFormat: 1, revisionId, reason, savedAt, flow }, null, 2) + '\n', { mode: 0o600 });
    return revisionId;
  }

  async list() {
    let files = [];
    try { files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.flow.json')); } catch {}
    const flows = [];
    for (const f of files.sort()) {
      try {
        const flow = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        const stat = fs.statSync(path.join(this.dir, f));
        flows.push(flowSummary(flow, { updatedAt: stat.mtime.toISOString() }));
      } catch {
        flows.push({ name: f.replace(/\.flow\.json$/, ''), error: 'UNPARSEABLE' });
      }
    }
    const activeNames = new Set(flows.map((flow) => flow.name));
    let historyNames = [];
    try { historyNames = fs.readdirSync(path.join(this.dir, '.history'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch {}
    const archivedFlows = [];
    for (const name of historyNames.filter((candidate) => NAME_RE.test(candidate) && !activeNames.has(candidate)).sort()) {
      const history = await this.revisions(name);
      const latest = history.revisions.find((revision) => !revision.current);
      if (latest) archivedFlows.push({ ...latest.summary, archivedOnly: true, lastArchivedAt: latest.savedAt });
    }
    return { edition: this.edition, count: flows.length, archivedCount: archivedFlows.length, flows, archivedFlows };
  }

  async get(name) {
    const p = this._pathFor(name);
    let raw;
    try { raw = fs.readFileSync(p, 'utf8'); } catch {
      throw err('FLOW_NOT_FOUND', `No flow named "${name}" in the ${this.edition} store.`);
    }
    return { edition: this.edition, flow: JSON.parse(raw) };
  }

  async save(flow, { overwrite = false } = {}) {
    validateFlow(flow);
    const p = this._pathFor(flow.name);
    const existed = fs.existsSync(p);
    if (existed && !overwrite) {
      throw err('FLOW_EXISTS', `Flow "${flow.name}" already exists. Pass overwrite:true to replace it.`);
    }
    let previousRevisionId = null;
    if (existed) {
      const previous = JSON.parse(fs.readFileSync(p, 'utf8'));
      previousRevisionId = this._archive(previous, 'overwrite');
    }
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${p}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(flow, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, p);
    return { edition: this.edition, saved: flow.name, replaced: existed, previousRevisionId, summary: flowSummary(flow) };
  }

  async revisions(name) {
    const revisions = [];
    const currentPath = this._pathFor(name);
    if (fs.existsSync(currentPath)) {
      const flow = JSON.parse(fs.readFileSync(currentPath, 'utf8'));
      const stat = fs.statSync(currentPath);
      revisions.push({ revisionId: 'current', current: true, reason: 'current', savedAt: stat.mtime.toISOString(), summary: flowSummary(flow) });
    }
    let files = [];
    try { files = fs.readdirSync(this._historyDir(name)).filter((file) => file.endsWith('.json')); } catch {}
    for (const file of files.sort().reverse()) {
      try {
        const revision = JSON.parse(fs.readFileSync(path.join(this._historyDir(name), file), 'utf8'));
        revisions.push({ revisionId: revision.revisionId, current: false, reason: revision.reason, savedAt: revision.savedAt, summary: flowSummary(revision.flow) });
      } catch {}
    }
    return { edition: this.edition, name, count: revisions.length, revisions };
  }

  async restore(name, revisionId) {
    if (!REVISION_RE.test(revisionId || '') || revisionId === 'current') throw err('INVALID_REVISION_ID', 'Choose an archived revision to restore.');
    const revisionPath = path.join(this._historyDir(name), `${revisionId}.json`);
    let revision;
    try { revision = JSON.parse(fs.readFileSync(revisionPath, 'utf8')); } catch { throw err('REVISION_NOT_FOUND', `No revision ${revisionId} for flow "${name}".`); }
    const currentPath = this._pathFor(name);
    if (fs.existsSync(currentPath)) this._archive(JSON.parse(fs.readFileSync(currentPath, 'utf8')), 'before-restore');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(currentPath, JSON.stringify(revision.flow, null, 2) + '\n', { mode: 0o600 });
    return { edition: this.edition, restored: name, revisionId, summary: flowSummary(revision.flow) };
  }

  async remove(name) {
    const p = this._pathFor(name);
    if (!fs.existsSync(p)) throw err('FLOW_NOT_FOUND', `No flow named "${name}" in the ${this.edition} store.`);
    const revisionId = this._archive(JSON.parse(fs.readFileSync(p, 'utf8')), 'deleted');
    fs.unlinkSync(p);
    return { edition: this.edition, deleted: name, recoverableRevisionId: revisionId };
  }

  async trashHistory(name) {
    const currentPath = this._pathFor(name);
    if (fs.existsSync(currentPath)) {
      throw err('FLOW_ACTIVE', `Flow "${name}" is active; delete it before trashing its archived history.`);
    }
    const historyDir = this._historyDir(name);
    let revisions = [];
    try { revisions = fs.readdirSync(historyDir).filter((file) => file.endsWith('.json')); } catch {}
    if (revisions.length === 0) throw err('FLOW_HISTORY_NOT_FOUND', `No archived history exists for flow "${name}".`);
    const trashRoot = path.join(this.dir, '.trash');
    fs.mkdirSync(trashRoot, { recursive: true, mode: 0o700 });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    let trashName = `${timestamp}-${name}`;
    let destination = path.join(trashRoot, trashName);
    let suffix = 1;
    while (fs.existsSync(destination)) {
      trashName = `${timestamp}-${name}-${suffix++}`;
      destination = path.join(trashRoot, trashName);
    }
    // Rename stays on the same configured store root: this is recoverable
    // housekeeping, never a permanent deletion.
    fs.renameSync(historyDir, destination);
    return { edition: this.edition, trashed: name, trashId: trashName, trashPath: destination };
  }
}

class SplitFlowStore {
  constructor({ flows, automations }) {
    this.edition = 'standalone';
    // These roots are intentionally fixed for the lifetime of this store.
    this.flowStore = new LocalFlowStore(flows);
    this.automationStore = new LocalFlowStore(path.join(automations, 'definitions'));
  }

  async _histories(name) {
    const [flows, automations] = await Promise.all([
      this.flowStore.revisions(name),
      this.automationStore.revisions(name)
    ]);
    return { flows, automations };
  }

  _resolveHistories(name, histories) {
    const candidates = [
      { store: this.flowStore, history: histories.flows },
      { store: this.automationStore, history: histories.automations }
    ].filter((candidate) => candidate.history.count > 0);
    if (candidates.length > 1) {
      throw err('FLOW_AMBIGUOUS', `Flow "${name}" exists in both flow and automation storage. Resolve the duplicate before operating on it.`);
    }
    return candidates[0] || null;
  }

  async _resolve(name) {
    return this._resolveHistories(name, await this._histories(name));
  }

  async list() {
    const [flowList, automationList] = await Promise.all([this.flowStore.list(), this.automationStore.list()]);
    const seen = new Set();
    for (const summary of [...flowList.flows, ...flowList.archivedFlows, ...automationList.flows, ...automationList.archivedFlows]) {
      if (seen.has(summary.name)) {
        throw err('FLOW_AMBIGUOUS', `Flow "${summary.name}" exists in both flow and automation storage. Resolve the duplicate before listing flows.`);
      }
      seen.add(summary.name);
    }
    return {
      edition: this.edition,
      count: flowList.count + automationList.count,
      archivedCount: flowList.archivedCount + automationList.archivedCount,
      flows: [...flowList.flows, ...automationList.flows].sort((a, b) => a.name.localeCompare(b.name)),
      archivedFlows: [...flowList.archivedFlows, ...automationList.archivedFlows].sort((a, b) => a.name.localeCompare(b.name))
    };
  }

  async get(name) {
    const resolved = await this._resolve(name);
    if (!resolved) return this.flowStore.get(name); // Preserve FLOW_NOT_FOUND semantics.
    const current = resolved.history.revisions.find((revision) => revision.current);
    if (!current) return this.flowStore.get(name); // Archived-only entries are not active flows.
    return resolved.store.get(name);
  }

  async save(flow, options = {}) {
    validateFlow(flow);
    const mode = flow.executionMode || 'agent-guided';
    const target = mode === 'automation-v1' ? this.automationStore : this.flowStore;
    const histories = await this._histories(flow.name);
    const existing = [
      { store: this.flowStore, history: histories.flows },
      { store: this.automationStore, history: histories.automations }
    ].filter((candidate) => candidate.history.count > 0);
    // This includes an archived-only collision: without a migration operation,
    // selecting one root would make revision/restore ownership ambiguous.
    if (existing.length > 1) {
      throw err('FLOW_AMBIGUOUS', `Flow "${flow.name}" exists in both flow and automation storage. Resolve the duplicate before saving.`);
    }
    const owner = existing[0];
    if (!owner) return target.save(flow, options);
    const current = owner.history.revisions.find((revision) => revision.current);
    if (!current) {
      if (owner.store === target) return target.save(flow, options);
      throw err('FLOW_EXISTS', `Flow "${flow.name}" already exists in the other storage location; existing data is not moved automatically.`);
    }
    if ((current.summary.executionMode || 'agent-guided') !== mode) {
      throw err('FLOW_EXISTS', `Flow "${flow.name}" is an existing ${current.summary.executionMode || 'agent-guided'} definition in another storage location; changing storage kind does not migrate data.`);
    }
    // Keep same-kind legacy definitions where they already live. In
    // particular, automation-v1 files created before the split remain fully
    // editable in flows and retain their local revision history.
    return owner.store.save(flow, options);
  }

  async revisions(name) {
    const resolved = await this._resolve(name);
    return resolved ? resolved.store.revisions(name) : this.flowStore.revisions(name);
  }

  async restore(name, revisionId) {
    const resolved = await this._resolve(name);
    return (resolved || { store: this.flowStore }).store.restore(name, revisionId);
  }

  async remove(name) {
    const resolved = await this._resolve(name);
    return (resolved || { store: this.flowStore }).store.remove(name);
  }

  async trashHistory(name) {
    const resolved = await this._resolve(name);
    return (resolved || { store: this.flowStore }).store.trashHistory(name);
  }
}

// CentralCtrl-backed store: flows are FLOW-kind knowledge artifacts (tag
// `flow`) in the configured project. Blocked on the server-side custom-kind
// unlock reaching the deployed instance;
// until then this backend refuses loudly instead of half-working.
class CentralCtrlFlowStore {
  constructor(cfg = {}) {
    this.edition = 'centralctrl';
    this.cfg = cfg;
  }

  _unavailable() {
    throw err(
      'EDITION_NOT_READY',
      'The centralctrl flow backend activates once the FLOW artifact kind unlock is deployed. ' +
      'Config contract: { "edition": "centralctrl", "centralctrl": { "endpoint", "tokenFile", "projectKey" } } in $BROWSERCTRL_HOME/config.json. ' +
      'Until then run edition "standalone" (local flow store).'
    );
  }

  async list() { this._unavailable(); }
  async get() { this._unavailable(); }
  async save() { this._unavailable(); }
  async remove() { this._unavailable(); }
  async revisions() { this._unavailable(); }
  async restore() { this._unavailable(); }
  async trashHistory() { this._unavailable(); }
}

export function createFlowStore(options = {}) {
  const { edition, config } = readEditionConfig();
  if (edition === 'centralctrl') return new CentralCtrlFlowStore(config.centralctrl || {});
  if (edition !== 'standalone') {
    console.error(`[browserctrl-broker] unknown edition "${edition}" — falling back to standalone`);
  }
  // Keep the legacy one-directory behavior for focused tests and callers that
  // deliberately provide a directory. Normal standalone startup uses the
  // configured split roots fixed at this moment.
  const explicitDir = typeof options === 'string' ? options : options?.dir;
  if (explicitDir) return new LocalFlowStore(explicitDir);
  const paths = storagePaths();
  return new SplitFlowStore({ flows: paths.flows, automations: paths.automations });
}
