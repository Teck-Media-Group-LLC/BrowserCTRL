import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SITE_PLUGIN_TOOLS, SITE_PLUGIN_TOOL_NAMES } from '../src/sitePluginTools.js';
import { filterToolsForProvider, toolListChangeNotifier } from '../src/providerTools.js';
import { BrokerClient } from '../src/brokerClient.js';
test('exact fourteen closed site-plugin schemas; confirmSensitive only on run_native_tool',()=>{
  assert.deepEqual([...SITE_PLUGIN_TOOL_NAMES],['list_site_plugins','get_site_plugin','propose_site_plugin','propose_site_element','propose_site_verb','test_site_verb','list_site_verbs','run_site_verb','get_site_verb_run','export_site_plugin','import_site_plugin','get_site_plugin_history','restore_site_plugin_revision','run_native_tool']);
  for(const t of SITE_PLUGIN_TOOLS){
    assert.equal(t.inputSchema.type,'object');
    assert.equal(t.inputSchema.additionalProperties,false);
    assert(!/approve|admin/.test(t.name));
    if (t.name === 'run_native_tool') assert.equal(t.inputSchema.properties.confirmSensitive.type, 'boolean');
    else assert(!('confirmSensitive' in t.inputSchema.properties));
  }
  const get=n=>SITE_PLUGIN_TOOLS.find(t=>t.name===n).inputSchema;
  for(const n of ['run_site_verb','test_site_verb','list_site_verbs','propose_site_element'])assert(get(n).required.includes('tabId'));
  for(const n of ['propose_site_element','propose_site_verb'])assert(get(n).required.includes('baseRevision'));
  assert.equal(get('propose_site_plugin').properties.baseRevision.minimum,0);assert.equal(get('propose_site_plugin').properties.reason.maxLength,1000);assert.equal(get('propose_site_plugin').required.includes('reason'),false);assert.equal(get('run_site_verb').properties.params.additionalProperties.type.length,3);
  assert(!get('export_site_plugin').required.includes('revision'));assert(get('import_site_plugin').required.includes('bundle'));assert(get('restore_site_plugin_revision').required.includes('baseRevision'));assert.equal(get('import_site_plugin').properties.baseRevision.minimum,0);
});
test('authoring/catalog schemas stay available with headless and broker reports runtime availability',()=>{
  assert.deepEqual(filterToolsForProvider(SITE_PLUGIN_TOOLS,{providerType:'playwright',supportedTools:[]}),SITE_PLUGIN_TOOLS);
});
test('catalog revision participates in deduplicated list_changed notifier',()=>{
  const events=[],notify=toolListChangeNotifier(e=>events.push(e));const status={providerId:'real',bindingRevision:1,sitePluginCatalogRevision:0};
  notify(status);notify(status);notify({...status,sitePluginCatalogRevision:1});notify({...status,sitePluginCatalogRevision:1});assert.equal(events.length,1);assert.equal(events[0].method,'notifications/tools/list_changed');
});
test('approval, disable, capability, and provider changes each emit list_changed',()=>{
  const events=[],notify=toolListChangeNotifier(e=>events.push(e));
  const provider={providerType:'playwright',providerId:'parity',supportedTools:['list_tabs','resolve_descriptor']};
  let revision=0;
  const status=extra=>({providerId:'parity',bindingRevision:1,sitePluginCatalogRevision:revision,extension:{status:{provider}},...extra});
  notify(status());
  revision=1;notify(status());
  revision=2;notify(status());
  provider.supportedTools=['list_tabs'];notify(status());
  notify(status({providerId:'other'}));
  assert.equal(events.length,4);
  assert.ok(events.every(event=>event.method==='notifications/tools/list_changed'));
});
test('thin client cannot smuggle an admin envelope and server wraps all plugin results as untrusted',()=>{
  const client=Object.create(BrokerClient.prototype);client._send=m=>m;
  assert.deepEqual(client.sitePluginOp('propose_site_plugin',{type:'SITE_PLUGIN_ADMIN',op:'approve'}),{type:'SITE_PLUGIN_OP',op:'propose_site_plugin'});
  const source=fs.readFileSync(new URL('../index.js',import.meta.url),'utf8');assert.match(source,/\.\.\.SITE_PLUGIN_TOOLS/);assert.match(source,/SITE_PLUGIN_TOOL_NAMES\.has\(name\)/);assert.match(source,/wrapPageSourced\(name, payload\)/);assert.match(source,/plugins:\{type:'string'\}/);
});
