// Broker-owned state. A state-file replacement is the commit point; immutable
// files written before it cannot alter active content on a failed transaction.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateSitePlugin, definitionDigest, pluginError } from './sitePluginSchema.js';
import { storagePaths } from './storageSettings.js';
const fail = pluginError;
const id = value => { if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(value)) throw fail('INVALID_PLUGIN_ID', 'Invalid plugin ID.'); return value; };
const opaque = value => { if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(value)) throw fail('INVALID_ID', 'Invalid record ID.'); return value; };
const revision = value => { if (!Number.isSafeInteger(value) || value < 1) throw fail('INVALID_REVISION', 'Invalid revision.'); return value; };
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function write(file, value, immutable = false) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600); fs.writeFileSync(fd, JSON.stringify(value, null, 2)); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    if (immutable) fs.linkSync(tmp, file); else fs.renameSync(tmp, file);
    const dir = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally { if (fd !== undefined) fs.closeSync(fd); try { fs.unlinkSync(tmp); } catch {} }
}
export class SitePluginStore {
  constructor({ dir = storagePaths().plugins, now = () => Date.now(), onCatalogChange = () => {} } = {}) {
    this.dir = dir; this.now = now; this.onCatalogChange = onCatalogChange; this.nonces = new Map();
  }
  file(kind, name) { return path.join(this.dir, kind, `${name}.json`); }
  state(pluginId) {
    const file = this.file('state', id(pluginId));
    if (!fs.existsSync(file)) return { id: pluginId, revision: 0, active: null, proposals: [], history: [], approvals: [] };
    return read(file);
  }
  // Response-only copy. The state file keeps stack on the tip proposal, not a second top-level copy.
  publish(state) {
    const tip = state.proposals.find(p => p.status === 'proposed' && p.revision === state.revision);
    return tip?.stack ? { ...state, stack: tip.stack } : state;
  }
  // Pending latest revision continues its draft stack. An approved or rejected latest revision starts a new one.
  draftStack(state) {
    const latest = state.proposals.find(p => p.revision === state.revision);
    if (!latest || latest.status !== 'proposed') return null;
    const prior = Array.isArray(latest.stack?.revisions) ? latest.stack.revisions.filter(n => Number.isSafeInteger(n) && n >= 1 && n !== latest.revision) : [];
    const inherited = latest.stack && (latest.stack.base === null || (Number.isSafeInteger(latest.stack.base) && latest.stack.base >= 1));
    const base = inherited ? latest.stack.base : (state.active?.revision ?? null);
    return { base, revisions: [...prior, latest.revision] };
  }
  list() {
    const dir = path.join(this.dir, 'state');
    return { plugins: fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /^[a-z][a-z0-9-]{1,63}\.json$/.test(f)).map(f => this.publish(this.state(f.slice(0, -5)))) : [] };
  }
  get(pluginId, rev) {
    const state = this.state(pluginId); rev = rev ?? state.revision; revision(rev);
    const record = read(this.file(`definitions/${id(pluginId)}`, rev));
    if (definitionDigest(record.definition) !== record.digest) throw fail('PLUGIN_DIGEST_MISMATCH', 'Stored definition bytes do not match approval.');
    const definition = validateSitePlugin(record.definition);
    if (definitionDigest(definition) !== record.digest) throw fail('PLUGIN_DIGEST_MISMATCH', 'Definition was modified.');
    const proposal = state.proposals.find(p => p.revision === rev);
    const published = this.publish(state);
    return { ...record, definition, local: state, status: proposal?.status ?? null, ...(proposal?.supersededBy !== undefined ? { supersededBy: proposal.supersededBy } : {}), ...(published.stack ? { stack: published.stack } : {}) };
  }
  active(pluginId) {
    const state = this.state(pluginId);
    if (!state.active) throw fail('PLUGIN_INACTIVE', 'Plugin is not active.');
    const record = this.get(pluginId, state.active.revision);
    if (record.digest !== state.active.digest || !state.approvals.some(a => a.revision === record.revision && a.digest === record.digest && a.receiptId === state.active.receiptId)) throw fail('PLUGIN_DIGEST_MISMATCH', 'Active approval does not match definition.');
    return record;
  }
  propose(input, { baseRevision, sessionId = null, source = 'agent', reason = '', evidence, parentRevision } = {}) {
    const definition = validateSitePlugin(input), state = this.state(definition.id);
    if (state.revision) {
      if (baseRevision !== state.revision) throw fail('REVISION_CONFLICT', `baseRevision is stale or missing; the latest revision is ${state.revision}.`);
    } else if (baseRevision !== undefined && baseRevision !== 0) throw fail('REVISION_CONFLICT', 'baseRevision must be omitted or 0 for a new plugin.');
    const rev = state.revision + 1, digest = definitionDigest(definition), proposalId = randomUUID(), at = new Date(this.now()).toISOString();
    const recordedSource = ['agent', 'picker', 'import', 'restore'].includes(source) ? source : 'agent';
    const recordedParent = Number.isSafeInteger(parentRevision) && parentRevision >= 1 ? parentRevision : (state.revision >= 1 ? state.revision : undefined);
    const stack = this.draftStack(state);
    // Orphans from failed commits reserve numbers too; never overwrite a revision.
    const folder = path.join(this.dir, 'definitions', definition.id);
    if (fs.existsSync(folder)) {
      const highest = Math.max(0, ...fs.readdirSync(folder).filter(f => /^\d+\.json$/.test(f)).map(f => Number(f.slice(0, -5))));
      if (highest >= rev) throw fail('REVISION_STORAGE_CONFLICT', 'An interrupted proposal needs operator review before another revision.');
    }
    const record = { definition, revision: rev, digest };
    const proposal = { proposalId, pluginId: definition.id, revision: rev, digest, baseRevision: state.revision, ...(stack ? { stack } : {}), provenance: { sessionId, source: recordedSource, reason: String(reason).slice(0, 1000), createdAt: at, ...(recordedParent ? { parentRevision: recordedParent } : {}), ...(evidence ? { evidence } : {}) } };
    write(this.file(`definitions/${definition.id}`, rev), record, true);
    write(this.file('proposals', proposalId), proposal, true);
    if (stack) {
      for (const earlier of stack.revisions) {
        const item = state.proposals.find(p => p.revision === earlier);
        if (!item || item.status !== 'proposed') continue;
        item.status = 'superseded'; item.supersededBy = rev;
        state.history.push({ revision: earlier, at, decision: 'superseded', supersededBy: rev });
      }
    }
    state.revision = rev; state.proposals.push({ proposalId, revision: rev, digest, status: 'proposed', ...(stack ? { stack } : {}) });
    state.history.push({ revision: rev, at, decision: 'proposed', source: recordedSource, ...(recordedParent ? { parentRevision: recordedParent } : {}), ...(proposal.provenance.reason ? { reason: proposal.provenance.reason } : {}) });
    write(this.file('state', definition.id), state);
    return { success: true, ...proposal, ...(stack ? { superseded: stack.revisions } : {}) };
  }
  pending() { return { pending: this.list().plugins.flatMap(s => s.proposals.filter(p => p.status === 'proposed').map(p => ({ pluginId: s.id, ...p }))) }; }
  review(pluginId, rev, authority) {
    const record = this.get(pluginId, revision(rev)), nonce = randomUUID();
    const pending = record.local.proposals.find(p => p.revision === rev);
    if (pending?.status === 'superseded') throw fail('PROPOSAL_SUPERSEDED', 'A newer draft replaced this revision. Review the latest proposal.');
    if (!pending || pending.status === 'rejected') throw fail('PROPOSAL_NOT_REVIEWABLE', 'Revision cannot be approved.');
    for (const [key, n] of this.nonces) if (n.expiresAt <= this.now()) this.nonces.delete(key);
    this.nonces.set(nonce, { pluginId, revision: rev, digest: record.digest, authority, expiresAt: this.now() + 60000, baseRevision: record.local.revision });
    // Cumulative review base is the active revision, never the immediate parent draft.
    const activeRevision = record.local.active?.revision ?? null;
    const previous = activeRevision ? this.get(pluginId, activeRevision).definition : null;
    return { ...record, previousDefinition: previous, diffBaseRevision: activeRevision, proposal: read(this.file('proposals', pending.proposalId)), nonce, expiresAt: this.now() + 60000 };
  }
  approve(nonce, digest, authority, reenable = false) {
    const n = this.nonces.get(nonce); this.nonces.delete(nonce);
    if (!n || n.expiresAt <= this.now() || n.authority !== authority || n.digest !== digest) throw fail('STALE_REVIEW', 'Review nonce expired or digest/authority differs.');
    const record = this.get(n.pluginId, n.revision), state = record.local;
    if (state.revision !== n.baseRevision || record.digest !== digest) throw fail('STALE_REVIEW', 'Content or proposal changed after review.');
    const p = state.proposals.find(p => p.revision === n.revision);
    if (p?.status === 'superseded') throw fail('PROPOSAL_SUPERSEDED', 'A newer draft replaced this revision.');
    if (reenable ? p?.status !== 'approved' : p?.status !== 'proposed') throw fail('STALE_REVIEW', 'Review decision is no longer applicable.');
    const receipt = { receiptId: randomUUID(), revision: n.revision, digest, at: new Date(this.now()).toISOString(), authority: 'real' };
    state.approvals.push(receipt); p.status = 'approved'; state.active = { revision: n.revision, digest, receiptId: receipt.receiptId };
    state.history.push({ ...receipt, decision: reenable ? 're-enabled' : 'approved' });
    write(this.file('state', n.pluginId), state); this.onCatalogChange();
    return { active: state.active, receipt };
  }
  reject(pluginId, rev) {
    const state = this.state(pluginId), target = revision(rev), p = state.proposals.find(p => p.revision === target);
    if (p?.status === 'superseded') throw fail('PROPOSAL_SUPERSEDED', 'A newer draft replaced this revision.');
    if (p?.status !== 'proposed') throw fail('PROPOSAL_NOT_PENDING', 'Proposal is not pending.');
    const at = new Date(this.now()).toISOString();
    // The tip's stack lists earlier drafts. Reject those too. Never move the active pointer.
    for (const earlier of Array.isArray(p.stack?.revisions) ? p.stack.revisions : []) {
      const item = state.proposals.find(x => x.revision === earlier);
      if (!item || item.status === 'rejected' || item.status === 'approved') continue;
      item.status = 'rejected';
      state.history.push({ revision: item.revision, decision: 'rejected', at });
    }
    p.status = 'rejected'; state.history.push({ revision: target, decision: 'rejected', at }); write(this.file('state', id(pluginId)), state);
    return { rejected: target };
  }
  disable(pluginId) {
    const state = this.state(pluginId); state.history.push({ revision: state.active?.revision, decision: 'disabled', at: new Date(this.now()).toISOString() }); state.active = null;
    write(this.file('state', id(pluginId)), state); this.onCatalogChange(); return { disabled: pluginId };
  }
  export(pluginId, rev) {
    const state = this.state(pluginId);
    const chosen = rev ?? state.active?.revision ?? state.revision;
    const { definition, digest } = this.get(pluginId, chosen);
    // Definition bytes only. Approval, receipts, history, sessions and runs stay local.
    return { format: 'browserctrl-site-plugin-bundle', bundleVersion: 1, digest, definition };
  }
  import(bundle, { baseRevision, sessionId = null, reason = '' } = {}) {
    if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle) || bundle.format !== 'browserctrl-site-plugin-bundle' || bundle.bundleVersion !== 1) throw fail('INVALID_BUNDLE', 'Invalid plugin bundle.');
    // Sibling approval, active, receipt, history and run fields are ignored. They cannot activate a plugin.
    const definition = validateSitePlugin(bundle.definition);
    if (typeof bundle.digest !== 'string' || definitionDigest(definition) !== bundle.digest) throw fail('PLUGIN_DIGEST_MISMATCH', 'Bundle digest mismatch.');
    return this.propose(definition, { baseRevision, sessionId, reason, source: 'import' });
  }
  history(pluginId) {
    const state = this.state(pluginId);
    if (!state.revision) throw fail('PLUGIN_NOT_FOUND', 'Unknown plugin.');
    const keep = ['revision', 'at', 'decision', 'reason', 'source', 'parentRevision', 'supersededBy'];
    const published = this.publish(state);
    const proposals = state.proposals.map(p => ({ revision: p.revision, status: p.status, ...(p.supersededBy !== undefined ? { supersededBy: p.supersededBy } : {}), ...(p.stack ? { stack: p.stack } : {}) }));
    return { success: true, pluginId: state.id, activeRevision: state.active?.revision ?? null, ...(published.stack ? { stack: published.stack } : {}), proposals, history: state.history.map(entry => Object.fromEntries(keep.filter(key => entry[key] !== undefined && entry[key] !== '').map(key => [key, entry[key]]))) };
  }
  restore(pluginId, rev, { baseRevision, reason = '', sessionId = null } = {}) {
    if (!Number.isSafeInteger(baseRevision)) throw fail('REVISION_CONFLICT', 'baseRevision is required and must match the latest revision.');
    const record = this.get(pluginId, rev);
    // A restore is a new proposal. It never moves the active pointer back.
    return this.propose(record.definition, { baseRevision, sessionId, source: 'restore', reason: reason || 'Restore an older revision', parentRevision: rev });
  }
  saveRun(run) { write(this.file('runs', opaque(run.runId)), run); }
  getRun(runId, { reconcile = true } = {}) {
    const run = read(this.file('runs', opaque(runId)));
    if (reconcile && run.state === 'running') { run.state = run.dispatched ? 'needs_review' : 'blocked'; run.success = false; run.code = 'RUN_INTERRUPTED'; run.uncertainAction = run.dispatched ? run.stepKey : undefined; }
    return run;
  }
}
