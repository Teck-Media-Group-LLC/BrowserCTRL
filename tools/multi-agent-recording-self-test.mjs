#!/usr/bin/env node
// Opt-in: creates only local fixture tabs, retains its verification recording,
// and exercises two persistent agent sessions against a scoped demonstration.
// Fixture application events test admission, not physical human provenance.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const version = JSON.parse(fs.readFileSync(new URL('../extension/manifest.json', import.meta.url))).version;
const delay = ms => new Promise(r => setTimeout(r, ms));
function client(label) {
  const child = spawn(process.execPath, [root + '/mcp-server/index.js'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let seq = 0, buffer = '', stderr = '';
  const pending = new Map();
  child.stderr.on('data', c => { stderr = (stderr + c).slice(-1500); });
  child.stdout.on('data', c => {
    buffer += c;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line), p = pending.get(m.id);
      if (p) { clearTimeout(p.timer); pending.delete(m.id); p.resolve(m); }
    }
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timeout: ' + stderr)); }, 45000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', id, method, params}) + '\n');
  });
  const call = async (name, args = {}) => {
    const m = await rpc('tools/call', {name, arguments:args});
    if (m.error) throw new Error(JSON.stringify(m.error));
    const text = (m.result.content || []).filter(x => x.type === 'text').map(x => x.text).join('\n');
    const match = text.match(/==== BEGIN UNTRUSTED PAGE CONTENT ====\n([\s\S]*?)\n==== END/);
    return JSON.parse(match ? match[1] : text);
  };
  const init = async () => {
    await rpc('initialize', {protocolVersion:'2024-11-05', capabilities:{}, clientInfo:{name:label,version:'1'}});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized',params:{}})+'\n');
    const configured = await call('configure_session', {label, agentId:label,tabGroups:true});
    assert.equal(configured.success,true);
  };
  return {call, init, close:()=>child.stdin.end()};
}
let fire = false;
const fixture = http.createServer((req,res) => {
  res.setHeader('Cache-Control','no-store');
  if (req.url === '/event') {
    const triggered = fire; fire = false;
    res.setHeader('Content-Type','application/json'); return res.end(JSON.stringify({fire:triggered}));
  }
  res.setHeader('Content-Type','text/html');
  res.end(`<!doctype html><title>BrowserCTRL concurrency fixture</title><main><h1>Concurrency fixture</h1><label>Test value <input aria-label="Test value"></label><p id="status">Ready</p></main>${req.url === '/human' ? `<script>let fired=false;setInterval(async()=>{if(fired)return;const p=await(await fetch('/event')).json();if(!p.fire)return;fired=true;const i=document.querySelector('input');i.value='human-fixture-value';i.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('#status').textContent='Demonstration captured';},150);</script>`:''}`);
});
await new Promise(r=>fixture.listen(0,'127.0.0.1',r));
const url = 'http://127.0.0.1:'+fixture.address().port;
const control=client('BC241 verifier'), a=client('BC241 agent A'), b=client('BC241 agent B');
const clients=[control,a,b];
const owned=[];
let recording=false;
const good = async (c,name,args) => { const r=await c.call(name,args); assert.equal(r.success,true,`${name}: ${JSON.stringify(r)}`); return r; };
try {
  await Promise.all(clients.map(c=>c.init()));
  await good(control,'configure_session',{tabGroups:false});
  const status = await good(control,'get_bridge_status');
  assert.equal(status.server.version,version);
  assert.equal(status.extension.status.extensionVersion,version);
  const human = await good(control,'create_tab_and_wait',{url:url+'/human'}); owned.push([control,human.tabId]);
  await good(control,'release_tab',{tabId:human.tabId});
  const ta=await good(a,'create_tab_and_wait',{url:url+'/agent-a',active:false}); owned.push([a,ta.tabId]);
  const tb=await good(b,'create_tab_and_wait',{url:url+'/agent-b',active:false}); owned.push([b,tb.tabId]);
  const started=await good(control,'start_recording',{name:'browserctrl-241-multiagent-verification',tabIds:[human.tabId],captureScreenshots:false}); recording=true;
  const id=started.recordingId;
  await Promise.all([
    good(a,'type_text',{tabId:ta.tabId,query:'^Test value$',text:'agent-A-excluded'}),
    good(b,'type_text',{tabId:tb.tabId,query:'^Test value$',text:'agent-B-excluded'})
  ]);
  const denied=await a.call('type_text',{tabId:human.tabId,query:'^Test value$',text:'forbidden-agent-value'});
  assert.equal(denied.code,'RECORDING_TAB_PROTECTED');
  const deniedLease=await b.call('lease_tab',{tabId:human.tabId});
  assert.equal(deniedLease.code,'RECORDING_TAB_PROTECTED');
  await good(b,'get_page_text',{tabId:human.tabId});
  fire=true;
  let recorded;
  for (let i=0;i<30;i++) {
    await delay(200);
    recorded=await good(control,'read_recording',{recordingId:id});
    if(recorded.events?.some(e=>e.value==='human-fixture-value'))break;
  }
  assert(recorded.events.some(e=>e.value==='human-fixture-value'));
  assert(recorded.events.every(e=>e.tabId===human.tabId));
  assert(!JSON.stringify(recorded).includes('agent-A-excluded'));
  assert(!JSON.stringify(recorded).includes('agent-B-excluded'));
  assert(!JSON.stringify(recorded).includes('forbidden-agent-value'));
  await good(control,'stop_recording'); recording=false;
  const persisted=await good(control,'read_recording',{recordingId:id});
  assert(persisted.events.some(e=>e.value==='human-fixture-value'));
  let grouped=false, groupB=null;
  const groupPermissionGranted = status.extension.status.tabGroups?.permission === 'granted';
  for(let i=0;i<15;i++) {
    const inventory=await good(control,'list_tabs');
    const tabs=inventory.tabs||[];
    const at=tabs.find(t=>t.id===ta.tabId||t.tabId===ta.tabId);
    const bt=tabs.find(t=>t.id===tb.tabId||t.tabId===tb.tabId);
    if(at?.groupId>=0&&bt?.groupId>=0) {assert.notEqual(at.groupId,bt.groupId);groupB=bt.groupId;grouped=true;break;}
    await delay(500);
  }
  if (groupPermissionGranted) assert(grouped, 'enabled grouping must separate both agents');
  if (grouped) {
    await good(a,'release_tab',{tabId:ta.tabId});
    let cleaned=false;
    for(let i=0;i<20;i++) {
      const inventory=await good(control,'list_tabs');
      const at=inventory.tabs.find(t=>t.id===ta.tabId||t.tabId===ta.tabId);
      const bt=inventory.tabs.find(t=>t.id===tb.tabId||t.tabId===tb.tabId);
      if(at?.groupId===-1&&bt?.groupId===groupB){cleaned=true;break;}
      await delay(250);
    }
    assert(cleaned,'releasing A must ungroup only A while B remains grouped');
  }
  console.log(JSON.stringify({success:true,recordingId:id,eventCount:persisted.events.length,twoAgentsIsolated:true,recordingPersisted:true,separateAgentGroups:grouped}));
} finally {
  if(recording)await control.call('stop_recording').catch(()=>{});
  for(const [c,tabId] of owned.reverse())await c.call('close_tab',{tabId,confirmSensitive:true}).catch(()=>{});
  clients.forEach(c=>c.close());
  await new Promise(r=>{fixture.close(r);fixture.closeAllConnections();});
}
