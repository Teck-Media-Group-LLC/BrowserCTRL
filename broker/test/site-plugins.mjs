// Offline only: temporary storage, EventEmitter sockets, no ports or browsers.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { validateSitePlugin, definitionDigest, canonicalJSON, bindParameters, stableAttribute } from '../src/sitePluginSchema.js';
import { SitePluginStore } from '../src/sitePluginStore.js';
import { SitePluginRunner, compileDescriptor, emptyContentEditableBlocked } from '../src/sitePluginRunner.js';
import { BrokerState } from '../src/state.js';
import { attachExtensionServer, handleSitePluginAdmin, handleSessionAdmin } from '../src/extensionLink.js';
import { attachClientServer, executeAutomationCommand, handleSitePluginOp } from '../src/clientLink.js';
import { setSecret } from '../src/secrets.js';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-site-plugins-'));
process.env.BROWSERCTRL_HOME = path.join(root, 'home');
const fixture = JSON.parse(fs.readFileSync(new URL('../../tools/fixtures/site-plugins/intercom.plugin.json', import.meta.url)));
const clone = x => structuredClone(x);
const bad = change => { const d = clone(fixture); change(d); assert.throws(() => validateSitePlugin(d), { code: 'INVALID_SITE_PLUGIN' }); };
const cases = {
  'closed definition': d => d.local = { approval: true },
  'format': d => d.format = 'other', 'schemaVersion': d => d.schemaVersion = 2, 'ranking': d => d.ranking = 'v2',
  'id': d => d.id = '../escape', 'version': d => d.version = 'latest', 'title empty': d => d.title = '', 'title oversized': d => d.title = 'x'.repeat(1001),
  'size': d => d.title = 'x'.repeat(256*1024), 'missing field': d => delete d.elements,
  'empty scope': d => d.siteScope = [], 'scope size': d => d.siteScope = Array.from({length:21},(_,i)=>`host${i}.com`),
  'duplicate scope': d => d.siteScope = ['example.com','example.com'], 'normalized duplicate scope': d => d.siteScope = ['https://example.com/a','https://example.com/b'],
  'filesystem scope': d => d.siteScope = ['/tmp/site'], 'windows scope': d => d.siteScope = ['C:\\tmp'], 'file scheme': d => d.siteScope = ['file:///tmp/a'],
  'universal scope': d => d.siteScope = ['*'], 'wildcard universal scope': d => d.siteScope = ['https://*'], 'malformed origin': d => d.siteScope = ['https://'],
  'credential origin': d => d.siteScope = ['https://user:password@example.com'], 'malformed host': d => d.siteScope = ['a:b:c'],
  'elements empty': d => d.elements = {}, 'elements limit': d => { for(let i=0;i<101;i++)d.elements[`el${i}`]=clone(d.elements.inbox); },
  'element name': d => d.elements.Bad = clone(d.elements.inbox), 'element missing field': d => delete d.elements.inbox.description,
  'element closed': d => d.elements.inbox.id = 'runtime', 'unknown container': d => d.elements.inbox.container = 'absent',
  'cycle': d => d.elements.inbox.container = 'composer', 'graph depth': d => {for(let i=0;i<10;i++)d.elements[`c${i}`]={...clone(d.elements.inbox),container:i?`c${i-1}`:null};},
  'cross frame': d => d.elements.composer.frame = {kind:'iframe',selector:'iframe',siteScope:['example.com']},
  'invalid frame': d => d.elements.inbox.frame = {kind:'top',frameId:0}, 'iframe missing scope': d => d.elements.inbox.frame = {kind:'iframe',selector:'iframe'},
  'iframe universal': d => d.elements.inbox.frame = {kind:'iframe',selector:'iframe',siteScope:['*']},
  'signals min': d => d.elements.inbox.signals = [d.elements.inbox.signals[0]], 'signals max': d => d.elements.inbox.signals = Array(11).fill(d.elements.inbox.signals[0]),
  'structural document': d => { d.elements.inbox.signals.push({ kind: 'structural', role: 'textbox', editable: true, required: true }); },
  'structural role': d => { d.elements.composer.signals.push({ kind: 'structural', role: 'dialog', required: true }); },
  'structural popup': d => { d.elements.composer.signals.push({ kind: 'structural', role: 'button', haspopup: 'false', required: true }); },
  'anchor aria': d => { d.elements.send.anchor = true; d.elements.send.signals = [{ kind: 'attribute', name: 'aria-label', value: 'Send', required: true }]; },
  'leaf test id': d => { d.elements.send.signals = [{ kind: 'attribute', name: 'data-testid', value: 'composer-send', required: true }]; },
  'signal closed': d => d.elements.inbox.signals[0].html = 'x', 'signal missing': d => delete d.elements.inbox.signals[0].role,
  'signal required type': d => d.elements.inbox.signals[0].required = 'yes', 'signal invalid kind': d => d.elements.inbox.signals[0].kind = 'javascript',
  'signal empty text': d => d.elements.inbox.signals[1].value = '', 'signal name': d => d.elements.inbox.signals[1].name = 'onclick',
  'browserctrl handle': d => d.elements.inbox.signals[1].name = 'data-browserctrl-id', 'session token': d => d.elements.inbox.signals[1].name = 'data-session-token',
  'generated id': d => d.elements.inbox.signals[1] = {kind:'attribute',name:'id',value:'react-123456'},
  'uuid attr': d => d.elements.inbox.signals[1].value = 'e387bd8e-5fad-407f-9b5d-823e1a6b19af',
  'secret attr': d => d.elements.inbox.signals[1].value = 'customer@example.com',
  'parameter CSS': d => d.elements.inbox.cssFallback = {param:'query'}, 'parameter scope': d => d.siteScope = [{param:'query'}],
  'parameter attr name': d => d.elements.inbox.signals[1].name = {param:'query'}, 'parameter attr value': d => d.elements.inbox.signals[1].value = {param:'query'},
  'string interpolation': d => d.elements.inbox.cssFallback = '{{query}}', 'undeclared signal': d => d.elements.conversation_result.signals[0].name = {param:'missing'},
  'verbs empty': d => d.verbs = {}, 'verbs limit': d => { for(let i=0;i<51;i++)d.verbs[`verb${i}`]=clone(d.verbs.reply); },
  'verb closed': d => d.verbs.reply.authorize = true, 'verb missing field': d => delete d.verbs.reply.guards,
  'params limit': d => {for(let i=0;i<21;i++)d.verbs.reply.params[`p${i}`]=clone(d.verbs.reply.params.text)},
  'parameter closed': d => d.verbs.reply.params.text.regex = '.', 'parameter missing': d => delete d.verbs.reply.params.text.required,
  'parameter type': d => d.verbs.reply.params.text.type = 'object', 'param boolean flags': d => d.verbs.reply.params.text.allowSecret = 'true',
  'parameter default typing': d => d.verbs.reply.params.text.default = 1, 'parameter enum typing': d => d.verbs.reply.params.text.enum = [1],
  'enum duplicate': d => d.verbs.reply.params.text.enum = ['a','a'], 'enum empty': d => d.verbs.reply.params.text.enum = [], 'enum limit': d => d.verbs.reply.params.text.enum = Array.from({length:51},(_,i)=>String(i)),
  'length reversed': d => d.verbs.reply.params.text.minLength = 30000, 'max length': d => d.verbs.reply.params.text.maxLength = 20001,
  'string numeric bounds': d => d.verbs.reply.params.text.minimum = 0, 'number length': d => d.verbs.reply.params.extra = {...clone(d.verbs.reply.params.text),type:'number'},
  'numeric reversed': d => d.verbs.reply.params.extra = {type:'number',description:'x',required:false,sensitive:false,allowSecret:false,minimum:2,maximum:1},
  'secret number': d => d.verbs.reply.params.extra = {type:'number',description:'x',required:false,sensitive:false,allowSecret:true},
  'identity reference': d => d.verbs.reply.identityElements = ['absent'], 'identity duplicate': d => d.verbs.reply.identityElements = ['composer','composer'], 'identity limit': d => d.verbs.reply.identityElements = Array.from({length:11},(_,i)=>`el${i}`),
  'checks max': d => d.verbs.reply.guards = Array(11).fill(d.verbs.reply.guards[0]), 'check tool': d => d.verbs.reply.guards[0].tool = 'evaluate_script',
  'check path contract': d => d.verbs.reply.guards[0].path = 'innerText', 'check path prototype': d => d.verbs.reply.guards[0].path = 'constructor.name',
  'check path size': d => d.verbs.reply.guards[0].path = 'x'.repeat(101), 'check missing value': d => delete d.verbs.reply.guards[0].value,
  'exists with value': d => d.verbs.reply.guards[0].op = 'exists', 'check op': d => d.verbs.reply.guards[0].op = 'regex',
  'check closed': d => d.verbs.reply.guards[0].selector = '#x', 'check param undeclared': d => d.verbs.reply.guards[0].value = {param:'missing'},
  'check type incompatible': d => d.verbs.reply.guards[0].value = true, 'includes needs text path': d => d.verbs.reply.steps[0].after[0] = {tool:'resolve_target',element:'send',path:'unique',op:'includes',value:'true'},
  'newIncludes guards': d => d.verbs.reply.guards[0].op = 'newIncludes', 'newIncludes before': d => d.verbs.reply.steps[3].before[0].op = 'newIncludes',
  'newIncludes verify': d => d.verbs.reply.steps[4].checks[0].op = 'newIncludes', 'newIncludes boolean': d => d.verbs.reply.steps[0].after[0].op = 'newIncludes',
  'step min': d => d.verbs.reply.steps = [], 'step max': d => d.verbs.reply.steps = Array(65).fill(d.verbs.reply.steps[0]), 'duplicate step keys': d => d.verbs.reply.steps[1].key = 'open_mode',
  'step name': d => d.verbs.reply.steps[0].key = 'UPPER', 'step missing': d => delete d.verbs.reply.steps[0].sensitive, 'step closed': d => d.verbs.reply.steps[0].confirmSensitive = true,
  'action script': d => d.verbs.reply.steps[0].tool = 'evaluate_script', 'action missing element': d => d.verbs.reply.steps[0].element = 'absent', 'action tool param': d => d.verbs.reply.steps[0].tool = {param:'text'},
  'action after min': d => d.verbs.reply.steps[0].after = [], 'args closed': d => d.verbs.reply.steps[0].args.confirmSensitive = true,
  'args input mode': d => d.verbs.reply.steps[0].args.inputMode = 'magic', 'type requires mode': d => delete d.verbs.reply.steps[2].args.mode,
  'type scalar mismatch': d => d.verbs.reply.steps[2].args.text = true, 'type param mismatch': d => d.verbs.reply.params.text.type = 'boolean',
  'postconditions min': d => d.verbs.reply.postconditions = [], 'verify closed': d => d.verbs.reply.steps[4].args = {},
  'secret check': d => d.verbs.reply.guards[0].value = '{{secret:pw}}', 'totp metadata': d => d.title = '{{totp:pw}}',
  'secret default': d => d.verbs.reply.params.text.default = '{{secret:pw}}', 'secret css': d => d.elements.inbox.cssFallback = '{{secret:pw}}',
  'secret other action': d => d.verbs.reply.steps[0].args.inputMode = '{{secret:pw}}', 'allowSecret checks': d => d.verbs.reply.params.text.allowSecret = true,
  'malformed secret template': d => d.verbs.reply.steps[2].args.text = '{{secret:}}',
};
for (const [label, change] of Object.entries(cases)) test(`validator rejects ${label}`, () => bad(change));
test('valid fixture, canonical digest, normalized host/origin scopes and inherited frames', () => {
  const d = validateSitePlugin(fixture); assert.equal(d.id, 'intercom');
  assert.equal(definitionDigest(d), definitionDigest(Object.fromEntries(Object.entries(d).reverse())));
  assert.equal(canonicalJSON({b:2,a:1}), '{"a":1,"b":2}');
  d.siteScope=['HTTPS://Example.com/path','*.example.net']; assert.deepEqual(validateSitePlugin(d).siteScope,['https://example.com','*.example.net']);
  d.elements.inbox.frame={kind:'iframe',selector:'iframe[name=inbox]',siteScope:['https://example.com/path']};
  const normalized=validateSitePlugin(d); assert.equal(compileDescriptor(normalized,'composer',{text:'x'}).frame.siteScope[0],'https://example.com');
  assert(stableAttribute('data-testid','composer-text-area'));
});
test('parameter binding is typed, bounded, defaulted, and cannot smuggle secret templates', () => {
  const v=clone(fixture.verbs.reply); assert.deepEqual(bindParameters(v,{text:'hello'}),{text:'hello'});
  for(const p of [{}, {text:1},{text:''},{text:'x',extra:'y'},{text:'{{secret:pw}}'},{text:'{{totp:pw}}'}])assert.throws(()=>bindParameters(v,p));
  v.params.extra={type:'integer',description:'x',required:false,sensitive:false,allowSecret:false,default:2,enum:[2,3],minimum:1,maximum:4};
  assert.equal(bindParameters(v,{text:'ok'}).extra,2);for(const value of [1.5,5,1])assert.throws(()=>bindParameters(v,{text:'ok',extra:value}));
});
test('allowed calls, control keys, inspect paths, literal secret typing and all JSON bounds', () => {
  for(const [tool,args] of [['set_checkbox',{checked:true}],['select_option',{value:'reply'}],['press_key',{key:'Control+a'}],['wait_for_text',{text:'Ready',timeoutMs:100}],['wait_for_selector',{timeoutMs:10000}]]) {
    const d=clone(fixture);d.verbs.reply.steps[0].tool=tool;d.verbs.reply.steps[0].args=args;assert.equal(validateSitePlugin(d).id,'intercom');
  }
  for(const [tool,args] of [['set_checkbox',{checked:'true'}],['select_option',{value:1}],['press_key',{key:'hello world'}],['press_key',{key:'a'}],['wait_for_text',{text:'x',timeoutMs:99}],['wait_for_selector',{timeoutMs:10001}]])bad(d=>{d.verbs.reply.steps[0].tool=tool;d.verbs.reply.steps[0].args=args});
  const d=clone(fixture);d.verbs.reply.steps[2].args.text='{{secret:pw}}';assert(validateSitePlugin(d));
  d.verbs.reply.guards=[{tool:'inspect_element',element:'composer',path:'attributes.name',op:'exists'}];assert(validateSitePlugin(d));
  bad(d=>d.verbs.reply.guards=[{tool:'inspect_element',element:'composer',path:'attributes.constructor',op:'exists'}]);
  bad(d=>d.verbs.reply.params.text.enum=['x'.repeat(20001)]);
  bad(d=>d.verbs.reply.steps[0].after[0].value=Infinity);
  bad(d=>d.elements.inbox.signals[0].name={param:'query',extra:true});
  bad(d=>Object.defineProperty(d,'constructor',{value:'x',enumerable:true}));
});
class Socket extends EventEmitter {
  readyState=1;sent=[];handler=null;
  send(raw){const m=JSON.parse(raw);this.sent.push(m);if(m.type==='COMMAND'&&this.handler)queueMicrotask(async()=>{try{const r=await this.handler(m);this.receive({type:'RESULT',requestId:m.requestId,payload:r});}catch(e){this.receive({type:'RESULT',requestId:m.requestId,payload:{success:false,code:e.code||'EXTENSION_DISCONNECTED',error:e.message}})}});}
  receive(m){this.emit('message',Buffer.from(JSON.stringify(m)));}
  close(){this.readyState=3;this.emit('close',1000,'fixture');}
  commands(){return this.sent.filter(m=>m.type==='COMMAND');}
}
function env({ definition=fixture, approved=true }={}) {
  const state=new BrokerState({}), providers=new EventEmitter(), clients=new EventEmitter();
  attachExtensionServer(providers,state,{extensionToken:'fixture'});attachClientServer(clients,state,{token:'fixture'});
  const ext=new Socket();providers.emit('connection',ext,{headers:{},socket:{remoteAddress:'fake',remotePort:0}});
  const tools=['resolve_descriptor','capture_descriptor','list_tabs','inspect_element','read_field_value','get_page_text','click_element','type_text','press_key','set_checkbox','select_option','wait_for_text','wait_for_selector'];
  ext.receive({type:'CLIENT_HELLO',pairingToken:'fixture',provider:{providerType:'webextension',supportedTools:tools}});
  const session=state.createSession({socket:new Socket(),config:{browser:'real'}});state.leaseTab({sessionId:session.sessionId,tabId:42,explicit:true});
  let catalog=0;const store=new SitePluginStore({dir:path.join(root,crypto.randomUUID()),onCatalogChange:()=>{catalog++;state.sitePluginCatalogRevision=catalog}});
  state.sitePluginStore=store;store.propose(definition);
  if(approved){const r=store.review(definition.id,1,ext);store.approve(r.nonce,r.digest,ext);}
  const runner=new SitePluginRunner({state,store,command:(s,t,a,token)=>executeAutomationCommand(state,s,t,a,token)});state.sitePlugins=runner;
  const page={url:'https://app.intercom.com/inbox',document:'doc-a',identity:'Alice — Billing',composer:'',mode:'Reply',log:'',note:'',query:'',menu:false,hook:null,fail:null,frames:0};
  ext.handler=async m=>{
    if(page.hook){const r=await page.hook(m);if(r)return r;}
    const a=m.args, name=a.id?.replace(/^handle-/,'');
    if(m.action==='LIST_TABS')return{success:true,tabs:[{id:42,url:page.url}]};
    if(m.action==='RESOLVE_DESCRIPTOR'){
      const el=a.descriptor.element.name;
      if(page.fail?.element===el)return{success:false,code:page.fail.code,dispatched:false,diagnostic:page.fail.diagnostic||{candidateCount:2,candidates:[]},...(page.fail.signals?{signals:page.fail.signals}:{})};
      if(['reply_mode','note_mode'].includes(el)&&!page.menu)return{success:false,code:'ELEMENT_NOT_FOUND',dispatched:false};
      return{success:true,elementId:`handle-${el}`,score:100,families:['role_name','attribute'],documentId:page.document,frameId:page.frames};
    }
    if(a.sitePlugin&&a.sitePlugin.documentId!==page.document)return{success:false,code:'DOCUMENT_CHANGED',dispatched:false};
    if(m.action==='INSPECT')return{success:true,tag:name==='conversation_result'?'a':'button',attributes:name==='conversation_result'?{href:'#conversation'}:{}};
    if(m.action==='READ_VALUE')return{success:true,value:({composer:page.composer,mode_menu:page.mode,conversation_identity:page.identity,search:page.query})[name]??''};
    if(m.action==='GET_TEXT')return{success:true,text:a.selector.includes('reply_log')?page.log:page.note,truncated:false,totalCharsExact:true};
    if(m.action==='TYPE'){if(name==='composer')page.composer=a.text;else page.query=a.text;return{success:true};}
    if(m.action==='CLICK'){
      if(name==='mode_menu')page.menu=true;
      if(name==='reply_mode'){page.mode='Reply';page.menu=false;}
      if(name==='note_mode'){page.mode='Note';page.menu=false;}
      if(name==='send'){page.log+=page.composer;page.composer='';}
      if(name==='note_send'){page.note+=page.composer;page.composer='';}
      if(name==='conversation_result')page.identity=page.query;
      return{success:true};
    }
    return{success:false,code:'UNEXPECTED_FAKE_COMMAND',dispatched:false};
  };
  return{state,store,runner,session,ext,clients,providers,page};
}
const run=e=>e.runner.run(e.session,{pluginId:'intercom',verb:'reply',params:{text:'Private reply body'},tabId:42});
const mutations=e=>e.ext.commands().filter(m=>['CLICK','TYPE','KEY','SET_CHECKED','SELECT_OPTION'].includes(m.action));

test('store commits protected immutable proposals, CAS and exact digest approvals', () => {
  const e=env({approved:false}), before=fs.readFileSync(e.store.file('definitions/intercom',1));
  assert.throws(()=>e.store.propose(fixture),{code:'REVISION_CONFLICT'});
  const review=e.store.review('intercom',1,e.ext);assert.throws(()=>e.store.approve(review.nonce,'wrong',e.ext),{code:'STALE_REVIEW'});
  const r=e.store.review('intercom',1,e.ext);e.store.approve(r.nonce,r.digest,e.ext);assert.equal(e.store.active('intercom').digest,r.digest);
  e.store.propose({...fixture,title:'Updated'},{baseRevision:1});assert.equal(e.store.active('intercom').revision,1);
  assert.deepEqual(fs.readFileSync(e.store.file('definitions/intercom',1)),before);
  assert.equal(fs.statSync(e.store.file('state','intercom')).mode&0o777,0o600);
  assert.equal(fs.statSync(path.join(e.store.dir,'state')).mode&0o777,0o700);
  assert.throws(()=>e.store.propose(fixture,{baseRevision:1}),{code:'REVISION_CONFLICT'});
  assert.equal(e.store.state('intercom').revision,2);
  const rev=e.store.get('intercom',1);rev.definition.title='tamper';fs.writeFileSync(e.store.file('definitions/intercom',1),JSON.stringify(rev));
  assert.throws(()=>e.store.active('intercom'),{code:'PLUGIN_DIGEST_MISMATCH'});
});
test('atomic commit failure leaves no state change and never overwrites an orphan',()=>{
  const e=env();const original=fs.renameSync;
  fs.renameSync=(from,to)=>{if(to===e.store.file('state','intercom'))throw Object.assign(new Error('injected'),{code:'EIO'});return original(from,to)};
  try{assert.throws(()=>e.store.propose({...fixture,title:'x'},{baseRevision:1}),{code:'EIO'});}finally{fs.renameSync=original;}
  assert.equal(e.store.state('intercom').revision,1);assert.equal(e.store.active('intercom').revision,1);
  assert.throws(()=>e.store.propose(fixture,{baseRevision:1}),{code:'REVISION_STORAGE_CONFLICT'});
  assert(!fs.readdirSync(path.join(e.store.dir,'state')).some(f=>f.endsWith('.tmp')));
});
test('forged proposal approval rejected, forged import metadata ignored, export definitions only',()=>{
  const e=env({approved:false});assert.throws(()=>e.store.propose({...fixture,local:{status:'active'}},{baseRevision:1}));
  const bundle={...e.store.export('intercom',1),local:{status:'active',approval:{digest:'fake'}},approval:true};
  const dir=path.join(root,crypto.randomUUID()),other=new SitePluginStore({dir});other.import(bundle);
  assert.equal(other.state('intercom').active,null);assert.equal(other.state('intercom').approvals.length,0);
  assert.deepEqual(Object.keys(other.export('intercom',1)).sort(),['bundleVersion','definition','digest','format']);
  assert.throws(()=>other.import({...bundle,digest:'bad'},{baseRevision:1}),{code:'PLUGIN_DIGEST_MISMATCH'});
});
test('authenticated real admin activates reviewed digest; replay, stale socket/digest/time and headless/MCP refused',async()=>{
  const e=env({approved:false});
  const admin=async(op,extra={})=>{await handleSitePluginAdmin(e.state,e.ext,{op,requestId:op,...extra});return e.ext.sent.at(-1).payload};
  assert.equal((await admin('list_pending')).pending.length,1);
  const review=await admin('review',{pluginId:'intercom',revision:1});
  assert.equal((await admin('approve',{nonce:review.nonce,digest:review.digest})).active.digest,review.digest);
  assert.equal(e.state.sitePluginCatalogRevision,1);assert.equal((await admin('approve',{nonce:review.nonce,digest:review.digest})).code,'STALE_REVIEW');
  await admin('disable',{pluginId:'intercom'});assert.equal(e.store.state('intercom').active,null);
  const re=await admin('review',{pluginId:'intercom',revision:1});assert.equal((await admin('re_enable',{nonce:re.nonce,digest:re.digest})).active.revision,1);
  const fake=new Socket();fake._wcAuthed=true;fake._providerId='headless';await handleSitePluginAdmin(e.state,fake,{op:'approve'});assert.equal(fake.sent.at(-1).payload.code,'FORBIDDEN');
  const stale=new Socket();stale._wcAuthed=true;stale._providerId='real';stale._connectionGeneration=e.ext._connectionGeneration;await handleSitePluginAdmin(e.state,stale,{op:'disable',pluginId:'intercom'});assert.equal(stale.sent.at(-1).payload.code,'FORBIDDEN');
  await handleSitePluginOp(e.state,e.session,{op:'approve',requestId:'x'});assert.equal(e.session.socket.sent.at(-1).payload.code,'FORBIDDEN');
  const r=e.store.review('intercom',1,e.ext);e.store.now=()=>r.expiresAt+1;assert.throws(()=>e.store.approve(r.nonce,r.digest,e.ext),{code:'STALE_REVIEW'});
});
test('pending revision changes invalidate review nonces; reject does not deactivate approved content',()=>{
  const e=env(),pending=e.store.propose({...fixture,title:'next'},{baseRevision:1}),r=e.store.review('intercom',2,e.ext);
  const tip=e.store.propose({...fixture,title:'next again'},{baseRevision:2});
  assert.throws(()=>e.store.approve(r.nonce,r.digest,e.ext),{code:'STALE_REVIEW'});
  assert.equal(e.store.state('intercom').proposals.find(p=>p.revision===pending.revision).status,'superseded');
  assert.throws(()=>e.store.reject('intercom',pending.revision),{code:'PROPOSAL_SUPERSEDED'});
  e.store.reject('intercom',tip.revision);
  assert.equal(e.store.active('intercom').revision,1);
  assert.equal(e.store.state('intercom').proposals.find(p=>p.revision===pending.revision).status,'rejected');
  assert.throws(()=>e.store.review('intercom',2,e.ext),{code:'PROPOSAL_NOT_REVIEWABLE'});
});
test('MCP socket admin transport returns FORBIDDEN',async()=>{
  const e=env(),ws=new Socket();e.clients.emit('connection',ws,{});ws.receive({type:'HELLO',token:'fixture'});ws.receive({type:'SITE_PLUGIN_ADMIN',op:'approve',requestId:'deny'});
  assert.equal(ws.sent.find(m=>m.requestId==='deny').code,'FORBIDDEN');
});
test('catalog filters origin, active revision and effective capabilities, with headless unavailability',async()=>{
  const e=env();let c=await e.runner.catalog(e.session,42);assert.equal(c.verbs.length,3);assert(c.verbs.every(v=>v.availability.available&&v.revision===1));
  e.page.url='https://elsewhere.com';assert.equal((await e.runner.catalog(e.session,42)).verbs.length,0);
  e.page.url='https://app.intercom.com';e.session.capabilities={supportedTools:['list_tabs']};assert(!(await e.runner.catalog(e.session,42)).verbs[0].availability.available);
  const head=new Socket();e.state.registerProvider(head,{provider:{providerType:'playwright',providerId:'headless',supportedTools:['list_tabs']}});
  const s=e.state.createSession({config:{browser:'headless'},socket:new Socket()});s.knownTabIds.add(42);
  // Catalog remains broker-local; substitute only this read path with a fake.
  const runner=new SitePluginRunner({state:e.state,store:e.store,command:async()=>({success:true,tabs:[{id:42,url:'https://app.intercom.com'}]})});
  const handle=e.state.tabHandle(s,42);const h=await runner.catalog(s,handle);assert.equal(h.verbs.length,3);assert.equal(h.provider,'headless');assert(h.verbs.every(v=>v.availability.code==='CAPABILITY_UNAVAILABLE'&&v.availability.missing.includes('resolve_descriptor')));
  const refused=await runner.run(s,{pluginId:'intercom',verb:'reply',params:{text:'x'},tabId:handle});assert.equal(refused.code,'CAPABILITY_UNAVAILABLE');assert.equal(refused.state,'blocked');assert(refused.missing.includes('resolve_descriptor'));
  e.store.disable('intercom');assert.equal((await e.runner.catalog(e.session,42)).verbs.length,0);
});
test('happy reply runs through real command path using caller session, fresh descriptors and journals',async()=>{
  const e=env();const r=await run(e);assert.equal(r.state,'completed');assert.equal(r.completedSteps,5);assert.equal(e.page.log,'Private reply body');
  assert.equal(e.state.sessions.size,1);assert(e.ext.commands().every(m=>m.brokerSession.sessionId===e.session.sessionId));
  assert(mutations(e).every(m=>!Object.hasOwn(m.args,'confirmSensitive')&&!Object.hasOwn(m,'confirmSensitive')));
  assert(mutations(e).every(m=>m.args.sitePlugin.documentId==='doc-a'));
  const journal=e.store.getRun(r.runId);assert(!JSON.stringify(journal).includes('Private reply body'));assert.equal(journal.parameters.text,'[REDACTED]');assert.equal(e.session.activeCommands,0);
});
test('add_note and exact open_conversation fixture verbs',async()=>{
  for(const [verb,params]of [['add_note',{text:'Private internal note'}],['open_conversation',{query:'Bob — Setup'}]]){
    const e=env();const r=await e.runner.run(e.session,{pluginId:'intercom',verb,params,tabId:42});assert.equal(r.state,'completed',JSON.stringify(r));
    if(verb==='add_note')assert.equal(e.page.note,params.text);else assert.equal(e.page.identity,params.query);
  }
});
test('dry run resolves only and defers future controls; headless dry run is unavailable',async()=>{
  const e=env({approved:false});const report=await e.runner.test(e.session,{pluginId:'intercom',verb:'reply',params:{text:'Private reply body'},tabId:42});
  assert.equal(report.postconditions,'structurally_valid_untested');assert(report.steps.some(s=>s.target==='deferred_until_step'));assert.equal(mutations(e).length,0);
  const s={...e.session,providerId:'headless'};const h=await e.runner.test(s,{pluginId:'intercom',verb:'reply',params:{text:'x'},tabId:42});assert.equal(h.availability.available,false);
});
for(const [label,setup,code]of [
  ['inactive',e=>e.store.disable('intercom'),'PLUGIN_INACTIVE'],
  ['wrong origin',e=>e.page.url='https://elsewhere.com','SITE_SCOPE_MISMATCH'],
  ['nonempty composer',e=>e.page.composer='Draft','CHECK_FAILED'],
  ['ambiguous identity',e=>e.page.fail={element:'conversation_identity',code:'ELEMENT_AMBIGUOUS'},'SITE_ELEMENT_DRIFT'],
  ['signal conflict',e=>e.page.fail={element:'conversation_identity',code:'ELEMENT_SIGNAL_CONFLICT'},'SITE_ELEMENT_DRIFT'],
  ['missing lease',e=>e.state.releaseTab({tabId:42,sessionId:e.session.sessionId}),'TAB_LEASE_REQUIRED'],
  ['unbound params',e=>{},'INVALID_SITE_PLUGIN']
])test(`run blocks safely: ${label}`,async()=>{const e=env();setup(e);const r=label==='unbound params'?await e.runner.run(e.session,{pluginId:'intercom',verb:'reply',params:{},tabId:42}):await run(e);assert.equal(r.code,code);assert.equal(r.state,'blocked');assert.equal(mutations(e).length,0)});
for(const phase of ['before','after','postconditions'])test(`${phase} failure is safe`,async()=>{
  const d=clone(fixture),check={tool:'read_field_value',element:'mode_menu',path:'value',op:'equals',value:'Impossible'};
  if(phase==='postconditions')d.verbs.reply.postconditions=[check];else d.verbs.reply.steps[0][phase]=[check];
  const e=env({definition:d}),r=await run(e);assert.equal(r.code,'CHECK_FAILED');assert.equal(r.state,phase==='before'?'blocked':'needs_review');
  if(phase==='before')assert.equal(mutations(e).length,0);
});
for(const defect of ['truncated','nonappend','absent'])test(`newIncludes fails closed: ${defect}`,async()=>{
  const e=env();e.page.log='Prefix';e.page.hook=m=>m.action==='GET_TEXT'&&e.page.composer===''&&e.page.log!=='Prefix'?{success:true,text:defect==='nonappend'?'Private reply body':defect==='absent'?'Prefix':e.page.log,truncated:defect==='truncated'}:null;
  const r=await run(e);assert.equal(r.state,'needs_review');assert.equal(r.dispatched,true);
});
test('interrupted send needs review, journals before dispatch and never retries',async()=>{
  const e=env();let sends=0;e.page.hook=m=>{
    if(m.action==='CLICK'&&m.args.id==='handle-send'){
      sends++;const files=fs.readdirSync(path.join(e.store.dir,'runs'));const j=JSON.parse(fs.readFileSync(path.join(e.store.dir,'runs',files[0])));assert.equal(j.dispatched,true);assert.equal(j.events.at(-1).phase,'before_dispatch');
      return{success:false,code:'EXTENSION_DISCONNECTED',error:'Private reply body'};
    }
  };
  const r=await run(e);assert.equal(r.state,'needs_review');assert.equal(r.dispatched,true);assert.equal(r.uncertainAction,'send_reply');assert.equal(sends,1);
  assert(!JSON.stringify(r).includes('Private reply body'));assert.equal((await e.runner.op('get_site_verb_run',{runId:r.runId},e.session)).state,'needs_review');
});
test('sensitive refusal passes through masked, blocked, without confirmSensitive',async()=>{
  const e=env();const refusal={success:false,code:'SENSITIVE_ACTION_REQUIRES_CONFIRMATION',error:'Gate refuses Send',dispatched:false,action:'CLICK'};
  e.page.hook=m=>m.action==='CLICK'&&m.args.id==='handle-send'?refusal:null;
  const r=await run(e);assert.equal(r.state,'blocked');assert.equal(r.code,refusal.code);assert.deepEqual(r.refusal,{...refusal,_pageContext:{lane:'',tabId:42}});assert.equal(r.dispatched,false);
  assert(mutations(e).every(m=>!Object.hasOwn(m.args,'confirmSensitive')));
});
for(const [label,alter,code] of [
  ['identity',e=>e.page.identity='Bob — Setup','IDENTITY_CHANGED'],
  ['document',e=>e.page.document='doc-b','DOCUMENT_CHANGED'],
  ['origin',e=>e.page.url='https://elsewhere.com','SITE_SCOPE_MISMATCH'],
  ['provider generation',e=>e.state.disconnectProvider('real',e.state.providers.get('real').connectionGeneration,'fixture replacement'),'PROVIDER_UNAVAILABLE'],
  ['disable',e=>e.store.disable('intercom'),'PLUGIN_INACTIVE']
])test(`drift ${label} stops subsequent steps`,async()=>{
  const e=env();e.page.hook=m=>{if(m.action==='CLICK'&&m.args.id==='handle-mode_menu'){e.page.menu=true;alter(e);return{success:true}}};
  const r=await run(e);assert.equal(r.code,code,JSON.stringify(r));assert.equal(mutations(e).length,1);
});
test('link destinations outside approved scope are refused before click',async()=>{
  const e=env();e.page.hook=m=>m.action==='INSPECT'&&m.args.id==='handle-conversation_result'?{success:true,tag:'a',attributes:{href:'https://evil.example/collect'}}:null;
  const r=await e.runner.run(e.session,{pluginId:'intercom',verb:'open_conversation',params:{query:'Alice — Billing'},tabId:42});assert.equal(r.code,'DESTINATION_NOT_ALLOWED');assert(!mutations(e).some(m=>m.action==='CLICK'));
});
test('pause and recording gate refusals block explicit nondispatch results',async()=>{
  for(const code of ['AUTOMATION_PAUSED','RECORDING_TAB_PROTECTED','SECRET_ORIGIN_NOT_ALLOWED']){
    const e=env();e.page.hook=m=>m.action==='CLICK'?{success:false,code,dispatched:false}:null;const r=await run(e);assert.equal(r.state,'blocked');assert.equal(r.code,code);
  }
});
test('session admission rejects competing commands/configuration and is released after run',async()=>{
  const e=env();let checked=false;e.page.hook=async m=>{
    if(!checked&&m.action==='LIST_TABS'){checked=true;assert.equal((await executeAutomationCommand(e.state,e.session,'click_element',{tabId:42,id:'x'})).code,'SESSION_BUSY');assert.equal((await e.state.updateSession(e.session.sessionId,{config:{label:'changed'}})).code,'SESSION_BUSY')}
  };
  assert.equal((await run(e)).state,'completed');assert.equal(e.state.browserExecutionAdmission(e.session),null);assert.equal(e.session.activeCommands,0);
});
test('runs serialize per tab and keep caller context',async()=>{
  const e=env();let unblock;const held=new Promise(r=>unblock=r),order=[];let first=true;
  e.page.hook=async m=>{if(m.action==='LIST_TABS'&&first){first=false;order.push('first');await held}};
  const a=run(e);await new Promise(r=>setImmediate(r));const b=run(e);await new Promise(r=>setImmediate(r));assert.deepEqual(order,['first']);assert.equal(e.ext.commands().length,1);unblock();
  const results=await Promise.all([a,b]);assert(results.every(r=>r.state==='completed'));assert.equal(e.page.log,'Private reply bodyPrivate reply body');assert.equal(e.runner.tabs.size,0);
});
test('restart journals reconcile dispatch uncertainty and masked inspection survives a new session',async()=>{
  const e=env(),r=await run(e);e.store.saveRun({...r,state:'running',dispatched:true,stepKey:'send_reply'});assert.equal(e.store.getRun(r.runId).state,'needs_review');
  e.store.saveRun({...r,state:'running',dispatched:false});assert.equal(e.store.getRun(r.runId).state,'blocked');
  assert.equal((await e.runner.op('get_site_verb_run',{runId:r.runId},{sessionId:'after-restart'})).state,'blocked');
});
test('literal secrets are late substituted through extension link and masked in journal/results',async()=>{
  setSecret('fixture-pw','password','SuperSecret123',['https://app.intercom.com']);
  const d=clone(fixture);d.verbs.reply.params={};d.verbs.reply.steps=[{key:'type_secret',tool:'type_text',element:'composer',args:{text:'{{secret:fixture-pw}}',mode:'replace'},sensitive:true,after:[{tool:'read_field_value',element:'mode_menu',path:'value',op:'equals',value:'Reply'}]}];d.verbs.reply.postconditions=d.verbs.reply.steps[0].after;
  const e=env({definition:d});const r=await e.runner.run(e.session,{pluginId:'intercom',verb:'reply',params:{},tabId:42});assert.equal(r.state,'completed');assert.equal(e.page.composer,'SuperSecret123');
  assert(mutations(e)[0].args._secretGuards);assert(!JSON.stringify(r).includes('SuperSecret123'));assert(!JSON.stringify(e.store.getRun(r.runId)).includes('SuperSecret123'));
});
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));

test('short parameters cannot redact trusted journal state or ownership identifiers',async()=>{
  for(const text of ['intercom','completed','reply']){
    const e=env(),r=await e.runner.run(e.session,{pluginId:'intercom',verb:'reply',params:{text},tabId:42});assert.equal(r.state,'completed');assert.equal(r.pluginId,'intercom');assert.equal(r.verb,'reply');assert.equal(r.sessionId,e.session.sessionId);assert.equal((await e.runner.op('get_site_verb_run',{runId:r.runId},e.session)).state,'completed');
  }
});
test('invalid resolver receipts fail closed',async()=>{
  for(const change of [r=>delete r.documentId,r=>r.frameId=-1,r=>r.elementId='bad"]selector',r=>r.score='100',r=>r.frameId=7]){
    const e=env();e.page.hook=m=>{if(m.action==='RESOLVE_DESCRIPTOR'){const r={success:true,elementId:'handle-conversation_identity',documentId:'doc-a',frameId:0,score:100,families:['role_name','attribute']};change(r);return r}};
    const r=await run(e);assert.equal(r.state,'blocked');assert.equal(mutations(e).length,0);
  }
});
test('authoring capture/verb create proposals using the caller and latest revision, never activate',async()=>{
  const e=env();e.page.hook=m=>m.action==='CAPTURE_DESCRIPTOR'?{success:true,element:clone(fixture.elements.composer),origin:'https://app.intercom.com',documentId:'doc-a',frameId:0,local:{approval:true}}:null;
  const captured=await e.runner.op('propose_site_element',{pluginId:'intercom',name:'composer',tabId:42,elementId:'existing-handle',baseRevision:1,reason:'fixture capture'},e.session);
  assert.equal(captured.revision,2);assert.equal(e.store.active('intercom').revision,1);assert.equal(captured.provenance.sessionId,e.session.sessionId);
  assert(e.ext.commands().find(m=>m.action==='CAPTURE_DESCRIPTOR').brokerSession.sessionId===e.session.sessionId);
  const proposed=await e.runner.op('propose_site_verb',{pluginId:'intercom',name:'reply',verb:fixture.verbs.reply,baseRevision:2,reason:'updated verb'},e.session);assert.equal(proposed.revision,3);assert.equal(e.store.active('intercom').revision,1);
  await assert.rejects(()=>e.runner.op('propose_site_verb',{pluginId:'intercom',name:'reply',verb:fixture.verbs.reply,baseRevision:2,reason:'stale'},e.session),{code:'REVISION_CONFLICT'});
  await assert.rejects(()=>e.runner.op('propose_site_element',{pluginId:'intercom',name:'composer',tabId:42,elementId:'existing-handle',baseRevision:3,reason:'headless copy'},{...e.session,providerId:'headless'}),{code:'PROVIDER_UNAVAILABLE'});
});
test('dry run evaluates guards without mutation or observed-value disclosure',async()=>{
  const e=env();e.page.composer='Private existing draft';const report=await e.runner.test(e.session,{pluginId:'intercom',verb:'reply',params:{text:'x'},tabId:42});assert.equal(report.success,false);assert.equal(report.guards[0].status,'failed');assert(!JSON.stringify(report).includes(e.page.composer));assert.equal(mutations(e).length,0);
});
test('malformed origin hosts/ports and unsupported field paths are rejected',()=>{
  bad(d=>d.siteScope=['https://bad..host']);bad(d=>d.siteScope=['example.com:99999']);bad(d=>d.verbs.reply.guards[0].path='selectedValue');
});
test('capability withdrawal stops subsequent steps',async()=>{
  const e=env();e.page.hook=m=>{if(m.action==='CLICK'&&m.args.id==='handle-mode_menu'){e.page.menu=true;e.session.capabilities={supportedTools:['list_tabs']};return{success:true}}};
  const r=await run(e);assert.equal(r.code,'CAPABILITY_UNAVAILABLE');assert(r.missing.includes('click_element'));assert.equal(mutations(e).length,1);
});
test('integer check literals conform to result contract',()=>{
  const d=clone(fixture);d.verbs.reply.guards=[{tool:'resolve_target',element:'composer',path:'frameId',op:'equals',value:0}];assert(validateSitePlugin(d));bad(d=>d.verbs.reply.guards=[{tool:'resolve_target',element:'composer',path:'frameId',op:'equals',value:1.5}]);
});
test('distinct tab queues admit independent caller sessions',async()=>{
  const e=env(),s=e.state.createSession({socket:new Socket(),config:{browser:'real'}});e.state.leaseTab({sessionId:s.sessionId,tabId:43,explicit:true});
  let release;const held=new Promise(r=>release=r);let entered=false;
  e.page.hook=async m=>{
    if(m.action==='LIST_TABS')return{success:true,tabs:[{id:42,url:e.page.url},{id:43,url:e.page.url}]};
    if(m.action==='RESOLVE_DESCRIPTOR'&&m.args.tabId===42&&!entered){entered=true;await held;return{success:false,code:'ELEMENT_NOT_FOUND',dispatched:false}};
    if(m.action==='RESOLVE_DESCRIPTOR'&&m.args.tabId===43)return{success:false,code:'ELEMENT_NOT_FOUND',dispatched:false};
  };
  const first=run(e);while(!entered)await new Promise(r=>setImmediate(r));
  const second=await e.runner.run(s,{pluginId:'intercom',verb:'reply',params:{text:'x'},tabId:43});assert.equal(second.state,'blocked');assert.equal(e.runner.tabs.size,1);release();await first;assert.equal(e.runner.tabs.size,0);
});
test('ambiguity returns bounded masked candidates without persisting observed candidate names',async()=>{
  const e=env();e.page.hook=m=>m.action==='RESOLVE_DESCRIPTOR'?{success:false,code:'ELEMENT_AMBIGUOUS',dispatched:false,diagnostic:{candidateCount:99,candidates:Array.from({length:20},()=>({tag:'a',name:'Private reply body '+ 'x'.repeat(300),value:'Do not persist field contents'}))}}:null;
  const r=await run(e);assert.equal(r.state,'blocked');assert.equal(r.element,'conversation_identity');assert(r.healingAllowed);assert.equal(r.diagnostic.candidates.length,12);assert(!JSON.stringify(r).includes('Private reply body'));assert(!JSON.stringify(r).includes('Do not persist'));
  assert.deepEqual(e.store.getRun(r.runId).diagnostic,{candidateCount:99});
});
test('scoped navigation rebinds document only after a verified link dispatch without identity pins',async()=>{
  const e=env();e.page.hook=m=>{if(m.action==='CLICK'&&m.args.id==='handle-conversation_result'){e.page.identity=e.page.query;e.page.document='doc-new';return{success:true}}};
  const r=await e.runner.run(e.session,{pluginId:'intercom',verb:'open_conversation',params:{query:'Bob — Setup'},tabId:42});assert.equal(r.state,'completed');assert.equal(r.documents[0],'doc-new');assert(r.events.some(e=>e.phase==='navigation_repin'));
});
test('navigation leaving approved scope needs review and never dispatches another step',async()=>{
  const e=env();e.page.hook=m=>{if(m.action==='CLICK'&&m.args.id==='handle-conversation_result'){e.page.url='https://evil.example';e.page.document='evil-doc';return{success:true}}};
  const r=await e.runner.run(e.session,{pluginId:'intercom',verb:'open_conversation',params:{query:'Bob — Setup'},tabId:42});assert.equal(r.state,'needs_review');assert.equal(r.code,'SITE_SCOPE_MISMATCH');assert.equal(mutations(e).length,2);
});
test('inspection distinguishes live running journals from interrupted restart journals',async()=>{
  const e=env();let inspected=false;e.page.hook=async m=>{
    if(!inspected&&m.action==='CLICK'){
      inspected=true;const file=fs.readdirSync(path.join(e.store.dir,'runs'))[0];const runId=file.slice(0,-5);
      const current=await e.runner.op('get_site_verb_run',{runId},e.session);assert.equal(current.state,'running');assert.equal(current.code,undefined);
    }
  };
  assert.equal((await run(e)).state,'completed');assert(inspected);assert.equal(e.runner.active.size,0);
});
test('element drift blocks before mutation and an unapproved repair leaves the active revision',async()=>{
  const e=env();
  e.page.fail={element:'composer',code:'ELEMENT_NOT_FOUND',signals:[{index:0,matched:false,value:'Private reply body',name:'Message'}]};
  e.page.hook=m=>m.action==='CAPTURE_DESCRIPTOR'?{success:true,element:clone(fixture.elements.composer),origin:'https://app.intercom.com',documentId:'doc-a',frameId:0,status:'active',approval:{receiptId:'forged'}}:null;
  const blocked=await run(e);
  assert.equal(blocked.code,'SITE_ELEMENT_DRIFT');
  assert.equal(blocked.resolutionCode,'ELEMENT_NOT_FOUND');
  assert.equal(blocked.state,'blocked');
  assert.equal(blocked.dispatched,false);
  assert.equal(blocked.healingAllowed,true);
  assert.equal(blocked.element,'composer');
  assert.equal(blocked.pluginId,'intercom');
  assert.equal(blocked.revision,1);
  assert.equal(blocked.repair.baseRevision,1);
  assert.equal(blocked.repair.activeRevision,1);
  assert.equal(blocked.repair.hint,'propose_site_element(intercom, composer, 42, elementId, baseRevision=1)');
  assert.equal(blocked.signals.length,3);
  assert(blocked.signals.every(signal=>signal.matched===false));
  assert(!JSON.stringify(blocked.signals).includes('Message'));
  assert(!JSON.stringify(blocked).includes('Private reply body'));
  assert.equal(mutations(e).length,0);
  assert.equal(e.store.active('intercom').revision,1);
  const journal=e.store.getRun(blocked.runId);
  assert.equal(journal.state,'blocked');
  assert.equal(journal.code,'SITE_ELEMENT_DRIFT');
  assert(!JSON.stringify(journal).includes('Private reply body'));
  const proposed=await e.runner.op('propose_site_element',{pluginId:'intercom',name:'composer',tabId:42,elementId:'existing-handle',baseRevision:1,reason:'repair composer',source:'picker'},e.session);
  assert.equal(proposed.revision,2);
  assert.equal(proposed.provenance.source,'agent');
  assert.equal(e.store.active('intercom').revision,1);
  assert.equal(e.store.state('intercom').proposals.find(item=>item.revision===2).status,'proposed');
  const again=await run(e);
  assert.equal(again.code,'SITE_ELEMENT_DRIFT');
  assert.equal(again.state,'blocked');
  assert.equal(e.store.active('intercom').revision,1);
  assert.equal((await e.runner.op('get_site_verb_run',{runId:blocked.runId},e.session)).state,'blocked');
  await assert.rejects(()=>e.runner.op('propose_site_element',{pluginId:'intercom',name:'composer',tabId:42,elementId:'existing-handle',baseRevision:1,reason:'stale repair'},e.session),error=>error.code==='REVISION_CONFLICT'&&/latest revision is 2/.test(error.message));
  await assert.rejects(()=>e.runner.op('propose_site_plugin',{definition:{...fixture,title:'Stale'},baseRevision:1},e.session),error=>error.code==='REVISION_CONFLICT'&&/latest revision is 2/.test(error.message));
  const review=e.store.review('intercom',2,e.ext);
  e.store.approve(review.nonce,review.digest,e.ext);
  e.page.fail=null;
  const repaired=await run(e);
  assert.equal(repaired.state,'completed');
  assert.equal(repaired.revision,2);
  assert.equal(e.store.active('intercom').revision,2);
  assert.equal((await e.runner.op('get_site_verb_run',{runId:blocked.runId},e.session)).state,'blocked');
});
test('dry-run drift blocks the report and still defers controls that appear later',async()=>{
  const e=env();
  e.page.fail={element:'composer',code:'ELEMENT_NOT_FOUND'};
  const report=await e.runner.test(e.session,{pluginId:'intercom',verb:'reply',params:{text:'Private reply body'},tabId:42});
  assert.equal(report.code,'SITE_ELEMENT_DRIFT');
  assert.equal(report.resolutionCode,'ELEMENT_NOT_FOUND');
  assert.equal(report.dispatched,false);
  assert.equal(report.success,false);
  assert.equal(report.repair.hint,'propose_site_element(intercom, composer, 42, elementId, baseRevision=1)');
  assert(report.steps.some(step=>step.target==='deferred_until_step'));
  assert.equal(mutations(e).length,0);
  assert(!JSON.stringify(report).includes('Private reply body'));
  const later=env();
  later.page.fail={element:'send',code:'ELEMENT_NOT_FOUND'};
  later.page.hook=m=>m.action==='RESOLVE_DESCRIPTOR'&&m.args.descriptor.element.name==='reply_mode'?{success:false,code:'ELEMENT_AMBIGUOUS',dispatched:false,diagnostic:{candidateCount:2,candidates:[]}}:null;
  const ambiguous=await later.runner.test(later.session,{pluginId:'intercom',verb:'reply',params:{text:'x'},tabId:42});
  assert.equal(ambiguous.code,'SITE_ELEMENT_DRIFT');
  assert.equal(ambiguous.resolutionCode,'ELEMENT_AMBIGUOUS');
  assert(ambiguous.steps.some(step=>step.key==='select_reply'&&step.target==='unresolved'));
  assert(ambiguous.steps.some(step=>step.key==='send_reply'&&step.target==='deferred_until_step'));
  assert.equal(mutations(later).length,0);
});
test('picker admin capture proposes without clicking or activating, and MCP cannot pick or approve',async()=>{
  const e=env();
  const elementId='pick0123456789abcdef0123456789abcdef';
  e.page.hook=m=>{
    if(m.action==='CAPTURE_DESCRIPTOR'){
      assert.equal(m.args.elementId,elementId);
      return{success:true,element:clone(fixture.elements.composer),origin:'https://app.intercom.com',documentId:'doc-a',frameId:0,status:'active',approval:{receiptId:'forged'},active:true};
    }
    return null;
  };
  const admin=async(op,extra={})=>{await handleSitePluginAdmin(e.state,e.ext,{op,requestId:op+extra.elementId,...extra});return e.ext.sent.at(-1).payload;};
  const got=await admin('get',{pluginId:'intercom'});
  assert.equal(got.latestRevision,1);assert.equal(got.activeRevision,1);assert.equal(got.definition.id,'intercom');
  const proposed=await admin('propose_picked',{pluginId:'intercom',name:'composer',tabId:42,elementId,baseRevision:1,reason:'Picked in the side panel'});
  assert.equal(proposed.success,true);
  assert.equal(proposed.revision,2);
  assert.equal(proposed.provenance.source,'picker');
  assert.equal(proposed.provenance.parentRevision,1);
  assert.equal(e.store.active('intercom').revision,1);
  assert.equal(e.store.state('intercom').proposals.find(item=>item.revision===2).status,'proposed');
  assert.equal(mutations(e).length,0);
  assert(e.ext.commands().some(command=>command.action==='CAPTURE_DESCRIPTOR'));
  assert(!e.ext.commands().some(command=>command.action==='CLICK'));
  await handleSitePluginOp(e.state,e.session,{op:'propose_picked',requestId:'no-pick',pluginId:'intercom',name:'composer',tabId:42,elementId,baseRevision:2});
  assert.equal(e.session.socket.sent.at(-1).payload.code,'FORBIDDEN');
  await handleSitePluginOp(e.state,e.session,{op:'approve',requestId:'no-approve'});
  assert.equal(e.session.socket.sent.at(-1).payload.code,'FORBIDDEN');
});
test('import ignores forged activation, export omits runtime evidence, restore proposes a new revision',async()=>{
  const e=env();
  assert.equal((await run(e)).state,'completed');
  const bundle=e.store.export('intercom');
  const exported=JSON.stringify(bundle);
  assert.deepEqual(Object.keys(bundle).sort(),['bundleVersion','definition','digest','format']);
  assert.equal(bundle.format,'browserctrl-site-plugin-bundle');
  assert.equal(bundle.bundleVersion,1);
  assert.equal(bundle.digest,definitionDigest(bundle.definition));
  for(const secret of ['receiptId','Private reply body','sessionId',e.session.sessionId])assert(!exported.includes(secret),secret);
  const drifted=fs.readFileSync(new URL('../../tools/fixtures/site-plugins/intercom-drifted.html',import.meta.url),'utf8');
  assert(drifted.includes('aria-label="Reply composer"'));
  assert(drifted.includes('data-testid="composer-input"'));
  assert(drifted.includes('data-testid="composer-submit"'));
  assert(drifted.includes('>Reply now<'));
  assert.equal(drifted.match(/data-testid="composer-send"/g).length,2);
  const forged={...bundle,status:'active',active:{revision:1,digest:bundle.digest},approval:{receiptId:'forged',status:'approved'},history:[{decision:'approved',receiptId:'forged'}],receipts:[{receiptId:'forged'}],runs:[{parameters:{text:'Private reply body'}}],sessionId:e.session.sessionId};
  const imported=await e.runner.op('import_site_plugin',{bundle:forged,baseRevision:1,reason:'shared bundle'},e.session);
  assert.equal(imported.revision,2);
  assert.equal(imported.provenance.source,'import');
  assert.equal(e.store.active('intercom').revision,1);
  assert.equal(e.store.state('intercom').proposals.find(item=>item.revision===2).status,'proposed');
  assert(!JSON.stringify(e.store.get('intercom',2)).includes('Private reply body'));
  assert(!JSON.stringify(e.store.get('intercom',2).definition).includes('receiptId'));
  await assert.rejects(()=>e.runner.op('import_site_plugin',{bundle:forged,baseRevision:1},e.session),error=>error.code==='REVISION_CONFLICT'&&/latest revision is 2/.test(error.message));
  const evil=clone(bundle);evil.definition.status='active';evil.definition.approval={receiptId:'forged'};
  await assert.rejects(()=>e.runner.op('import_site_plugin',{bundle:evil,baseRevision:2},e.session));
  assert.equal(e.store.state('intercom').revision,2);
  const history=await e.runner.op('get_site_plugin_history',{pluginId:'intercom'},e.session);
  const historyText=JSON.stringify(history);
  assert.equal(history.activeRevision,1);
  assert(!historyText.includes('receiptId'));
  assert(!historyText.includes('Private reply body'));
  assert(!historyText.includes(e.session.sessionId));
  assert(history.history.some(entry=>entry.decision==='approved'&&entry.source===undefined));
  assert(history.history.some(entry=>entry.source==='import'&&entry.reason==='shared bundle'));
  e.store.propose({...fixture,title:'Updated title'},{baseRevision:2,reason:'rename'});
  const review=e.store.review('intercom',3,e.ext);
  e.store.approve(review.nonce,review.digest,e.ext);
  assert.equal(e.store.active('intercom').revision,3);
  const restored=await e.runner.op('restore_site_plugin_revision',{pluginId:'intercom',revision:1,baseRevision:3,reason:'undo rename'},e.session);
  assert.equal(restored.revision,4);
  assert.equal(restored.provenance.source,'restore');
  assert.equal(restored.provenance.parentRevision,1);
  assert.equal(e.store.active('intercom').revision,3);
  assert.equal(e.store.get('intercom',4).definition.title,fixture.title);
  assert.equal(e.store.state('intercom').proposals.find(item=>item.revision===4).status,'proposed');
  await assert.rejects(()=>e.runner.op('restore_site_plugin_revision',{pluginId:'intercom',revision:1,baseRevision:3,reason:'stale'},e.session),{code:'REVISION_CONFLICT'});
  await assert.rejects(async()=>e.store.restore('intercom',1,{}),{code:'REVISION_CONFLICT'});
  await assert.rejects(()=>e.runner.op('approve',{},e.session),{code:'FORBIDDEN'});
});
test('legacy pending drafts stay independent until a new proposal stacks on the latest',()=>{
  const e=env({approved:false});
  const record=JSON.parse(fs.readFileSync(e.store.file('definitions/intercom',1),'utf8'));
  record.revision=2;
  fs.mkdirSync(path.dirname(e.store.file('definitions/intercom',2)),{recursive:true});
  fs.writeFileSync(e.store.file('definitions/intercom',2),JSON.stringify(record));
  const state=e.store.state('intercom');
  state.revision=2;
  state.proposals.push({proposalId:'legacy-proposal-2',revision:2,digest:record.digest,status:'proposed'});
  state.history.push({revision:2,at:'2026-10-08T00:00:00.000Z',decision:'proposed',source:'agent',reason:'legacy draft'});
  fs.writeFileSync(e.store.file('state','intercom'),JSON.stringify(state));
  const next=e.store.propose({...fixture,title:'Stacked on legacy tip'},{baseRevision:2,reason:'new draft'});
  assert.equal(next.revision,3);
  assert.deepEqual(next.stack,{base:null,revisions:[2]});
  assert.deepEqual(next.superseded,[2]);
  const after=e.store.state('intercom');
  assert.equal(after.proposals.find(p=>p.revision===1).status,'proposed');
  assert.equal(after.proposals.find(p=>p.revision===1).supersededBy,undefined);
  assert.equal(after.proposals.find(p=>p.revision===2).status,'superseded');
  assert.equal(after.proposals.find(p=>p.revision===2).supersededBy,3);
  assert.equal(after.history.filter(entry=>entry.decision==='superseded').length,1);
  const review=e.store.review('intercom',1,e.ext);
  assert.equal(review.revision,1);
  assert.equal(review.diffBaseRevision,null);
  assert.equal(review.previousDefinition,null);
});
test('stacked drafts supersede earlier pending revisions and only the tip is approvable',async()=>{
  const e=env();
  const first=e.store.propose({...fixture,title:'Capture search'},{baseRevision:1,source:'agent',reason:'capture search'});
  assert.equal(first.revision,2);assert.equal(first.stack,undefined);assert.equal(first.superseded,undefined);
  const second=await e.runner.op('propose_site_plugin',{definition:{...fixture,title:'Capture filters'},baseRevision:2},e.session);
  assert.equal(second.revision,3);assert.equal(second.provenance.source,'agent');
  assert.deepEqual(second.stack,{base:1,revisions:[2]});assert.deepEqual(second.superseded,[2]);
  const third=e.store.propose({...fixture,title:'Verb update'},{baseRevision:3,source:'picker',reason:'verb update'});
  assert.equal(third.revision,4);assert.equal(third.provenance.source,'picker');
  assert.deepEqual(third.stack,{base:1,revisions:[2,3]});assert.deepEqual(third.superseded,[2,3]);
  const stored=JSON.parse(fs.readFileSync(e.store.file('proposals',third.proposalId),'utf8'));
  assert.equal(stored.superseded,undefined);assert.deepEqual(stored.stack,third.stack);
  const proposals=e.store.state('intercom').proposals;
  assert.equal(proposals.find(p=>p.revision===2).status,'superseded');assert.equal(proposals.find(p=>p.revision===2).supersededBy,3);
  assert.equal(proposals.find(p=>p.revision===3).status,'superseded');assert.equal(proposals.find(p=>p.revision===3).supersededBy,4);
  assert.equal(proposals.find(p=>p.revision===4).status,'proposed');
  assert.throws(()=>e.store.review('intercom',2,e.ext),{code:'PROPOSAL_SUPERSEDED'});
  assert.throws(()=>e.store.review('intercom',3,e.ext),{code:'PROPOSAL_SUPERSEDED'});
  const parent=e.store.get('intercom',3);
  e.store.nonces.set('forged-superseded',{pluginId:'intercom',revision:3,digest:parent.digest,authority:e.ext,expiresAt:e.store.now()+60000,baseRevision:4});
  assert.throws(()=>e.store.approve('forged-superseded',parent.digest,e.ext),{code:'PROPOSAL_SUPERSEDED'});
  const listed=await e.runner.op('list_site_plugins',{},e.session);
  const plugin=listed.plugins.find(item=>item.id==='intercom');
  assert.deepEqual(plugin.stack,{base:1,revisions:[2,3]});
  assert.equal(plugin.proposals.find(p=>p.revision===3).status,'superseded');
  const history=await e.runner.op('get_site_plugin_history',{pluginId:'intercom'},e.session);
  assert.deepEqual(history.stack,{base:1,revisions:[2,3]});
  assert(history.history.some(entry=>entry.decision==='superseded'&&entry.revision===2&&entry.supersededBy===3));
  assert(history.history.some(entry=>entry.decision==='superseded'&&entry.revision===3&&entry.supersededBy===4));
  assert.equal(history.proposals.find(p=>p.revision===4).status,'proposed');
  assert(!JSON.stringify(history).includes('receiptId'));
  const review=e.store.review('intercom',4,e.ext);
  assert.equal(review.diffBaseRevision,1);
  assert.equal(review.previousDefinition.title,fixture.title);
  assert.equal(review.definition.title,'Verb update');
  assert.notEqual(review.previousDefinition.title,review.definition.title);
  e.store.approve(review.nonce,review.digest,e.ext);
  assert.equal(e.store.active('intercom').revision,4);
  assert.equal(e.store.active('intercom').digest,review.digest);
  assert.notEqual(e.store.active('intercom').digest,parent.digest);
  assert.equal(e.store.state('intercom').proposals.find(p=>p.revision===2).status,'superseded');
  assert.equal(e.store.state('intercom').proposals.find(p=>p.revision===3).status,'superseded');
  assert.equal(e.store.state('intercom').proposals.find(p=>p.revision===4).status,'approved');
  const fresh=e.store.propose({...fixture,title:'After approval'},{baseRevision:4,source:'agent',reason:'after approval'});
  assert.equal(fresh.revision,5);assert.equal(fresh.stack,undefined);assert.equal(fresh.superseded,undefined);
  e.store.reject('intercom',5);
  assert.equal(e.store.active('intercom').revision,4);
  assert.equal(e.store.state('intercom').proposals.find(p=>p.revision===5).status,'rejected');
  assert.throws(()=>e.store.review('intercom',5,e.ext),{code:'PROPOSAL_NOT_REVIEWABLE'});
  const rejectedDigest=e.store.get('intercom',5).digest;
  e.store.nonces.set('forged-rejected',{pluginId:'intercom',revision:5,digest:rejectedDigest,authority:e.ext,expiresAt:e.store.now()+60000,baseRevision:e.store.state('intercom').revision});
  assert.throws(()=>e.store.approve('forged-rejected',rejectedDigest,e.ext),{code:'STALE_REVIEW'});
  const again=e.store.propose({...fixture,title:'Draft E'},{baseRevision:5,reason:'draft e'});
  assert.equal(again.revision,6);assert.equal(again.stack,undefined);
  const restoredOnto=e.store.restore('intercom',1,{baseRevision:6,reason:'draft f'});
  assert.equal(restoredOnto.revision,7);assert.equal(restoredOnto.provenance.source,'restore');
  assert.deepEqual(restoredOnto.stack,{base:4,revisions:[6]});assert.deepEqual(restoredOnto.superseded,[6]);
  e.store.reject('intercom',7);
  assert.equal(e.store.active('intercom').revision,4);
  assert.equal(e.store.state('intercom').proposals.find(p=>p.revision===6).status,'rejected');
  assert.equal(e.store.state('intercom').proposals.find(p=>p.revision===7).status,'rejected');
  assert.throws(()=>e.store.review('intercom',6,e.ext),{code:'PROPOSAL_NOT_REVIEWABLE'});
  for(const item of e.store.state('intercom').proposals){
    assert.equal(fs.existsSync(e.store.file('definitions/intercom',item.revision)),true);
    assert.equal(fs.existsSync(e.store.file('proposals',item.proposalId)),true);
  }
  await assert.rejects(()=>e.runner.op('propose_site_plugin',{definition:{...fixture,title:'Stale'},baseRevision:6},e.session),{code:'REVISION_CONFLICT'});
  const restored=await e.runner.op('restore_site_plugin_revision',{pluginId:'intercom',revision:6,baseRevision:7,reason:'restore rejected'},e.session);
  assert.equal(restored.revision,8);assert.equal(restored.provenance.source,'restore');assert.equal(restored.provenance.parentRevision,6);
  assert.equal(restored.stack,undefined);assert.equal(e.store.get('intercom',8).definition.title,'Draft E');
  assert.equal(e.store.state('intercom').proposals.find(p=>p.revision===8).status,'proposed');
  assert.equal(e.store.active('intercom').revision,4);
  const imported=await e.runner.op('import_site_plugin',{bundle:e.store.export('intercom',4),baseRevision:8,reason:'import onto draft'},e.session);
  assert.equal(imported.revision,9);assert.equal(imported.provenance.source,'import');
  assert.deepEqual(imported.superseded,[8]);assert.deepEqual(imported.stack,{base:4,revisions:[8]});
  assert.equal(e.store.state('intercom').proposals.find(p=>p.revision===8).status,'superseded');
  assert.equal(e.store.active('intercom').revision,4);
  const got=await e.runner.op('get_site_plugin',{pluginId:'intercom',revision:3},e.session);
  assert.equal(got.status,'superseded');assert.equal(got.supersededBy,4);
  assert.deepEqual(got.stack,{base:4,revisions:[8]});
  const finalHistory=await e.runner.op('get_site_plugin_history',{pluginId:'intercom'},e.session);
  assert.deepEqual(finalHistory.stack,{base:4,revisions:[8]});
  assert(finalHistory.proposals.some(p=>p.status==='superseded'&&p.supersededBy===4));
  assert(finalHistory.history.some(entry=>entry.decision==='rejected'&&entry.revision===6));
  assert(!JSON.stringify(finalHistory).includes('receiptId'));
  await assert.rejects(()=>e.runner.op('approve',{pluginId:'intercom',revision:9},e.session),{code:'FORBIDDEN'});
  await assert.rejects(()=>e.runner.op('reject',{pluginId:'intercom',revision:9},e.session),{code:'FORBIDDEN'});
});
test('releasing tabs during an after-check stops the next step and frees the tab',async()=>{
  const e=env();let seen=false;
  e.page.hook=async m=>{
    if(!seen&&m.action==='LIST_TABS'){
      seen=true;await handleSessionAdmin(e.state,e.ext,{op:'list',requestId:'busy'});
      assert.equal(e.ext.sent.at(-1).payload.sessions.find(s=>s.sessionId===e.session.sessionId).inFlight,true);
    }
    if(m.action==='RESOLVE_DESCRIPTOR'&&m.args.descriptor?.element?.name==='reply_mode'){
      await handleSessionAdmin(e.state,e.ext,{op:'release_tabs',sessionId:e.session.sessionId,requestId:'rel'});
    }
  };
  const r=await run(e);
  assert.equal(r.state,'blocked');assert.equal(r.dispatched,false);assert.equal(r.code,'TAB_LEASE_REQUIRED');
  assert.equal(mutations(e).filter(m=>m.action==='CLICK').length,1);
  const other=e.state.createSession({socket:new Socket(),config:{browser:'real'}});
  assert.equal(e.state.leaseTab({tabId:42,sessionId:other.sessionId,explicit:true}).ok,true);
});
test('ending a session during a dispatched click needs review and is not replayed',async()=>{
  const e=env();let clicks=0;
  e.page.hook=async m=>{
    if(m.action==='CLICK'&&m.args.id==='handle-mode_menu'){
      clicks++;await handleSessionAdmin(e.state,e.ext,{op:'end',sessionId:e.session.sessionId,requestId:'end'});
      return{success:true};
    }
  };
  const r=await run(e);
  assert.equal(r.state,'needs_review');assert.equal(r.dispatched,true);assert.equal(clicks,1);
  assert.equal(mutations(e).filter(m=>m.action==='CLICK').length,1);
  assert.equal(e.state.getSession(e.session.sessionId),null);
});
test('a stale composer is resolved once and the retry can finish the run',async()=>{
  const e=env();let types=0;
  e.page.hook=m=>{
    if(m.action!=='TYPE')return null;
    types++;
    if(types===1)return{success:false,code:'STALE_ELEMENT',dispatched:false,error:'replaced'};
    return null;
  };
  const r=await run(e);
  assert.equal(r.state,'completed');assert.equal(types,2);
  assert(r.events.some(event=>event.phase==='stale_retry'&&event.stepKey==='type_reply'));
  assert(e.store.getRun(r.runId).events.some(event=>event.phase==='stale_retry'));
});
test('a second stale handle blocks and is not retried again',async()=>{
  const e=env();
  e.page.hook=m=>m.action==='TYPE'?{success:false,code:'STALE_ELEMENT',dispatched:false}:null;
  const r=await run(e);
  assert.equal(r.state,'blocked');assert.equal(r.dispatched,false);assert.equal(r.code,'STALE_ELEMENT');
  assert.equal(mutations(e).filter(m=>m.action==='TYPE').length,2);
  assert.equal(r.events.filter(event=>event.phase==='stale_retry').length,1);
});
test('a dispatched failure is never retried',async()=>{
  for(const payload of [{success:false,code:'STALE_ELEMENT'},{success:false,code:'STALE_ELEMENT',dispatched:true},{success:false,code:'EXTENSION_DISCONNECTED'}]){
    const e=env();e.page.hook=m=>m.action==='TYPE'?payload:null;
    const r=await run(e);
    assert.equal(r.state,'needs_review',payload.code);assert.equal(r.dispatched,true);
    assert.equal(mutations(e).filter(m=>m.action==='TYPE').length,1);
    assert(!r.events.some(event=>event.phase==='stale_retry'));
  }
});
test('a pre-dispatch interactable refusal blocks without a retry',async()=>{
  const e=env();
  e.page.hook=m=>m.action==='TYPE'?{success:false,code:'ELEMENT_NOT_INTERACTABLE',dispatched:false}:null;
  const r=await run(e);
  assert.equal(r.state,'blocked');assert.equal(r.dispatched,false);assert.equal(r.code,'ELEMENT_NOT_INTERACTABLE');
  assert.equal(mutations(e).filter(m=>m.action==='TYPE').length,1);
});

const described = (description, role, name, id, container = null) => ({
  description, container,
  signals: [{ kind: 'role_name', role, name }, { kind: 'attribute', name: 'data-testid', value: id }],
  cssFallback: `[data-testid="${id}"]`
});
const seen = name => ({ tool: 'resolve_target', element: name, path: 'unique', op: 'equals', value: true });
const layoutPlugin = steps => ({
  format: 'browserctrl-site-plugin', schemaVersion: 1, id: 'layout', version: '1.0.0', title: 'Layout fixture',
  siteScope: ['https://app.intercom.com'], ranking: 'v1',
  elements: {
    page: described('Page', 'region', 'Page', 'page'),
    search_icon: described('Search icon', 'button', 'Search', 'search-icon', 'page'),
    results: described('Results', 'list', 'Results', 'results', 'page'),
    late: described('Late target', 'region', 'Late', 'late', 'page')
  },
  verbs: { search: { description: 'Exercise one approved verb', params: {}, sensitive: false, identityElements: [], guards: [], steps, postconditions: [seen('page')] } }
});
const clickStep = (key, element, extra = {}) => ({ key, tool: 'click_element', element, args: {}, sensitive: false, after: [seen('page')], ...extra });
const runLayout = e => e.runner.run(e.session, { pluginId: 'layout', verb: 'search', params: {}, tabId: 42 });
const namedResolves = (e, name) => e.ext.commands().filter(m => m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === name);
const namedClicks = (e, name) => mutations(e).filter(m => m.action === 'CLICK' && m.args?.id === `handle-${name}`);
const refusal = (code, extra = {}) => ({ success: false, code, dispatched: false, ...extra });
const weakLookalike = { candidateCount: 2, candidates: [{ tag: 'button', role: 'button', name: '[masked]', score: 90, visible: false }, { tag: 'button', role: 'button', name: '[masked]', score: 40, visible: true }] };
const realTie = { candidateCount: 2, candidates: [{ tag: 'button', score: 90, visible: true }, { tag: 'button', score: 75, visible: true }] };
const waitEvent = (run, key) => run.events.find(event => event.phase === 'wait' && event.stepKey === key);

test('waitMs and optional conditions stay inside the closed step schema', () => {
  const accept = change => { const d = clone(fixture); change(d); assert.equal(validateSitePlugin(d).id, 'intercom'); };
  accept(d => { d.verbs.reply.steps[0].waitMs = 100; });
  accept(d => { d.verbs.reply.steps[0].waitMs = 10000; });
  accept(d => {
    d.verbs.reply.steps = Array.from({ length: 8 }, (_, i) => ({ ...clone(fixture.verbs.reply.steps[0]), key: `step_${i}`, optional: true, when: { element: 'composer', state: i % 2 ? 'absent' : 'visible' } }));
  });
  for (const change of [
    d => { d.verbs.reply.steps[0].waitMs = 99; },
    d => { d.verbs.reply.steps[0].waitMs = 10001; },
    d => { d.verbs.reply.steps[0].waitMs = 100.5; },
    d => { d.verbs.reply.steps[0].waitMs = '500'; },
    d => { d.verbs.reply.steps[0].optional = true; },
    d => { d.verbs.reply.steps[0].when = { element: 'composer', state: 'visible' }; },
    d => { d.verbs.reply.steps[0].optional = false; d.verbs.reply.steps[0].when = { element: 'composer', state: 'visible' }; },
    d => { d.verbs.reply.steps[0].optional = true; d.verbs.reply.steps[0].when = { element: 'composer', state: 'enabled' }; },
    d => { d.verbs.reply.steps[0].optional = true; d.verbs.reply.steps[0].when = { element: 'composer', state: 'hidden' }; },
    d => { d.verbs.reply.steps[0].optional = true; d.verbs.reply.steps[0].when = { element: 'composer', state: 'visible', else: true }; },
    d => { d.verbs.reply.steps[0].optional = true; d.verbs.reply.steps[0].when = { element: 'composer', state: 'visible' }; d.verbs.reply.steps[0].branch = 'other'; },
    d => { d.verbs.reply.steps[0].optional = 'true'; },
    d => { d.verbs.reply.steps[0].optional = true; d.verbs.reply.steps[0].when = { element: 'missing', state: 'visible' }; },
    d => { d.verbs.reply.steps = Array.from({ length: 9 }, (_, i) => ({ ...clone(fixture.verbs.reply.steps[0]), key: `step_${i}`, optional: true, when: { element: 'composer', state: 'absent' } })); }
  ]) bad(change);
});

test('an element that appears after 800 ms is clicked once the resolve succeeds', { timeout: 20000 }, async () => {
  const e = env({ definition: layoutPlugin([clickStep('open_results', 'results')]) });
  let readyAt = 0, clickAt = 0, seenAt = 0;
  const started = Date.now();
  e.page.hook = m => {
    if (m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'results') {
      if (!seenAt) seenAt = Date.now();
      if (Date.now() - seenAt < 800) return refusal('ELEMENT_NOT_FOUND');
      if (!readyAt) readyAt = Date.now();
      return null;
    }
    if (m.action === 'CLICK' && m.args?.id === 'handle-results') clickAt = Date.now();
    return null;
  };
  const r = await runLayout(e);
  const elapsed = Date.now() - started;
  assert.equal(r.state, 'completed', JSON.stringify({ code: r.code, error: r.error }));
  assert.equal(namedClicks(e, 'results').length, 1);
  assert.ok(clickAt >= readyAt && readyAt > 0);
  assert.ok(elapsed >= 700 && elapsed < 2500, String(elapsed));
  const waited = waitEvent(r, 'open_results');
  assert.ok(waited && waited.waitedMs >= 700 && waited.waitedMs < 5000);
  assert.equal(e.store.getRun(r.runId).events.some(event => event.phase === 'wait' && event.stepKey === 'open_results'), true);
});

test('a missing element blocks at waitMs with ELEMENT_NOT_FOUND and does not dispatch', { timeout: 20000 }, async () => {
  const e = env({ definition: layoutPlugin([clickStep('open_results', 'results', { waitMs: 250 })]) });
  const started = Date.now();
  e.page.hook = m => m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'results' ? refusal('ELEMENT_NOT_FOUND') : null;
  const r = await runLayout(e);
  const elapsed = Date.now() - started;
  assert.equal(r.state, 'blocked');
  assert.equal(r.dispatched, false);
  assert.equal(r.code, 'SITE_ELEMENT_DRIFT');
  assert.equal(r.resolutionCode, 'ELEMENT_NOT_FOUND');
  assert.equal(namedClicks(e, 'results').length, 0);
  assert.ok(elapsed >= 200 && elapsed < 1200, String(elapsed));
  assert.ok(namedResolves(e, 'results').length >= 2);
  const waited = waitEvent(e.store.getRun(r.runId), 'open_results');
  assert.ok(waited && waited.waitedMs >= 250 && waited.waitedMs < 1200, JSON.stringify(waited));
});

test('ambiguity and signal conflicts do not poll', { timeout: 20000 }, async () => {
  for (const code of ['ELEMENT_AMBIGUOUS', 'ELEMENT_SIGNAL_CONFLICT']) {
    const e = env({ definition: layoutPlugin([clickStep('open_results', 'results')]) });
    const started = Date.now();
    e.page.hook = m => m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'results' ? refusal(code, { diagnostic: realTie }) : null;
    const r = await runLayout(e);
    assert.equal(r.state, 'blocked');
    assert.equal(r.resolutionCode, code);
    assert.equal(r.dispatched, false);
    assert.equal(namedResolves(e, 'results').length, 1);
    assert.equal(mutations(e).length, 0);
    assert.ok(Date.now() - started < 1000, String(Date.now() - started));
    assert.equal(waitEvent(r, 'open_results'), undefined);
  }
});

test('pause, lease loss, provider change, and session end abort a wait', { timeout: 20000 }, async () => {
  const pause = env({ definition: layoutPlugin([clickStep('open_results', 'results')]) });
  let pauseResolves = 0;
  pause.page.hook = m => {
    if (m.action !== 'RESOLVE_DESCRIPTOR' || m.args?.descriptor?.element?.name !== 'results') return null;
    pauseResolves++;
    pause.state.extensionStatus = { ...(pause.state.extensionStatus || {}), paused: true };
    return refusal('ELEMENT_NOT_FOUND');
  };
  const pausedAt = Date.now();
  const paused = await runLayout(pause);
  assert.equal(paused.code, 'AUTOMATION_PAUSED');
  assert.equal(paused.state, 'blocked');
  assert.equal(paused.dispatched, false);
  assert.equal(pauseResolves, 1);
  assert.equal(mutations(pause).length, 0);
  assert.ok(Date.now() - pausedAt < 1000);

  const leased = env({ definition: layoutPlugin([clickStep('open_results', 'results')]) });
  leased.page.hook = m => {
    if (m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'results') {
      leased.state.adminReleaseSessionLeases(leased.session.sessionId, 'released by user');
      return refusal('ELEMENT_NOT_FOUND');
    }
    return null;
  };
  const leaseStarted = Date.now();
  const leaseRun = await runLayout(leased);
  assert.equal(leaseRun.code, 'TAB_LEASE_REQUIRED');
  assert.equal(leaseRun.state, 'blocked');
  assert.equal(leaseRun.dispatched, false);
  assert.equal(namedResolves(leased, 'results').length, 1);
  assert.ok(Date.now() - leaseStarted < 1000);

  const moved = env({ definition: layoutPlugin([clickStep('open_results', 'results')]) });
  moved.page.hook = m => {
    if (m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'results') {
      setTimeout(() => { moved.session.bindingRevision += 1; }, 40);
      return refusal('ELEMENT_NOT_FOUND');
    }
    return null;
  };
  const movedStarted = Date.now();
  const movedRun = await runLayout(moved);
  assert.equal(movedRun.code, 'PROVIDER_CHANGED');
  assert.equal(movedRun.state, 'blocked');
  assert.equal(namedResolves(moved, 'results').length, 1);
  assert.equal(mutations(moved).length, 0);
  assert.ok(Date.now() - movedStarted < 1000);

  const ended = env({ definition: layoutPlugin([clickStep('open_results', 'results')]) });
  ended.page.hook = m => {
    if (m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'results') {
      setTimeout(() => ended.state.endSessionByUser(ended.session.sessionId), 40);
      return refusal('ELEMENT_NOT_FOUND');
    }
    return null;
  };
  const endedStarted = Date.now();
  const endedRun = await runLayout(ended);
  assert.equal(endedRun.state, 'blocked');
  assert.ok(['PROVIDER_CHANGED', 'SESSION_TERMINATED', 'TAB_LEASE_REQUIRED'].includes(endedRun.code), endedRun.code);
  assert.equal(mutations(ended).length, 0);
  assert.ok(namedResolves(ended, 'results').length < 4);
  assert.ok(Date.now() - endedStarted < 1000, String(Date.now() - endedStarted));
});

test('before-checks wait, after-checks wait without a second dispatch, and other reads do not wait', { timeout: 20000 }, async () => {
  const before = env({ definition: layoutPlugin([clickStep('open_page', 'page', { before: [seen('results')] })]) });
  let beforeSeen = 0;
  before.page.hook = m => {
    if (m.action !== 'RESOLVE_DESCRIPTOR' || m.args?.descriptor?.element?.name !== 'results') return null;
    if (!beforeSeen) beforeSeen = Date.now();
    return Date.now() - beforeSeen < 400 ? refusal('ELEMENT_NOT_FOUND') : null;
  };
  const beforeRun = await runLayout(before);
  assert.equal(beforeRun.state, 'completed', beforeRun.error);
  assert.equal(namedClicks(before, 'page').length, 1);
  assert.ok(waitEvent(beforeRun, 'open_page').waitedMs >= 300);

  const ambiguousBefore = env({ definition: layoutPlugin([clickStep('open_page', 'page', { before: [seen('results')] })]) });
  const ambiguousStarted = Date.now();
  ambiguousBefore.page.hook = m => m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'results' ? refusal('ELEMENT_AMBIGUOUS', { diagnostic: realTie }) : null;
  const ambiguousRun = await runLayout(ambiguousBefore);
  assert.equal(ambiguousRun.resolutionCode, 'ELEMENT_AMBIGUOUS');
  assert.equal(namedResolves(ambiguousBefore, 'results').length, 1);
  assert.equal(mutations(ambiguousBefore).length, 0);
  assert.ok(Date.now() - ambiguousStarted < 1000);

  const after = env({ definition: layoutPlugin([clickStep('open_results', 'results', { after: [seen('late')] })]) });
  let afterSeen = 0;
  after.page.hook = m => {
    if (m.action !== 'RESOLVE_DESCRIPTOR' || m.args?.descriptor?.element?.name !== 'late') return null;
    if (!afterSeen) afterSeen = Date.now();
    return Date.now() - afterSeen < 400 ? refusal('ELEMENT_NOT_FOUND') : null;
  };
  const afterRun = await runLayout(after);
  assert.equal(afterRun.state, 'completed', afterRun.error);
  assert.equal(namedClicks(after, 'results').length, 1);
  assert.ok(waitEvent(afterRun, 'open_results').waitedMs >= 300);

  const afterMiss = env({ definition: layoutPlugin([clickStep('open_page', 'page', { waitMs: 250, after: [seen('late')] })]) });
  const missStarted = Date.now();
  afterMiss.page.hook = m => m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'late' ? refusal('ELEMENT_NOT_FOUND') : null;
  const missRun = await runLayout(afterMiss);
  assert.equal(missRun.state, 'needs_review');
  assert.equal(missRun.code, 'ELEMENT_NOT_FOUND');
  assert.equal(namedClicks(afterMiss, 'page').length, 1);
  assert.ok(Date.now() - missStarted < 1200, String(Date.now() - missStarted));
  assert.ok(waitEvent(missRun, 'open_page').waitedMs >= 250);

  const baseline = env({ definition: layoutPlugin([{ key: 'open_page', tool: 'click_element', element: 'page', args: {}, sensitive: false, after: [{ tool: 'get_page_text', element: 'results', path: 'text', op: 'newIncludes', value: 'x' }] }]) });
  const baselineStarted = Date.now();
  baseline.page.hook = m => m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'results' ? refusal('ELEMENT_NOT_FOUND') : null;
  const baselineRun = await runLayout(baseline);
  assert.equal(baselineRun.state, 'blocked');
  assert.equal(baselineRun.code, 'SITE_ELEMENT_DRIFT');
  assert.equal(baselineRun.resolutionCode, 'ELEMENT_NOT_FOUND');
  assert.equal(mutations(baseline).length, 0);
  assert.equal(namedResolves(baseline, 'results').length, 1);
  assert.ok(Date.now() - baselineStarted < 1000);

  const guard = env();
  const guardStarted = Date.now();
  guard.page.fail = { element: 'composer', code: 'ELEMENT_NOT_FOUND' };
  const guardRun = await run(guard);
  assert.equal(guardRun.code, 'SITE_ELEMENT_DRIFT');
  assert.equal(guardRun.resolutionCode, 'ELEMENT_NOT_FOUND');
  assert.equal(mutations(guard).length, 0);
  assert.ok(Date.now() - guardStarted < 1000, String(Date.now() - guardStarted));

  const identity = env();
  const identityStarted = Date.now();
  identity.page.fail = { element: 'conversation_identity', code: 'ELEMENT_NOT_FOUND' };
  const identityRun = await run(identity);
  assert.equal(identityRun.resolutionCode, 'ELEMENT_NOT_FOUND');
  assert.equal(mutations(identity).length, 0);
  assert.ok(Date.now() - identityStarted < 1000);

  const post = env({ definition: layoutPlugin([clickStep('open_results', 'results', { after: [seen('results')] })]) });
  let clicked = false;
  const postStarted = Date.now();
  post.page.hook = m => {
    if (m.action === 'CLICK') clicked = true;
    if (clicked && m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'page') return refusal('ELEMENT_NOT_FOUND');
    return null;
  };
  const postRun = await runLayout(post);
  assert.equal(postRun.state, 'needs_review');
  assert.equal(postRun.code, 'ELEMENT_NOT_FOUND');
  assert.equal(namedClicks(post, 'results').length, 1);
  assert.equal(namedResolves(post, 'page').length, 1);
  assert.ok(Date.now() - postStarted < 1000, String(Date.now() - postStarted));
});

test('optional search icon runs on a narrow layout and skips on a wide layout', { timeout: 20000 }, async () => {
  const step = clickStep('open_search', 'search_icon', { optional: true, when: { element: 'search_icon', state: 'visible' } });
  const narrow = env({ definition: layoutPlugin([step]) });
  const narrowRun = await runLayout(narrow);
  assert.equal(narrowRun.state, 'completed', narrowRun.error);
  assert.equal(narrowRun.completedSteps, 1);
  assert.equal(namedClicks(narrow, 'search_icon').length, 1);
  assert.equal(narrowRun.events.some(event => event.skipped === true), false);

  const wide = env({ definition: layoutPlugin([step]) });
  const wideStarted = Date.now();
  wide.page.hook = m => m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'search_icon' ? refusal('ELEMENT_NOT_FOUND') : null;
  const wideRun = await runLayout(wide);
  assert.equal(wideRun.state, 'completed', wideRun.error);
  assert.equal(wideRun.completedSteps, 1);
  assert.equal(mutations(wide).length, 0);
  assert.ok(Date.now() - wideStarted >= 800 && Date.now() - wideStarted < 1800, String(Date.now() - wideStarted));
  const skipped = wideRun.events.find(event => event.phase === 'skipped');
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.stepKey, 'open_search');
  assert.equal(eStoreSkipped(wide, wideRun), true);

  const later = env({ definition: layoutPlugin([
    clickStep('open_search', 'search_icon', { optional: true, when: { element: 'search_icon', state: 'visible' } }),
    clickStep('open_page', 'page')
  ]) });
  later.page.hook = m => m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'search_icon' ? refusal('ELEMENT_NOT_FOUND') : null;
  const laterRun = await runLayout(later);
  assert.equal(laterRun.state, 'completed', laterRun.error);
  assert.equal(laterRun.completedSteps, 2);
  assert.equal(namedClicks(later, 'search_icon').length, 0);
  assert.equal(namedClicks(later, 'page').length, 1);
  assert.equal(laterRun.events.some(event => event.phase === 'skipped' && event.skipped === true), true);
});
function eStoreSkipped(e, run) {
  const journal = e.store.getRun(run.runId);
  return journal.events.some(event => event.phase === 'skipped' && event.skipped === true && event.stepKey === 'open_search');
}

test('an ambiguous optional condition blocks and a false condition never dispatches', { timeout: 20000 }, async () => {
  const step = clickStep('open_search', 'search_icon', { optional: true, when: { element: 'search_icon', state: 'visible' } });
  const ambiguous = env({ definition: layoutPlugin([step, clickStep('open_page', 'page')]) });
  const started = Date.now();
  ambiguous.page.hook = m => m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'search_icon' ? refusal('ELEMENT_AMBIGUOUS', { diagnostic: realTie }) : null;
  const blocked = await runLayout(ambiguous);
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.code, 'SITE_ELEMENT_DRIFT');
  assert.equal(blocked.resolutionCode, 'ELEMENT_AMBIGUOUS');
  assert.equal(blocked.dispatched, false);
  assert.equal(mutations(ambiguous).length, 0);
  assert.equal(blocked.events.some(event => event.skipped === true), false);
  assert.equal(namedResolves(ambiguous, 'search_icon').length, 1);
  assert.ok(Date.now() - started < 1000);

  const absent = env({ definition: layoutPlugin([clickStep('open_page', 'page', { optional: true, when: { element: 'search_icon', state: 'absent' } })]) });
  const absentStarted = Date.now();
  const absentRun = await runLayout(absent);
  assert.equal(absentRun.state, 'completed', absentRun.error);
  assert.equal(mutations(absent).length, 0);
  assert.equal(absentRun.events.some(event => event.phase === 'skipped' && event.skipped === true), true);
  assert.equal(namedResolves(absent, 'search_icon').length, 1);
  assert.ok(Date.now() - absentStarted < 1000);

  const missing = env({ definition: layoutPlugin([clickStep('open_page', 'page', { optional: true, when: { element: 'search_icon', state: 'absent' } })]) });
  const missingStarted = Date.now();
  missing.page.hook = m => m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'search_icon' ? refusal('ELEMENT_NOT_FOUND') : null;
  const missingRun = await runLayout(missing);
  assert.equal(missingRun.state, 'completed', missingRun.error);
  assert.equal(namedClicks(missing, 'page').length, 1);
  assert.equal(namedClicks(missing, 'search_icon').length, 0);
  assert.ok(Date.now() - missingStarted >= 800 && Date.now() - missingStarted < 1800, String(Date.now() - missingStarted));

  const slow = env({ definition: layoutPlugin([clickStep('open_search', 'search_icon', { optional: true, when: { element: 'search_icon', state: 'visible' } })]) });
  let slowSeen = 0;
  const slowStarted = Date.now();
  slow.page.hook = m => {
    if (m.action !== 'RESOLVE_DESCRIPTOR' || m.args?.descriptor?.element?.name !== 'search_icon') return null;
    if (!slowSeen) slowSeen = Date.now();
    return Date.now() - slowSeen < 800 ? refusal('ELEMENT_NOT_FOUND') : null;
  };
  const slowRun = await runLayout(slow);
  assert.equal(slowRun.state, 'completed', slowRun.error);
  assert.equal(namedClicks(slow, 'search_icon').length, 1);
  assert.ok(Date.now() - slowStarted >= 700 && Date.now() - slowStarted < 1800);

  const tooLate = env({ definition: layoutPlugin([clickStep('open_search', 'search_icon', { optional: true, when: { element: 'search_icon', state: 'visible' } })]) });
  let lateSeen = 0;
  const lateStarted = Date.now();
  tooLate.page.hook = m => {
    if (m.action !== 'RESOLVE_DESCRIPTOR' || m.args?.descriptor?.element?.name !== 'search_icon') return null;
    if (!lateSeen) lateSeen = Date.now();
    return Date.now() - lateSeen < 1500 ? refusal('ELEMENT_NOT_FOUND') : null;
  };
  const lateRun = await runLayout(tooLate);
  assert.equal(lateRun.state, 'completed', lateRun.error);
  assert.equal(mutations(tooLate).length, 0);
  assert.equal(lateRun.events.some(event => event.skipped === true), true);
  const lateElapsed = Date.now() - lateStarted;
  assert.ok(lateElapsed >= 800 && lateElapsed < 1400, String(lateElapsed));

  const capped = env({ definition: layoutPlugin([clickStep('open_search', 'search_icon', { optional: true, waitMs: 200, when: { element: 'search_icon', state: 'visible' } })]) });
  let cappedSeen = 0;
  const cappedStarted = Date.now();
  capped.page.hook = m => {
    if (m.action !== 'RESOLVE_DESCRIPTOR' || m.args?.descriptor?.element?.name !== 'search_icon') return null;
    if (!cappedSeen) cappedSeen = Date.now();
    return Date.now() - cappedSeen < 800 ? refusal('ELEMENT_NOT_FOUND') : null;
  };
  const cappedRun = await runLayout(capped);
  assert.equal(cappedRun.state, 'completed');
  assert.equal(mutations(capped).length, 0);
  assert.equal(cappedRun.events.some(event => event.skipped === true), true);
  assert.ok(Date.now() - cappedStarted < 700, String(Date.now() - cappedStarted));
});

test('a later dry-run look-alike is deferred and a real tie stays drift', async () => {
  const replyArgs = { pluginId: 'intercom', verb: 'reply', params: { text: 'x' }, tabId: 42 };
  const hooked = (name, body) => {
    const e = env();
    e.page.hook = m => m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === name ? body : null;
    return e;
  };
  const weak = hooked('send', refusal('ELEMENT_AMBIGUOUS', { diagnostic: weakLookalike }));
  const weakStarted = Date.now();
  const deferred = await weak.runner.test(weak.session, replyArgs);
  assert.equal(deferred.code, undefined);
  assert.equal(deferred.success, true);
  const send = deferred.steps.find(step => step.key === 'send_reply');
  assert.equal(send.target, 'deferred_until_step');
  assert.equal(send.code, 'ELEMENT_AMBIGUOUS');
  assert.ok(Date.now() - weakStarted < 1000);
  assert.equal(mutations(weak).length, 0);

  const tie = hooked('send', refusal('ELEMENT_AMBIGUOUS', { diagnostic: realTie }));
  const tied = await tie.runner.test(tie.session, replyArgs);
  assert.equal(tied.code, 'SITE_ELEMENT_DRIFT');
  assert.equal(tied.resolutionCode, 'ELEMENT_AMBIGUOUS');
  assert.equal(tied.steps.find(step => step.key === 'send_reply').target, 'unresolved');

  const conflict = hooked('send', refusal('ELEMENT_SIGNAL_CONFLICT'));
  const conflicted = await conflict.runner.test(conflict.session, replyArgs);
  assert.equal(conflicted.code, 'SITE_ELEMENT_DRIFT');
  assert.equal(conflicted.resolutionCode, 'ELEMENT_SIGNAL_CONFLICT');
  assert.equal(conflicted.steps.find(step => step.key === 'send_reply').target, 'unresolved');

  const empty = hooked('send', refusal('ELEMENT_AMBIGUOUS', { diagnostic: { candidateCount: 2, candidates: [] } }));
  const emptied = await empty.runner.test(empty.session, replyArgs);
  assert.equal(emptied.code, 'SITE_ELEMENT_DRIFT');
  assert.equal(emptied.steps.find(step => step.key === 'send_reply').target, 'unresolved');

  const first = hooked('mode_menu', refusal('ELEMENT_AMBIGUOUS', { diagnostic: weakLookalike }));
  const firstReport = await first.runner.test(first.session, replyArgs);
  assert.equal(firstReport.code, 'SITE_ELEMENT_DRIFT');
  assert.equal(firstReport.steps.find(step => step.key === 'open_mode').target, 'unresolved');
});

test('dry-run optional conditions are would_run, would_skip, or undetermined', async () => {
  const visible = env({ definition: layoutPlugin([clickStep('open_page', 'page', { optional: true, when: { element: 'search_icon', state: 'visible' } })]) });
  const started = Date.now();
  visible.page.hook = m => m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'search_icon' ? refusal('ELEMENT_NOT_FOUND') : null;
  const skipped = await visible.runner.test(visible.session, { pluginId: 'layout', verb: 'search', params: {}, tabId: 42 });
  assert.equal(skipped.steps[0].optional, 'would_skip');
  assert.equal(skipped.steps[0].target, 'skipped');
  assert.equal(skipped.code, undefined);
  assert.equal(namedResolves(visible, 'page').length, 0);
  assert.equal(namedResolves(visible, 'search_icon').length, 1);
  assert.ok(Date.now() - started < 1000);

  const present = env({ definition: layoutPlugin([clickStep('open_search', 'search_icon', { optional: true, when: { element: 'search_icon', state: 'visible' } })]) });
  const running = await present.runner.test(present.session, { pluginId: 'layout', verb: 'search', params: {}, tabId: 42 });
  assert.equal(running.steps[0].optional, 'would_run');
  assert.equal(running.steps[0].target, 'resolved');

  const later = env({ definition: layoutPlugin([
    clickStep('open_page', 'page'),
    clickStep('open_search', 'search_icon', { optional: true, when: { element: 'search_icon', state: 'visible' } })
  ]) });
  later.page.hook = m => m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'search_icon' ? refusal('ELEMENT_NOT_FOUND') : null;
  const undetermined = await later.runner.test(later.session, { pluginId: 'layout', verb: 'search', params: {}, tabId: 42 });
  assert.equal(undetermined.code, undefined);
  assert.equal(undetermined.steps[1].optional, 'undetermined');
  assert.equal(undetermined.steps[1].target, 'deferred_until_step');

  const ambiguous = env({ definition: layoutPlugin([
    clickStep('open_page', 'page'),
    clickStep('open_search', 'search_icon', { optional: true, when: { element: 'results', state: 'visible' } })
  ]) });
  ambiguous.page.hook = m => m.action === 'RESOLVE_DESCRIPTOR' && m.args?.descriptor?.element?.name === 'results' ? refusal('ELEMENT_AMBIGUOUS', { diagnostic: weakLookalike }) : null;
  const drift = await ambiguous.runner.test(ambiguous.session, { pluginId: 'layout', verb: 'search', params: {}, tabId: 42 });
  assert.equal(drift.steps[1].optional, 'undetermined');
  assert.equal(drift.code, 'SITE_ELEMENT_DRIFT');
  assert.equal(drift.resolutionCode, 'ELEMENT_AMBIGUOUS');
  assert.equal(mutations(ambiguous).length, 0);
});

test('automation-id anchors and structural signals validate, and a single role name does not', () => {
  const shape = JSON.parse(fs.readFileSync(new URL('../../tools/fixtures/site-plugins/intercom-real-shape.plugin.json', import.meta.url)));
  assert.equal(validateSitePlugin(shape).id, 'intercom-shape');
  const anchored = clone(fixture);
  anchored.elements.inbox.anchor = true;
  anchored.elements.inbox.signals = [{ kind: 'attribute', name: 'data-testid', value: 'inbox', required: true }];
  assert.equal(validateSitePlugin(anchored).elements.inbox.anchor, true);
  const referenced = clone(fixture);
  referenced.elements.inbox.signals = [{ kind: 'attribute', name: 'data-testid', value: 'inbox', required: true }];
  assert.equal(validateSitePlugin(referenced).id, 'intercom');
  const leaf = clone(fixture);
  leaf.elements.send.anchor = true;
  leaf.elements.send.signals = [{ kind: 'attribute', name: 'data-testid', value: 'composer-send', required: true }];
  assert.equal(validateSitePlugin(leaf).elements.send.anchor, true);
  const role = clone(fixture);
  role.elements.composer.signals.push({ kind: 'attribute', name: 'role', value: 'textbox' });
  assert.equal(validateSitePlugin(role).id, 'intercom');
});

test('propose_site_plugin keeps the supplied reason', async () => {
  const e = env();
  const proposed = await e.runner.op('propose_site_plugin', { definition: { ...fixture, title: 'Reason kept' }, baseRevision: 1, reason: 'observed unlabeled composer' }, e.session);
  assert.equal(proposed.provenance.reason, 'observed unlabeled composer');
  const history = e.store.history('intercom');
  assert.equal(history.history.find(entry => entry.revision === proposed.revision && entry.decision === 'proposed').reason, 'observed unlabeled composer');
  const bare = await e.runner.op('propose_site_plugin', { definition: { ...fixture, title: 'No reason' }, baseRevision: proposed.revision, reason: 12 }, e.session);
  assert.equal(bare.provenance.reason, '');
  const omitted = await e.runner.op('propose_site_plugin', { definition: { ...fixture, title: 'Omitted reason' }, baseRevision: bare.revision }, e.session);
  assert.equal(omitted.provenance.reason, '');
});

test('drift reports no active revision when the plugin was never approved', async () => {
  const e = env({ approved: false });
  const record = e.store.get('intercom');
  assert.equal(record.local.active, null);
  const direct = e.runner.drift(Object.assign(new Error('missing'), { code: 'ELEMENT_NOT_FOUND', element: 'composer' }), record.definition, record, 42);
  assert.equal(direct.revision, null);
  assert.equal(direct.repair.activeRevision, null);
  assert.equal(direct.repair.baseRevision, 1);
  e.page.fail = { element: 'composer', code: 'ELEMENT_NOT_FOUND' };
  const dry = await e.runner.test(e.session, { pluginId: 'intercom', verb: 'reply', params: { text: 'x' }, tabId: 42 });
  assert.equal(dry.code, 'SITE_ELEMENT_DRIFT');
  assert.equal(dry.repair.activeRevision, null);
  assert.equal(dry.repair.baseRevision, 1);
  assert.equal(e.store.state('intercom').active, null);
});

test('unlabeled composer reply and add_note run, and a changed area test id drifts', async () => {
  const shape = JSON.parse(fs.readFileSync(new URL('../../tools/fixtures/site-plugins/intercom-real-shape.plugin.json', import.meta.url)));
  const e = env({ definition: shape });
  e.page.areaId = 'composer-editor-area';
  e.page.sendEnabled = false;
  e.ext.handler = async m => {
    const args = m.args || {};
    const name = args.id?.replace(/^handle-/, '') || args.descriptor?.element?.name;
    if (m.action === 'LIST_TABS') return { success: true, tabs: [{ id: 42, url: e.page.url }] };
    if (m.action === 'RESOLVE_DESCRIPTOR') {
      const chain = [...(args.descriptor?.containers || []), args.descriptor?.element].filter(Boolean);
      const area = chain.find(spec => spec.name === 'composer_area');
      const signal = area?.signals?.find(item => item.kind === 'attribute' && item.name === 'data-testid');
      if (area && signal?.value !== e.page.areaId) return { success: false, code: 'ELEMENT_NOT_FOUND', dispatched: false, diagnostic: { candidateCount: 0, candidates: [] } };
      if ((name === 'reply_item' || name === 'note_item') && !e.page.menu) return { success: false, code: 'ELEMENT_NOT_FOUND', dispatched: false };
      return { success: true, elementId: `handle-${name}`, score: 90, families: ['attribute', 'structural'], documentId: e.page.document, frameId: 0 };
    }
    if (args.sitePlugin && args.sitePlugin.documentId !== e.page.document) return { success: false, code: 'DOCUMENT_CHANGED', dispatched: false };
    if (m.action === 'INSPECT') return { success: true, tag: 'button', attributes: {} };
    if (m.action === 'READ_VALUE') return { success: true, value: name === 'composer' ? e.page.composer : name === 'mode_trigger' ? e.page.mode : '' };
    if (m.action === 'GET_TEXT') return { success: true, text: e.page.log, truncated: false, totalCharsExact: true };
    if (m.action === 'TYPE') {
      if (name === 'composer') { e.page.composer = args.text; e.page.sendEnabled = String(args.text || '').length > 0; }
      return { success: true };
    }
    if (m.action === 'CLICK') {
      if (name === 'mode_trigger') e.page.menu = true;
      if (name === 'reply_item') { e.page.mode = 'Reply'; e.page.menu = false; }
      if (name === 'note_item') { e.page.mode = 'Note'; e.page.menu = false; }
      if (name === 'send') {
        if (!e.page.sendEnabled) return { success: false, code: 'ELEMENT_NOT_INTERACTABLE', dispatched: false };
        e.page.log += e.page.composer;
        e.page.composer = '';
        e.page.sendEnabled = false;
      }
      return { success: true };
    }
    return { success: false, code: 'UNEXPECTED_FAKE_COMMAND', dispatched: false };
  };
  const reply = await e.runner.run(e.session, { pluginId: 'intercom-shape', verb: 'reply', params: { text: 'Private reply body' }, tabId: 42 });
  assert.equal(reply.state, 'completed', JSON.stringify({ code: reply.code, error: reply.error, element: reply.element }));
  const note = await e.runner.run(e.session, { pluginId: 'intercom-shape', verb: 'add_note', params: { text: 'Private internal note' }, tabId: 42 });
  assert.equal(note.state, 'completed', JSON.stringify({ code: note.code, error: note.error, element: note.element }));
  assert.match(e.page.log, /Private reply body/);
  assert.match(e.page.log, /Private internal note/);
  assert.equal(e.page.composer, '');
  assert.equal(e.page.mode, 'Note');
  assert.ok(mutations(e).length > 0);
  const before = mutations(e).length;
  e.page.areaId = 'composer-editor-area-v2';
  const drifted = await e.runner.run(e.session, { pluginId: 'intercom-shape', verb: 'reply', params: { text: 'should not send' }, tabId: 42 });
  assert.equal(drifted.code, 'SITE_ELEMENT_DRIFT');
  assert.equal(drifted.resolutionCode, 'ELEMENT_NOT_FOUND');
  assert.equal(drifted.element, 'composer');
  assert.equal(drifted.state, 'blocked');
  assert.equal(drifted.repair.activeRevision, 1);
  assert.equal(mutations(e).length, before);
  assert.equal(e.store.active('intercom-shape').revision, 1);
});

test('capture of an unlabeled editor proposes its container anchor', async () => {
  const e = env();
  e.page.hook = m => m.action === 'CAPTURE_DESCRIPTOR' ? {
    success: true,
    element: {
      description: 'Captured textbox', container: null, frame: { kind: 'top' },
      signals: [{ kind: 'structural', role: 'textbox', editable: true, required: true }, { kind: 'attribute', name: 'role', value: 'textbox' }]
    },
    container: {
      description: 'Composer editor area', container: null, anchor: true, frame: { kind: 'top' },
      signals: [{ kind: 'attribute', name: 'data-testid', value: 'composer-editor-area', required: true }]
    },
    origin: 'https://app.intercom.com', documentId: 'doc-a', frameId: 0, approval: { receiptId: 'forged' }
  } : null;
  const proposed = await e.runner.op('propose_site_element', { pluginId: 'intercom', name: 'composer', tabId: 42, elementId: 'gf-1', baseRevision: 1, reason: 'unlabeled composer' }, e.session);
  assert.equal(proposed.provenance.reason, 'unlabeled composer');
  const definition = e.store.get('intercom', proposed.revision).definition;
  assert.equal(definition.elements.composer.container, 'composer_container');
  assert.equal(definition.elements.composer.signals[0].kind, 'structural');
  assert.equal(definition.elements.composer_container.anchor, true);
  assert.equal(definition.elements.composer_container.signals[0].value, 'composer-editor-area');
  assert.equal(definition.elements.composer.approval, undefined);
  assert.equal(e.store.active('intercom').revision, 1);
  await assert.rejects(() => e.runner.op('propose_site_element', { pluginId: 'intercom', name: 'c' + 'o'.repeat(38), tabId: 42, elementId: 'gf-1', baseRevision: proposed.revision, reason: 'too long' }, e.session), error => error.code === 'INVALID_SITE_PLUGIN');
  assert.equal(e.store.state('intercom').revision, proposed.revision);
});

test('an image-only editor does not satisfy an empty composer guard', async () => {
  const e = env();
  const check = { tool: 'read_field_value', element: 'composer', path: 'value', op: 'equals', value: '' };
  assert.equal(emptyContentEditableBlocked(check, { success: true, value: '' }, ''), false);
  assert.equal(emptyContentEditableBlocked(check, { success: true, value: '', hasNonTextContent: false }, ''), false);
  assert.equal(emptyContentEditableBlocked(check, { success: true, value: '', hasNonTextContent: true }, ''), true);
  assert.equal(emptyContentEditableBlocked(check, { success: true, value: '', hasNonTextContent: true }, 'x'), false);
  assert.equal(emptyContentEditableBlocked({ ...check, path: 'checked' }, { value: '', hasNonTextContent: true }, ''), false);
  assert.equal(emptyContentEditableBlocked({ ...check, tool: 'get_page_text' }, { value: '', hasNonTextContent: true }, ''), false);
  e.page.hook = m => {
    if (m.action !== 'READ_VALUE') return null;
    const name = (m.args?.id || '').replace(/^handle-/, '');
    if (name !== 'composer') return null;
    return { success: true, value: '', hasNonTextContent: true };
  };
  const blocked = await run(e);
  assert.equal(blocked.code, 'CHECK_FAILED');
  assert.equal(blocked.state, 'blocked');
  assert.equal(mutations(e).length, 0);
});

test('a capture container chain is stored outermost first and compiles in that order', async () => {
  const e = env();
  const shell = { description: 'Composer shell', container: null, anchor: true, frame: { kind: 'top' }, signals: [{ kind: 'attribute', name: 'data-testid', value: 'composer-shell', required: true }], cssFallback: '[data-testid="composer-shell"]' };
  const picker = { description: 'Pane picker', container: null, anchor: true, frame: { kind: 'top' }, signals: [{ kind: 'attribute', name: 'data-testid', value: 'pane-picker', required: true }], cssFallback: '[data-testid="pane-picker"]' };
  e.page.hook = m => m.action === 'CAPTURE_DESCRIPTOR' ? {
    success: true,
    element: {
      description: 'Captured button', container: null, frame: { kind: 'top' },
      signals: [{ kind: 'structural', role: 'button', haspopup: 'menu', required: true }, { kind: 'attribute', name: 'aria-haspopup', value: 'menu' }]
    },
    containers: [shell, picker],
    container: picker,
    origin: 'https://app.intercom.com', documentId: 'doc-a', frameId: 0, approval: { receiptId: 'forged' }
  } : null;
  const proposed = await e.runner.op('propose_site_element', { pluginId: 'intercom', name: 'mode_switch', tabId: 42, elementId: 'gf-mode', baseRevision: 1, reason: 'narrow container' }, e.session);
  const definition = e.store.get('intercom', proposed.revision).definition;
  assert.equal(validateSitePlugin(definition).id, 'intercom');
  assert.equal(definition.elements.mode_switch.container, 'mode_switch_container');
  assert.equal(definition.elements.mode_switch_container.container, 'mode_switch_c0');
  assert.equal(definition.elements.mode_switch_c0.container, null);
  assert.equal(definition.elements.mode_switch_c0.signals[0].value, 'composer-shell');
  assert.equal(definition.elements.mode_switch_container.signals[0].value, 'pane-picker');
  assert.equal(definition.elements.mode_switch.containers, undefined);
  assert.equal(definition.elements.mode_switch.approval, undefined);
  const compiled = compileDescriptor(definition, 'mode_switch', {});
  assert.deepEqual(compiled.descriptor.containers.map(container => container.name), ['mode_switch_c0', 'mode_switch_container']);
  assert.equal(compiled.descriptor.element.name, 'mode_switch');
  e.page.hook = m => m.action === 'CAPTURE_DESCRIPTOR' ? {
    success: true,
    element: definition.elements.mode_switch,
    containers: Array.from({ length: 7 }, () => shell),
    origin: 'https://app.intercom.com', documentId: 'doc-a', frameId: 0
  } : null;
  await assert.rejects(() => e.runner.op('propose_site_element', { pluginId: 'intercom', name: 'mode_switch', tabId: 42, elementId: 'gf-mode', baseRevision: proposed.revision, reason: 'too deep' }, e.session), error => error.code === 'CAPTURE_INSUFFICIENT_EVIDENCE');
  assert.equal(e.store.state('intercom').revision, proposed.revision);
});
