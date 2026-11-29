#!/usr/bin/env node
// Unit test for the broker-native flow store (v2.13.0). Runs against a
// throwaway BROWSERCTRL_HOME; no broker, no network.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-flowstore-'));
process.env.BROWSERCTRL_HOME = home;
delete process.env.BROWSERCTRL_EDITION;

const { createFlowStore, readEditionConfig } = await import('../src/flowStore.js');

const flow = {
  flowFormat: 1,
  name: 'test-flow',
  description: 'test',
  origin: 'https://example.com',
  startUrl: 'https://example.com',
  params: { q: { description: 'x', required: true } },
  steps: [
    { tool: 'create_tab', args: { url: '{{startUrl}}' } },
    { tool: 'click_element', args: { query: 'Buy' }, sensitive: true }
  ]
};
const check = (text) => ({ tool: 'get_page_text', target: 'entry', args: { selector: '#status' }, path: 'text', op: 'equals', value: text });
const automation = {
  flowFormat: 1,
  executionMode: 'automation-v1',
  name: 'automation-test',
  description: 'guarded test automation',
  bindings: { entry: { url: 'https://example.com/record/7' } },
  guards: [check('account-7')],
  steps: [{ key: 'save-state', label: 'Save state', tool: 'click_element', target: 'entry', args: { query: 'Save' }, after: [check('saved')] }]
};
const copy = (value) => JSON.parse(JSON.stringify(value));

let pass = 0;
const ok = (cond, label) => { assert(cond, label); pass++; console.log(`  ok ${label}`); };

// Edition defaults to standalone with no config file.
ok(readEditionConfig().edition === 'standalone', 'edition defaults to standalone');
const store = createFlowStore();
ok(store.edition === 'standalone', 'createFlowStore returns local store');

// Empty list.
ok((await store.list()).count === 0, 'empty store lists zero flows');

// Save + summary shape.
const saved = await store.save(flow);
ok(saved.saved === 'test-flow' && saved.replaced === false, 'save reports name, not replaced');
ok(saved.summary.sensitiveSteps === 1 && saved.summary.steps === 2, 'summary counts steps and sensitive steps');

// Duplicate save refused without overwrite; allowed with.
await assert.rejects(() => store.save(flow), (e) => e.code === 'FLOW_EXISTS');
pass++; console.log('  ok duplicate save refused (FLOW_EXISTS)');
ok((await store.save(flow, { overwrite: true })).replaced === true, 'overwrite save replaces');
ok((await store.revisions('test-flow')).revisions.some((r) => r.reason === 'overwrite'), 'overwrite creates a revision');

// Get round-trips content; file is 0600.
const got = await store.get('test-flow');
ok(got.flow.steps.length === 2 && got.flow.name === 'test-flow', 'get round-trips the flow');
const mode = fs.statSync(path.join(home, 'flows', 'test-flow.flow.json')).mode & 0o777;
ok(mode === 0o600, 'flow file mode is 0600');

// Validation: bad names and formats rejected.
await assert.rejects(() => store.save({ ...flow, name: 'Bad Name!' }), (e) => e.code === 'INVALID_FLOW');
pass++; console.log('  ok invalid name rejected');
await assert.rejects(() => store.save({ ...flow, flowFormat: 2 }), (e) => e.code === 'INVALID_FLOW');
pass++; console.log('  ok wrong flowFormat rejected');
await assert.rejects(() => store.get('../../etc/passwd'), (e) => e.code === 'INVALID_FLOW_NAME');
pass++; console.log('  ok path-traversal name rejected');

// Delete.
ok((await store.remove('test-flow')).deleted === 'test-flow', 'delete removes flow');
await assert.rejects(() => store.get('test-flow'), (e) => e.code === 'FLOW_NOT_FOUND');
pass++; console.log('  ok deleted flow is gone (FLOW_NOT_FOUND)');
const deletedHistory = await store.revisions('test-flow');
const deletedRevision = deletedHistory.revisions.find((r) => r.reason === 'deleted');
ok(!!deletedRevision, 'delete retains a recoverable revision');
const archivedList = await store.list();
ok(archivedList.archivedCount === 1 && archivedList.archivedFlows[0]?.name === 'test-flow', 'deleted flow remains visible as archived-only');
ok((await store.restore('test-flow', deletedRevision.revisionId)).restored === 'test-flow', 'archived revision restores');
ok((await store.get('test-flow')).flow.name === 'test-flow', 'restored flow is active again');

// Standalone storage splits new automations from agent-guided flow memory.
const savedAutomation = await store.save(automation);
ok(savedAutomation.saved === 'automation-test', 'automation saves through the composite store');
const automationPath = path.join(home, 'automation-runs', 'definitions', 'automation-test.flow.json');
ok(fs.existsSync(automationPath) && !fs.existsSync(path.join(home, 'flows', 'automation-test.flow.json')), 'automation definition is stored separately from flow memory');
ok((await store.get('automation-test')).flow.executionMode === 'automation-v1', 'separate automation remains retrievable');
ok((await store.save({ ...copy(automation), flowFormat: 2, name: 'automation-v2' })).saved === 'automation-v2', 'automation flowFormat 2 saves through the automation store');
ok((await store.save({ ...copy(automation), description: 'revised automation' }, { overwrite: true })).replaced, 'automation overwrite stays in its own store');
ok((await store.revisions('automation-test')).revisions.some((revision) => revision.reason === 'overwrite'), 'automation revisions remain available');
await assert.rejects(() => store.trashHistory('automation-test'), (e) => e.code === 'FLOW_ACTIVE');
pass++; console.log('  ok active history cannot be trashed');
await store.remove('automation-test');
const removedAutomation = await store.revisions('automation-test');
ok(removedAutomation.revisions.some((revision) => revision.reason === 'deleted'), 'automation delete remains recoverable');
ok((await store.restore('automation-test', removedAutomation.revisions.find((revision) => revision.reason === 'deleted').revisionId)).restored === 'automation-test', 'automation revision restores through the composite store');
await store.remove('automation-test');
const trash = await store.trashHistory('automation-test');
ok(fs.existsSync(trash.trashPath) && !fs.existsSync(path.join(home, 'automation-runs', 'definitions', '.history', 'automation-test')), 'archived-only automation history moves to recoverable trash');

// Automations created before the split remain in the legacy flow directory.
const legacyAutomation = { ...copy(automation), name: 'legacy-automation' };
fs.writeFileSync(path.join(home, 'flows', 'legacy-automation.flow.json'), JSON.stringify(legacyAutomation));
ok((await store.get('legacy-automation')).flow.name === 'legacy-automation', 'legacy automation in flow memory remains accessible');
await assert.rejects(() => store.save(legacyAutomation), (e) => e.code === 'FLOW_EXISTS');
const updatedLegacy = { ...copy(legacyAutomation), description: 'updated legacy automation' };
ok((await store.save(updatedLegacy, { overwrite: true })).replaced, 'same-mode legacy automation overwrites in its original store');
ok(fs.existsSync(path.join(home, 'flows', 'legacy-automation.flow.json')) && !fs.existsSync(path.join(home, 'automation-runs', 'definitions', 'legacy-automation.flow.json')), 'legacy automation update does not migrate or duplicate data');
ok((await store.revisions('legacy-automation')).revisions.some((revision) => revision.reason === 'overwrite'), 'legacy automation retains its flow-directory history');
await assert.rejects(() => store.save({ ...copy(flow), name: 'legacy-automation' }), (e) => e.code === 'FLOW_EXISTS');
pass++; console.log('  ok split store refuses cross-kind migration for legacy automation');

// Identical names in both roots are never silently selected for destructive
// operations or execution.
const duplicate = { ...copy(automation), name: 'duplicate-automation' };
fs.writeFileSync(path.join(home, 'flows', 'duplicate-automation.flow.json'), JSON.stringify(duplicate));
fs.mkdirSync(path.join(home, 'automation-runs', 'definitions'), { recursive: true });
fs.writeFileSync(path.join(home, 'automation-runs', 'definitions', 'duplicate-automation.flow.json'), JSON.stringify(duplicate));
for (const operation of [() => store.get('duplicate-automation'), () => store.list(), () => store.revisions('duplicate-automation')]) {
  await assert.rejects(operation, (e) => e.code === 'FLOW_AMBIGUOUS');
  pass++; console.log('  ok duplicate cross-store name rejected (FLOW_AMBIGUOUS)');
}
fs.unlinkSync(path.join(home, 'flows', 'duplicate-automation.flow.json'));
fs.unlinkSync(path.join(home, 'automation-runs', 'definitions', 'duplicate-automation.flow.json'));

// An explicit directory preserves the legacy single-directory store for
// focused tests and callers that deliberately opt out of the split layout.
const directDir = path.join(home, 'direct-flow-store');
const directStore = createFlowStore({ dir: directDir });
await directStore.save({ ...copy(automation), name: 'direct-automation' });
ok(fs.existsSync(path.join(directDir, 'direct-automation.flow.json')), 'explicit dir keeps single-directory behavior');

// New storage settings apply to a newly constructed store only; an existing
// composite store keeps its resolved roots for its whole lifetime.
const configuredFlows = path.join(home, 'configured-flows');
const configuredAutomations = path.join(home, 'configured-automations');
fs.writeFileSync(path.join(home, 'storage.json'), JSON.stringify({ flows: configuredFlows, automations: configuredAutomations }));
const configuredStore = createFlowStore();
await configuredStore.save({ ...copy(flow), name: 'configured-flow' });
await configuredStore.save({ ...copy(automation), name: 'configured-automation' });
ok(fs.existsSync(path.join(configuredFlows, 'configured-flow.flow.json')) && fs.existsSync(path.join(configuredAutomations, 'definitions', 'configured-automation.flow.json')), 'configured split roots are resolved at construction');
const laterFlows = path.join(home, 'later-flows');
fs.writeFileSync(path.join(home, 'storage.json'), JSON.stringify({ flows: laterFlows, automations: path.join(home, 'later-automations') }));
await configuredStore.save({ ...copy(flow), name: 'still-configured' });
ok(fs.existsSync(path.join(configuredFlows, 'still-configured.flow.json')) && !fs.existsSync(path.join(laterFlows, 'still-configured.flow.json')), 'existing store does not rebind after storage settings change');

// centralctrl edition scaffold refuses loudly.
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ edition: 'centralctrl' }));
const cctrlStore = createFlowStore();
ok(cctrlStore.edition === 'centralctrl', 'config selects centralctrl edition');
await assert.rejects(() => cctrlStore.list(), (e) => e.code === 'EDITION_NOT_READY');
pass++; console.log('  ok centralctrl backend refuses with EDITION_NOT_READY');

fs.rmSync(home, { recursive: true, force: true });
console.log(`flow-store: ${pass} assertions passed`);
