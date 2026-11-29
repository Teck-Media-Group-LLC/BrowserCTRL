// Offline source-extraction tests: no WebSocket, profile, browser or MCP service.
import assert from 'node:assert/strict';
import fs from 'node:fs';
const source = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const pageSource = fs.readFileSync(new URL('../site-plugin-page.js', import.meta.url), 'utf8');
const extract = (name, next, from = pageSource) => {
  const a = from.indexOf('function ' + name + '('), b = from.indexOf('function ' + next + '(', a);
  assert(a >= 0 && b > a, name);
  return from.slice(a, b).trim();
};
const stableValue = eval('(' + extract('pluginStableValue', 'pluginStableId') + ')');
const pluginStableValue = stableValue;
const stableId = eval('(' + extract('pluginStableId', 'pluginStableClass') + ')');
const stableClass = eval('(' + extract('pluginStableClass', 'pluginRank') + ')');
const rank = eval('(' + extract('pluginRank', 'pluginScopeAllows') + ')');
const pluginScopeAllows = eval('(' + extract('pluginScopeAllows', 'pluginPinCheck') + ')');
const pinStart = pageSource.indexOf('function pluginPinCheck('), pinEnd = pageSource.indexOf('\n    const fail =', pinStart);
const pinCheck = eval('(' + pageSource.slice(pinStart, pinEnd).trim() + ')');
const pageStart = pageSource.indexOf('  function pageSitePlugin('), pageEnd = pageSource.indexOf('\n  // Site-plugin UI trust', pageStart);
const page = eval('(' + pageSource.slice(pageStart, pageEnd).trim() + ')');
const adminStart = source.indexOf('  function sitePluginAdminAllowed('), adminEnd = source.indexOf('\n  // Semantic element search:', adminStart);
const adminAllowed = eval('(' + source.slice(adminStart, adminEnd).trim() + ')');
let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log('ok ' + name); };
const evidence = (family, source = family, key = family, match = true, required = false) => ({ family, source, key, match, required });
let seq = 0;
const candidate = (signals, actionable = true) => ({ node: ++seq, evidence: signals, actionable });
check('fixed weights and capped score', () => {
  const result = rank([candidate(['attribute','role_name','label','text','css'].map(f => evidence(f)))]);
  assert.equal(result.success, true); assert.equal(result.best.score, 100);
});
check('threshold 70 is inclusive, below 70 refused', () => {
  assert.equal(rank([candidate([evidence('role_name'), evidence('label')])]).best.score, 70);
  assert.equal(rank([candidate([evidence('role_name'), evidence('text')])]).code, 'ELEMENT_AMBIGUOUS');
});
check('CSS alone and multiple attributes cannot authorize', () => {
  assert.equal(rank([candidate([evidence('css')])]).success, false);
  assert.equal(rank([candidate([evidence('attribute','a','a'),evidence('attribute','b','b'),evidence('css')])]).success, false);
});
check('correlated aria name and label count once', () => {
  assert.equal(rank([candidate([evidence('attribute','aria-label'),evidence('role_name','aria-label'),evidence('label','aria-label'),evidence('css','aria-label')])]).success, false);
  const r = rank([candidate([evidence('attribute','test-id','test-id'),evidence('attribute','aria-label','aria-label'),evidence('role_name','aria-label')])]);
  assert.equal(r.success, true); assert.equal(r.best.score, 90);
});
check('margin 20 inclusive; less than 20 and ties refused', () => {
  const a = candidate([evidence('attribute'),evidence('role_name'),evidence('css')]); //100
  const b = candidate([evidence('attribute'),evidence('label')]); //80
  b.evidence.push(evidence('role_name','attribute')); a.evidence.push(evidence('label','attribute'));
  assert.equal(rank([a,b]).success,true);
  assert.equal(rank([a,candidate(a.evidence)]).code,'ELEMENT_AMBIGUOUS');
  const c = candidate([evidence('attribute'),evidence('role_name')]); //90
  const d = candidate([evidence('attribute'),evidence('text'),evidence('role_name','attribute')]); //75
  assert.equal(rank([c,d]).code,'ELEMENT_AMBIGUOUS');
});
check('required signals and actionability hard constraints', () => {
  const rejected = candidate([evidence('attribute'),evidence('role_name'),evidence('text','text','text',false,true)]);
  assert.equal(rank([rejected]).code,'ELEMENT_NOT_FOUND');
  assert.equal(rank([candidate([evidence('attribute'),evidence('role_name')],false)]).code,'ELEMENT_NOT_FOUND');
});
check('disjoint strong support sets conflict even if best score passes', () => {
  assert.equal(rank([candidate([evidence('attribute'),evidence('role_name','role','role',false)]),candidate([evidence('attribute','attr','attribute',false),evidence('role_name','role','role')])]).code,'ELEMENT_SIGNAL_CONFLICT');
});
check('stability ports prior-art generated IDs, classes and hashes', () => {
  for (const value of ['12345',':r1:','a'.repeat(32),'550e8400-e29b-41d4-a716-446655440000']) assert.equal(stableId(value),false,value);
  for (const value of ['css-12ab','jss-abc','jsx-xyz','sc-abc','emotion-12x','button_abcd1234','button__123ab','site-modifier-overlay']) assert.equal(stableClass(value),false,value);
  assert(stableId('composer')); assert(stableClass('composer-input')); assert(stableValue('composer-text-area'));
});
const pin = { documentId:'doc',frameId:0,origin:'https://fixture.test',siteScope:['https://fixture.test'],frameScope:['https://fixture.test'] };
const actual = { documentId:'doc',frameId:0,topOrigin:pin.origin,frameUrl:pin.origin+'/frame',fresh:true,link:false };
check('pins reject changed generation, frame, top origin and frame scope', () => {
  assert.equal(pinCheck(pin,actual),null);
  assert.equal(pinCheck(pin,{...actual,documentId:'reload'}),'DOCUMENT_CHANGED');
  assert.equal(pinCheck(pin,{...actual,frameId:1}),'DOCUMENT_CHANGED');
  assert.equal(pinCheck(pin,{...actual,topOrigin:'https://evil.test'}),'SITE_SCOPE_MISMATCH');
  assert.equal(pinCheck(pin,{...actual,frameUrl:'https://evil.test/frame'}),'SITE_SCOPE_MISMATCH');
  assert.equal(pinCheck(pin,{...actual,fresh:false}),'STALE_ELEMENT');
});
check('effective link href rejects base-origin changes, credentials and non-HTTP', () => {
  const linkPin={...pin,checkLinkDestination:true};
  assert.equal(pinCheck(linkPin,{...actual,link:true,href:new URL('/reply',pin.origin+'/base').href}),null);
  for (const href of [new URL('/reply','https://evil.test/base').href,'https://user:pass@fixture.test/reply','javascript:alert(1)','',undefined]) assert.equal(pinCheck(linkPin,{...actual,link:true,href}),'DESTINATION_NOT_ALLOWED');
  assert.equal(pinCheck(linkPin,actual),null); // a button is not a link
  assert.equal(pluginScopeAllows('https://sub.fixture.test',['*.fixture.test']),true);
  assert.equal(pluginScopeAllows(pin.origin,[]),false);
});
check('admin allowlist requires extension page and fresh trusted activation', () => {
  const base='chrome-extension://our-id/', sender={id:'our-id',url:base+'sidepanel.html'}, msg={op:'approve',userActivation:true,activatedAt:1000};
  assert(adminAllowed(sender,msg,'our-id',base,1001));
  assert(adminAllowed({...sender,url:base+'options.html'},msg,'our-id',base,1001));
  for(const bad of [{...sender,tab:{id:1}},{...sender,url:'https://fixture.test'},{...sender,url:base+'popup.html'},{...sender,url:base+'sidepanel.html?forged'},{...sender,id:'other'}]) assert.equal(adminAllowed(bad,msg,'our-id',base,1001),false);
  assert.equal(adminAllowed(sender,{...msg,userActivation:false},'our-id',base,1001),false);
  assert.equal(adminAllowed(sender,msg,'our-id',base,2501),false);
  assert.equal(adminAllowed(sender,msg,'our-id',base,999),false);
  assert.equal(adminAllowed(sender,{type:'SITE_PLUGIN_PICK',op:'approve',userActivation:true,activatedAt:1000},'our-id',base,1001),false);
  assert(adminAllowed(sender,{type:'SITE_PLUGIN_PICK',op:'pick',userActivation:true,activatedAt:1000},'our-id',base,1001));
  assert.equal(adminAllowed({...sender,tab:{id:1}},{type:'SITE_PLUGIN_PICK',op:'pick',userActivation:true,activatedAt:1000},'our-id',base,1001),false);
  assert(!source.slice(adminStart,adminEnd).includes('propose_picked'));
});
const sessionStart = source.indexOf('  function sessionAdminAllowed('), sessionEnd = source.indexOf('  function pageResolveTarget(', sessionStart);
const sessionAllowed = eval('(' + source.slice(sessionStart, sessionEnd).trim() + ')');
check('session admin allowlist refuses forged senders, stale activation and unknown ops', () => {
  const base='chrome-extension://our-id/', sender={id:'our-id',url:base+'sidepanel.html'};
  const msg={type:'SESSION_ADMIN',op:'end',userActivation:true,activatedAt:1000};
  assert(sessionAllowed(sender,msg,'our-id',base,1001));
  assert(sessionAllowed({...sender,url:base+'options.html'},msg,'our-id',base,1001));
  for (const op of ['list','release_tabs','release_tab','end']) assert(sessionAllowed(sender,{...msg,op},'our-id',base,1001));
  for (const bad of [{...sender,tab:{id:1}},{...sender,url:'https://fixture.test'},{...sender,url:base+'popup.html'},{...sender,url:base+'sidepanel.html?forged'},{...sender,id:'other'}]) assert.equal(sessionAllowed(bad,msg,'our-id',base,1001),false);
  assert.equal(sessionAllowed(sender,{...msg,userActivation:false},'our-id',base,1001),false);
  assert.equal(sessionAllowed(sender,msg,'our-id',base,2501),false);
  assert.equal(sessionAllowed(sender,msg,'our-id',base,999),false);
  assert.equal(sessionAllowed(sender,{...msg,op:'approve'},'our-id',base,1001),false);
  assert.equal(sessionAllowed(sender,{...msg,type:'SITE_PLUGIN_ADMIN'},'our-id',base,1001),false);
});
const refusalStart = source.indexOf('  function preDispatchRefusal('), refusalEnd = source.indexOf('  function sendFailure(', refusalStart);
const preDispatchRefusal = eval('(' + source.slice(refusalStart, refusalEnd).trim() + ')');
check('pre-dispatch guard codes are not uncertain actions', () => {
  for (const code of ['STALE_ELEMENT','ELEMENT_NOT_INTERACTABLE','DOCUMENT_CHANGED','SITE_SCOPE_MISMATCH','DESTINATION_NOT_ALLOWED']) assert.equal(preDispatchRefusal(code), true);
  assert.equal(preDispatchRefusal('EXTENSION_DISCONNECTED'), false);
  assert(source.slice(refusalEnd, source.indexOf('  function jsonByteLength(', refusalEnd)).includes('{ ...payload, dispatched: false }'));
});
check('sessions panel renders agent text as text and confirms end inline', () => {
  const ui=fs.readFileSync(new URL('../sidepanel.js', import.meta.url), 'utf8');
  const html=fs.readFileSync(new URL('../sidepanel.html', import.meta.url), 'utf8');
  assert(ui.includes("type: 'SESSION_ADMIN'"));
  // Ending a session is confirmed in a dialog (was an inline Confirm row). The end request is
  // sent only from the dialog's own confirm click, with activation snapshotted there.
  const dialog = ui.slice(ui.indexOf('function endSessionDialog('), ui.indexOf('function renderSessions('));
  assert.match(dialog, /confirmDialog\(\{/);
  assert.match(dialog, /onConfirm: event => \{[\s\S]*const activation = pluginActivation\(event\);[\s\S]*return sessionAct\('end'/);
  assert.equal((ui.match(/sessionAct\('end'/g) || []).length, 1, 'only the dialog can end a session');
  assert(ui.includes("end.addEventListener('click', () => { endSessionDialog(session); });"));
  assert(html.includes('id="sessions"'));
  assert(!ui.includes('innerHTML'));
  assert(!ui.slice(ui.indexOf('function pluginActivation')).includes('confirmSensitive'));
});
check('approval never derives confirmSensitive and real discovery keeps all tools', () => {
  assert(source.includes('delete payload.confirmSensitive'));
  assert(source.includes("importScripts('site-plugin-page.js'"));
  assert(source.includes("'webmcp-adapter.js'"));
  assert(!source.includes('function pageSitePlugin('));
  assert(!source.includes('function pluginRank('));
  assert(!pageSource.slice(pageStart,pageEnd).includes('confirmSensitive'));
  const ui=fs.readFileSync(new URL('../sidepanel.js',import.meta.url),'utf8');
  assert(!ui.slice(ui.indexOf('function pluginActivation')).includes('confirmSensitive'));
  assert(source.includes("supportedToolsMode: 'all'"));
  for(const name of ['resolve_descriptor','capture_descriptor','click_element','read_field_value','inspect_element','get_page_text']) assert(source.includes("'"+name+"'"));
});

// Minimal composed DOM for end-to-end resolver/capture/pin evaluation.
class Element {
  constructor(tag, attrs={}, text='') { this.tagName=tag.toUpperCase();this.attrs={...attrs};this.textContent=text;this.children=[];this.parentElement=null;this.labels=[];this.disabled=false;this.hidden=false;this.nodeType=1;this.type=attrs.type || '';this.style={}; }
  append(node) { node.parentElement=this;this.children.push(node);return node; }
  appendChild(node) { return this.append(node); }
  remove() { const parent=this.parentElement; if(!parent) return; const index=parent.children.indexOf(this); if(index>=0) parent.children.splice(index,1); this.parentElement=null; }
  get innerText(){return this.textContent;}
  get id(){return this.attrs.id || '';}
  get className(){return this.attrs.class || '';}
  get isConnected(){return all.includes(this);}
  getAttribute(name){return this.attrs[name] ?? null;}
  setAttribute(name,value){this.attrs[name]=value;}
  hasAttribute(name){return name in this.attrs;}
  getRootNode(){let n=this;while(n.parentElement)n=n.parentElement;return n.shadowHost ? n : document;}
  getClientRects(){return this.hidden ? [] : [{}];}
  getBoundingClientRect(){return {width:100,height:30,x:0,y:0,top:0,left:0,bottom:30,right:100};}
  matches(selector){
    if(selector==='*')return true;
    if(selector.startsWith('#'))return this.id===selector.slice(1);
    const a=/^\[([\w-]+)="([^"]*)"\]$/.exec(selector);if(a)return this.getAttribute(a[1])===a[2];
    return selector.toUpperCase()===this.tagName;
  }
  closest(selector){for(let n=this;n;n=n.parentElement){if(selector==='a[href]' && n.tagName==='A' && n.hasAttribute('href'))return n;if(selector==='label'&&n.tagName==='LABEL')return n;}return null;}
  get href(){return this.tagName==='A' ? new URL(this.attrs.href,document.baseURI).href : undefined;}
  querySelectorAll(selector){return descendants(this).filter(n=>n.matches(selector));}
}
const descendants = root => root.children.flatMap(n => [n,...descendants(n)]);
let all=[];
function fixture() {
  const html=new Element('html'),body=html.append(new Element('body'));
  globalThis.document={documentElement:html,body,baseURI:pin.origin+'/base',querySelectorAll:q=>all.filter(n=>n.matches(q)),querySelector:q=>all.find(n=>n.matches(q)),getElementById:id=>all.find(n=>n.id===id)};
  globalThis.location={origin:pin.origin,href:pin.origin+'/fixture'};
  globalThis.window={location};window.top=window;window.parent=window;window.frames=[];
  globalThis.getComputedStyle=()=>({display:'block',visibility:'visible',opacity:'1'});
  globalThis.CSS={escape:v=>v};
  delete globalThis.__browserctrlPluginDocument;delete globalThis.__browserctrlPluginGuard;delete globalThis.__browserctrlPluginPicker;delete globalThis.__browserctrlPluginPickResult;
  globalThis.__browserctrlPageIndex={snapshot:()=>({nodes:all,roots:[document],truncated:false}),remember:()=>{},check:()=>({success:true})};
  const refresh=()=>{all=[html,...descendants(html)];};refresh();return {html,body,refresh};
}
const signals=(role,name,id)=>[{kind:'role_name',role,name},{kind:'attribute',name:'data-testid',value:id}];
const spec=(role,name,id)=>({description:name,container:null,signals:signals(role,name,id),cssFallback:`[data-testid="${id}"]`});
check('nested containers never broaden and fresh handles resolve in open shadow trees',()=>{
  const f=fixture();const outer=f.body.append(new Element('section',{role:'region','aria-label':'Inbox','data-testid':'inbox'}));
  const inner=outer.append(new Element('section',{role:'region','aria-label':'Conversation','data-testid':'conversation'}));
  const target=inner.append(new Element('textarea',{'aria-label':'Message','data-testid':'composer'}));target.value='private draft';
  f.body.append(new Element('textarea',{'aria-label':'Message','data-testid':'composer'}));f.refresh();
  const descriptor={containers:[spec('region','Inbox','inbox'),spec('region','Conversation','conversation')],element:spec('textbox','Message','composer')};
  const result=page({op:'resolve',descriptor,frameId:0});assert(result.success);assert.equal(target.getAttribute('data-browserctrl-id'),result.elementId);assert.equal(result.score,90);
  const next=page({op:'resolve',descriptor,frameId:0});assert.notEqual(result.elementId,next.elementId);
  inner.children=[];f.refresh();assert.equal(page({op:'resolve',descriptor,frameId:0}).code,'ELEMENT_NOT_FOUND');
  const shadow=new Element('div');shadow.shadowHost=inner;shadow.host=inner;inner.shadowRoot=shadow;
  const button=shadow.append(new Element('button',{'aria-label':'Send','data-testid':'send'}));
  f.refresh();all.push(button);const r=page({op:'resolve',descriptor:{containers:descriptor.containers,element:spec('button','Send','send')},frameId:0});assert(r.success);
});
check('capture verifies exact node, omits values/customer text and rejects CSS-only evidence',()=>{
  const f=fixture(), target=f.body.append(new Element('textarea',{'aria-label':'Message','data-testid':'composer','data-browserctrl-id':'gf-1'}));target.value='customer secret';f.refresh();
  const r=page({op:'capture',elementId:'gf-1',frameId:0});assert(r.success);assert(!JSON.stringify(r).includes('customer secret'));assert.equal(r.element.container,null);
  const ambiguous=f.body.append(new Element('textarea',{'aria-label':'Message','data-testid':'composer'}));f.refresh();
  assert.equal(page({op:'capture',elementId:'gf-1',frameId:0}).code,'CAPTURE_INSUFFICIENT_EVIDENCE');
  f.body.children=[new Element('div',{'data-browserctrl-id':'gf-2',id:':r1:',class:'css-123abc'},'Private customer message')];f.refresh();
  assert.equal(page({op:'capture',elementId:'gf-2',frameId:0}).code,'CAPTURE_INSUFFICIENT_EVIDENCE');
});
check('live guard checks generation, handle replacement and effective base href',()=>{
  const f=fixture(), link=f.body.append(new Element('a',{'aria-label':'Open','data-testid':'open',href:'/reply'}));f.refresh();
  const r=page({op:'resolve',descriptor:{containers:[],element:spec('link','Open','open')},frameId:0});assert(r.success);
  const currentPin={...pin,documentId:r.documentId,checkLinkDestination:true}, args={id:r.elementId};
  assert(page({op:'guard',pin:currentPin,args,action:'CLICK',frameId:0,topOrigin:pin.origin}).success);
  document.baseURI='https://evil.test/base';assert.equal(globalThis.__browserctrlPluginGuard(currentPin,args,'CLICK').code,'DESTINATION_NOT_ALLOWED');
  document.baseURI=pin.origin+'/base';link.attrs.href='https://user:pass@fixture.test/reply';assert.equal(page({op:'guard',pin:currentPin,args,action:'CLICK',frameId:0,topOrigin:pin.origin}).code,'DESTINATION_NOT_ALLOWED');
  delete link.attrs.href;assert.equal(page({op:'guard',pin:currentPin,args,action:'CLICK',frameId:0,topOrigin:pin.origin}).code,'DESTINATION_NOT_ALLOWED');
  link.attrs.href='/reply';link.disabled=true;assert.equal(page({op:'guard',pin:currentPin,args,action:'CLICK',frameId:0,topOrigin:pin.origin}).code,'ELEMENT_NOT_INTERACTABLE');link.disabled=false;
  f.body.children=[new Element('a',{...link.attrs})];f.refresh();assert.equal(page({op:'guard',pin:currentPin,args,action:'CLICK',frameId:0,topOrigin:pin.origin}).code,'STALE_ELEMENT');
  document.documentElement=new Element('html');assert.equal(page({op:'guard',pin:currentPin,args,action:'CLICK',frameId:0,topOrigin:pin.origin}).code,'DOCUMENT_CHANGED');
});
check('incomplete enumeration fails closed and diagnostics are bounded/masked',()=>{
  const f=fixture();for(let i=0;i<15;i++)f.body.append(new Element('button',{'aria-label':'Customer secret','data-testid':'button'}));f.refresh();
  const r=page({op:'resolve',descriptor:{containers:[],element:spec('button','Customer secret','button')},frameId:0});assert.equal(r.code,'ELEMENT_AMBIGUOUS');assert.equal(r.diagnostic.candidates.length,12);assert(!JSON.stringify(r.diagnostic).includes('Customer secret'));
  __browserctrlPageIndex.snapshot=()=>({nodes:all,roots:[document],truncated:true});assert.equal(page({op:'resolve',descriptor:{element:spec('button','Customer secret','button')},frameId:0}).success,false);
});
check('frame selection is unique, literal and independent of src heuristics', () => {
  const f=fixture(), frame=f.body.append(new Element('iframe',{'data-testid':'work'}));
  frame.contentWindow={};window.frames=[frame.contentWindow];f.refresh();
  const a=page({op:'frame',selector:'[data-testid="work"]'});assert(a.success);assert.equal(a.index,0);
  assert.equal(page({op:'frame',selector:'[data-testid="work"]'}).token,a.token);
  f.body.append(new Element('iframe',{'data-testid':'work'}));f.refresh();assert.equal(page({op:'frame',selector:'[data-testid="work"]'}).code,'ELEMENT_AMBIGUOUS');
  assert.equal(page({op:'frame',selector:'[data-testid="absent"]'}).code,'ELEMENT_NOT_FOUND');
  assert.equal(page({op:'resolve',frameScope:['https://other.test'],descriptor:{containers:[],element:spec('button','Send','send')}}).code,'ELEMENT_NOT_FOUND');
});
check('capture reads native label without textarea default contents', () => {
  const f=fixture(), label=f.body.append(new Element('label')), target=label.append(new Element('textarea',{'data-testid':'composer','data-browserctrl-id':'gf-1'},'private field contents'));
  label.childNodes=[{nodeType:3,nodeValue:'Message'},target];target.labels=[label];f.refresh();
  const r=page({op:'capture',elementId:'gf-1',frameId:0});assert(r.success);assert(!JSON.stringify(r).includes('private field contents'));
  assert(r.element.signals.some(s=>s.kind==='role_name' && s.name==='Message'));
  assert.equal(r.container, undefined);
});
check('original intercom reply menu item is named by its text once the menu is open', () => {
  const f = fixture();
  const inbox = f.body.append(new Element('section', { role: 'region', 'aria-label': 'Inbox', 'data-testid': 'inbox' }));
  const conversation = inbox.append(new Element('section', { id: 'conversation', role: 'region', 'aria-label': 'Conversation', 'data-testid': 'conversation' }));
  conversation.append(new Element('button', { 'aria-label': 'Message type', 'data-testid': 'composer-mode' }, 'Reply'));
  const menu = conversation.append(new Element('div', { role: 'menu', 'aria-label': 'Message modes', id: 'modes' }));
  menu.hidden = true;
  const reply = menu.append(new Element('button', { role: 'menuitem', 'data-testid': 'composer-mode-reply' }, 'Reply'));
  menu.append(new Element('button', { role: 'menuitem', 'data-testid': 'composer-mode-note' }, 'Note'));
  const send = conversation.append(new Element('button', { 'data-testid': 'composer-send' }, 'Send'));
  f.refresh();
  const inboxSpec = { name: 'inbox', description: 'Inbox', container: null, signals: [{ kind: 'role_name', role: 'region', name: 'Inbox' }, { kind: 'attribute', name: 'data-testid', value: 'inbox' }] };
  const conversationSpec = { name: 'conversation', description: 'Conversation', container: 'inbox', signals: [{ kind: 'role_name', role: 'region', name: 'Conversation' }, { kind: 'attribute', name: 'data-testid', value: 'conversation' }] };
  const replySpec = { name: 'reply_mode', description: 'Reply option', container: 'conversation', signals: [{ kind: 'role_name', role: 'menuitem', name: 'Reply', required: true }, { kind: 'attribute', name: 'data-testid', value: 'composer-mode-reply' }] };
  const descriptor = { containers: [inboxSpec, conversationSpec], element: replySpec };
  assert.equal(page({ op: 'resolve', descriptor, frameId: 0 }).code, 'ELEMENT_NOT_FOUND');
  menu.hidden = false;
  f.refresh();
  const resolved = page({ op: 'resolve', descriptor, frameId: 0 });
  assert.equal(resolved.success, true, JSON.stringify(resolved));
  assert.equal(reply.getAttribute('data-browserctrl-id'), resolved.elementId);
  assert.ok(resolved.families.includes('role_name'));
  const sendSpec = { name: 'send', description: 'Send', container: 'conversation', signals: [{ kind: 'role_name', role: 'button', name: 'Send', required: true }, { kind: 'text', value: 'Send' }, { kind: 'attribute', name: 'data-testid', value: 'composer-send' }] };
  const sent = page({ op: 'resolve', descriptor: { containers: [inboxSpec, conversationSpec], element: sendSpec }, frameId: 0 });
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(send.getAttribute('data-browserctrl-id'), sent.elementId);
});
check('placeholder-only search field gets a role_name signal and captures (YouTube shape)', () => {
  const f=fixture(), target=f.body.append(new Element('textarea',{role:'combobox',placeholder:'Search or ask a question',name:'search_query',autocomplete:'off','data-browserctrl-id':'gf-yt'}));f.refresh();
  const r=page({op:'capture',elementId:'gf-yt',frameId:0});assert(r.success,JSON.stringify(r));
  assert(r.element.signals.some(s=>s.kind==='role_name' && s.role==='combobox' && s.name==='Search or ask a question'));
  const titled=f.body.append(new Element('input',{title:'Filter',placeholder:'Type here','data-browserctrl-id':'gf-title'}));f.refresh();
  const t=page({op:'capture',elementId:'gf-title',frameId:0});assert(!t.success || !t.element.signals.some(s=>s.kind==='role_name' && s.name==='Type here'));
});
check('inspect exposes effective href and flags only shortened requested evidence', () => {
  const a=source.indexOf('  function pageInspectElement('),b=source.indexOf('\n  // Read the console ring buffer',a);
  const inspect=eval('('+source.slice(a,b).trim()+')');
  const f=fixture(),link=f.body.append(new Element('a',{href:'/open','data-browserctrl-id':'gf-inspect'},'x'.repeat(501)));
  Object.defineProperty(link,'attributes',{get:()=>Object.entries(link.attrs).map(([name,value])=>({name,value}))});link.outerHTML='<a>'+'x'.repeat(501)+'</a>';
  window.getComputedStyle=getComputedStyle;window.innerWidth=1000;window.innerHeight=1000;f.refresh();
  globalThis.__browserctrlPluginGuard=()=>({success:true});
  let r=inspect('gf-inspect',{sitePlugin:{readPath:'innerText'},args:{id:'gf-inspect'},action:'INSPECT'});
  assert.equal(r.attributes.href,'https://fixture.test/open');assert.equal(r.innerText.length,500);assert.equal(r.truncated,true);
  r=inspect('gf-inspect',{sitePlugin:{readPath:'attributes.href'},args:{id:'gf-inspect'},action:'INSPECT'});assert.notEqual(r.truncated,true);
  document.baseURI='https://other.test/base';assert.equal(inspect('gf-inspect').attributes.href,'https://other.test/open');
});
check('drifted composer is missing and duplicate send is ambiguous without copying labels', () => {
  const f=fixture();
  f.body.append(new Element('textarea',{'aria-label':'Reply composer','data-testid':'composer-input'}));
  f.refresh();
  const composer={name:'composer',description:'Message composer',container:null,signals:[{kind:'role_name',role:'textbox',name:'Message',required:true},{kind:'label',value:'Message'},{kind:'attribute',name:'data-testid',value:'composer-text-area'}],cssFallback:'[data-testid="composer-text-area"]'};
  const missing=page({op:'resolve',descriptor:{containers:[],element:composer},frameId:0});
  assert.equal(missing.code,'ELEMENT_NOT_FOUND');
  assert.equal(missing.signals.length,3);
  assert(missing.signals.every(signal=>signal.matched===false));
  assert(!JSON.stringify(missing).includes('Reply composer'));
  assert(!JSON.stringify(missing.signals).includes('Message'));
  f.body.children=[];
  f.body.append(new Element('button',{'aria-label':'Send','data-testid':'composer-send'},'Send'));
  f.body.append(new Element('button',{'aria-label':'Send','data-testid':'composer-send'},'Send'));
  f.body.append(new Element('button',{'aria-label':'Reply now','data-testid':'composer-submit'},'Reply now'));
  f.refresh();
  const send={name:'send',description:'Send',container:null,signals:[{kind:'role_name',role:'button',name:'Send',required:true},{kind:'text',value:'Send'},{kind:'attribute',name:'data-testid',value:'composer-send'}],cssFallback:'button[data-testid="composer-send"]'};
  const ambiguous=page({op:'resolve',descriptor:{containers:[],element:send},frameId:0});
  assert.equal(ambiguous.code,'ELEMENT_AMBIGUOUS');
  assert(!JSON.stringify(ambiguous.signals).includes('Reply now'));
  assert(!JSON.stringify(ambiguous).includes('Reply now'));
});
check('picker consumes the selection click, cancels on Escape, and installs nothing outside scope', () => {
  const f=fixture();
  const target=f.body.append(new Element('button',{'aria-label':'Send','data-testid':'composer-send','data-browserctrl-id':'gf-old'}));
  f.refresh();
  const recorded=[];
  const created=[];
  document.createElement=tag=>{const el=new Element(tag);created.push(el);return el;};
  globalThis.window=globalThis.window||globalThis;
  window.addEventListener=(type,fn,capture)=>{recorded.push({type,fn,capture});};
  window.removeEventListener=(type,fn)=>{const index=recorded.findIndex(item=>item.type===type&&item.fn===fn);if(index>=0)recorded.splice(index,1);};
  assert.equal(page({op:'pick',siteScope:[]}).code,'SITE_SCOPE_MISMATCH');
  assert.equal(page({op:'pick',siteScope:['https://other.test']}).code,'SITE_SCOPE_MISMATCH');
  assert.equal(page({op:'pick',siteScope:[pin.origin],frameScope:['https://other.test']}).code,'SITE_SCOPE_MISMATCH');
  assert.equal(recorded.length,0);
  assert.equal(created.length,0);
  let pageActed=false;
  const pending=page({op:'pick',siteScope:[pin.origin]});
  assert(pending instanceof Promise);
  assert(created.every(el=>String(el.getAttribute('id')).startsWith('__browserctrl_plugin_picker_')));
  assert(recorded.some(item=>item.type==='click'&&item.capture===true));
  for(const type of ['mousedown','pointerdown','pointerup','mouseup','auxclick','dblclick','contextmenu'])assert(recorded.some(item=>item.type===type&&item.capture===true),type);
  assert(recorded.some(item=>item.type==='keydown'&&item.capture===true));
  const down={button:0,target,preventDefault(){down.calls.push('pd');},stopPropagation(){down.calls.push('sp');},stopImmediatePropagation(){down.calls.push('si');},calls:[]};
  recorded.find(item=>item.type==='pointerdown').fn(down);
  assert.deepEqual(down.calls,['pd','sp','si']);
  assert.equal(target.getAttribute('data-browserctrl-id'),'gf-old');
  const calls=[];
  let bubbleRan=false;
  const click={button:0,target,preventDefault(){calls.push('pd');},stopPropagation(){calls.push('sp');},stopImmediatePropagation(){calls.push('si');this.stopped=true;},stopped:false};
  for(const item of recorded.filter(item=>item.type==='click'&&item.capture)){item.fn(click);if(click.stopped)break;}
  if(!click.stopped){bubbleRan=true;pageActed=true;}
  assert.deepEqual(calls,['pd','sp','si']);
  assert.equal(bubbleRan,false);
  assert.equal(pageActed,false);
  assert.match(target.getAttribute('data-browserctrl-id'),/^pick[0-9a-f]{32}$/);
  assert.equal(recorded.length,0);
  assert(created.every(el=>el.parentElement===null));
  assert.equal(globalThis.__browserctrlPluginPickResult.success,true);
  assert.equal(globalThis.__browserctrlPluginPickResult.dispatched,false);
  assert.equal(globalThis.__browserctrlPluginPickResult.elementId,target.getAttribute('data-browserctrl-id'));
  page({op:'pick',siteScope:[pin.origin]});
  const escape={key:'Escape',target,preventDefault(){},stopPropagation(){},stopImmediatePropagation(){}};
  recorded.find(item=>item.type==='keydown').fn(escape);
  assert.equal(globalThis.__browserctrlPluginPickResult.code,'PICK_CANCELLED');
  assert.equal(globalThis.__browserctrlPluginPickResult.dispatched,false);
  assert.equal(recorded.length,0);
  assert(!pageSource.slice(pageStart,pageEnd).includes('innerHTML'));
  assert(!pageSource.slice(pageStart,pageEnd).includes('confirmSensitive'));
});
check('review diff flags removed and optional signals without copying their values', () => {
  const ui=fs.readFileSync(new URL('../sidepanel.js',import.meta.url),'utf8');
  const start=ui.indexOf('function pluginReviewDiff('), end=ui.indexOf('function pluginDiff(',start);
  const pluginReviewDiff=eval('('+ui.slice(start,end).trim()+')');
  const before={siteScope:['https://app.intercom.com'],elements:{send:{signals:[{kind:'attribute',name:'data-testid',value:'composer-send',required:true},{kind:'role_name',role:'button',name:'Send',required:true}]}},verbs:{reply:{description:'Send a customer reply'}}};
  const after={siteScope:['https://app.example.com'],elements:{send:{signals:[{kind:'role_name',role:'button',name:'Send',required:false}]},composer:{signals:[]}},verbs:{note:{description:'Add a note'}}};
  const diff=pluginReviewDiff(before,after);
  assert.deepEqual(diff.elements.added,['composer']);
  assert.deepEqual(diff.elements.changed,['send']);
  assert.deepEqual(diff.elements.removed,[]);
  assert.deepEqual(diff.verbs.added,['note']);
  assert.deepEqual(diff.verbs.removed,['reply']);
  assert.equal(diff.scope.changed,true);
  assert(diff.weakened.some(item=>item.element==='send'&&item.detail==='attribute signal removed'));
  assert(diff.weakened.some(item=>item.element==='send'&&item.detail==='role_name signal no longer required'));
  assert(!JSON.stringify(diff.weakened).includes('Send'));
  assert(!JSON.stringify(diff.weakened).includes('composer-send'));
  assert(!ui.slice(start).includes('innerHTML'));
  assert(ui.includes("type: 'SITE_PLUGIN_PICK'"));
  assert(ui.includes('plugin-weaken'));
});
check('pending list is one entry per plugin, diff base is active, history is collapsed text', () => {
  const ui=fs.readFileSync(new URL('../sidepanel.js', import.meta.url),'utf8');
  const slice=(name,next)=>{const a=ui.indexOf('function '+name+'('), b=ui.indexOf('function '+next+'('); assert(a>=0&&b>a,name); return ui.slice(a,b).trim();};
  const block=ui.slice(ui.indexOf('function pluginPendingGroups('), ui.indexOf('function pluginReviewDiff('));
  assert(!block.includes('innerHTML'));
  assert(block.includes('textContent'));
  assert(!block.includes('.open'));
  assert(!block.includes('Approve'));
  const pluginPendingGroups=eval('('+slice('pluginPendingGroups','pluginHistoryRows')+')');
  const pluginHistoryRows=eval('('+slice('pluginHistoryRows','pluginDiffBase')+')');
  const pluginDiffBase=eval('('+slice('pluginDiffBase','pluginRenderHistory')+')');
  assert.equal(pluginDiffBase({diffBaseRevision:1,proposal:{baseRevision:4,provenance:{parentRevision:3}},local:{active:{revision:9}}}),1);
  assert.equal(pluginDiffBase({diffBaseRevision:null,proposal:{baseRevision:4,provenance:{parentRevision:3}},local:{active:{revision:9}}}),null);
  assert.equal(pluginDiffBase({local:{active:{revision:2}},proposal:{baseRevision:5,provenance:{parentRevision:4}}}),2);
  assert.equal(pluginDiffBase({proposal:{baseRevision:5,provenance:{parentRevision:4}}}),null);
  const plugins=[{id:'yt',history:[
    {revision:2,decision:'proposed',source:'agent',reason:'first',at:'t2'},
    {revision:3,decision:'proposed',source:'picker',reason:'<b>filters</b>',at:'t3'},
    {revision:4,decision:'proposed',source:'import',reason:'bundle',at:'t4'},
    {revision:3,decision:'superseded',supersededBy:4,at:'t5'}
  ]},{id:'other',history:[{revision:1,decision:'proposed',source:'agent',reason:'solo',at:'t1'}]}];
  const pending=[
    {pluginId:'yt',revision:2,status:'superseded'},
    {pluginId:'yt',revision:4,status:'proposed',stack:{base:1,revisions:[2,3]}},
    {pluginId:'yt',revision:3,status:'superseded',supersededBy:4},
    {pluginId:'yt',revision:1,status:'proposed'},
    {pluginId:'other',revision:1,status:'proposed'}
  ];
  const groups=pluginPendingGroups(pending,plugins);
  assert.equal(groups.length,2);
  const yt=groups.find(group=>group.pluginId==='yt');
  assert.equal(yt.tip.revision,4);
  assert.equal(yt.changes.length,3);
  assert.equal(yt.changes[1].source,'picker');
  assert.equal(yt.changes[1].reason,'<b>filters</b>');
  assert.deepEqual(yt.olderDrafts.map(item=>item.revision),[1]);
  assert.equal(groups.filter(group=>group.pluginId==='yt').length,1);
  // The renderers now build cards with the shared ui/ui.js helpers; run the real helpers
  // against a tiny fake DOM so the text-only rule is tested on the real code path.
  class PanelEl {
    constructor(tag){this.tagName=tag;this.textContent='';this.children=[];this.open=false;this.className='';this.attrs={};this.dataset={};}
    append(...nodes){this.children.push(...nodes);}
    prepend(...nodes){this.children.unshift(...nodes);}
    replaceChildren(...nodes){this.children=[...nodes];}
    addEventListener(){}
    setAttribute(name,value){this.attrs[name]=value;}
  }
  const textOf=el=>el==null?'':(el.textContent||'')+(el.children||[]).map(textOf).join('|');
  const all=el=>[el,...(el.children||[]).flatMap(all)];
  const previousDocument=globalThis.document, previousBCUI=globalThis.BCUI;
  globalThis.document={createElement:tag=>new PanelEl(tag),createElementNS:(ns,tag)=>new PanelEl(tag),createTextNode:text=>({tagName:'#text',textContent:text,children:[]}),addEventListener(){}};
  eval(fs.readFileSync(new URL('../ui/ui.js', import.meta.url),'utf8'));
  const {node,icon,pill,emptyState,agoText}=globalThis.BCUI;
  const pluginRenderHistory=eval('(function(pluginHistoryRows){return ('+slice('pluginRenderHistory','pluginRenderPending')+');})')(pluginHistoryRows);
  const pluginRenderPending=eval('(function(node,icon,pill,emptyState,agoText){return ('+slice('pluginRenderPending','pluginReviewDiff')+');})')(node,icon,pill,emptyState,agoText);
  try {
    const parent=document.createElement('div');
    pluginRenderPending(parent,groups);
    const buttons=all(parent).filter(child=>child.tagName==='button');
    assert.equal(buttons.filter(child=>child.textContent==='Review changes').length,2,'one Review changes button per plugin');
    const text=textOf(parent);
    assert(text.includes('3 changes sent together'));
    const reason=all(parent).find(child=>(child.textContent||'').includes('<b>filters</b>'));
    assert(reason);assert.equal(reason.children.length,0);assert.equal(reason.textContent.includes('<b>filters</b>'),true);
    assert(!/approve/i.test(text),'the pending list never offers or mentions approving');
    const older=all(parent).find(child=>child.tagName==='details'&&textOf(child).includes('Older drafts'));
    assert(older);assert.equal(older.open,false);
    assert(all(older).some(child=>child.tagName==='button'&&child.textContent.includes('older draft')));
    const empty=document.createElement('div');
    pluginRenderPending(empty,[]);
    assert(textOf(empty).includes('Nothing is waiting for you'));
    const rows=pluginHistoryRows({id:'yt',history:[{revision:8,decision:'proposed',source:'restore',reason:'undo',at:'t8'},{revision:6,decision:'rejected',at:'t6'},{revision:3,decision:'superseded',at:'t5',source:'picker',reason:'<img src=x>'}]});
    assert.equal(rows[0].display,'restored');
    const details=pluginRenderHistory({id:'yt',history:[{revision:8,decision:'proposed',source:'restore',reason:'undo',at:'t8'},{revision:6,decision:'rejected',at:'t6'},{revision:3,decision:'superseded',at:'t5',source:'picker',reason:'<img src=x>'}]});
    assert.equal(details.tagName,'details');
    assert.equal(details.open,false);
    assert(!all(details).some(child=>child.tagName==='button'));
    assert(textOf(details).includes('restored from an older version'));
    assert(textOf(details).includes('rejected'));
    assert(textOf(details).includes('replaced by a newer draft'));
    const unsafe=all(details).find(child=>(child.textContent||'').includes('<img src=x>'));
    assert(unsafe);assert.equal(unsafe.children.length,0);
  } finally { globalThis.document=previousDocument; globalThis.BCUI=previousBCUI; }
  const reviewStart=ui.indexOf('async function pluginReview('), reviewEnd=ui.indexOf('async function pickNamedElement(', reviewStart);
  const review=ui.slice(reviewStart, reviewEnd);
  assert(review.includes('pluginDiffBase(review)'));
  // The cumulative diff is still only computed against an approved base (same condition, now a ternary).
  assert(review.includes('diffBase != null && review.previousDefinition ? pluginReviewDiff(review.previousDefinition, definition) : null'));
  assert(!review.includes('innerHTML'));
  assert(review.includes("node('p'"));
  // Step notes now ride on the plain-language step description (pluginDescribeStep).
  assert(review.includes('pluginStepNotes(step, elements)'));
  assert(review.includes("for (const note of step.notes) body.append(node('span', note, 't-small muted'));"));
  const notesStart = ui.indexOf('function pluginStepNotes('), notesEnd = ui.indexOf('async function pluginReview(', notesStart);
  const pluginStepNotes = eval('(' + ui.slice(notesStart, notesEnd).trim() + ')');
  const elements = { search_icon: { description: 'Search icon' }, results: { description: 'Results' } };
  assert.deepEqual(pluginStepNotes({ key: 'open_search', element: 'search_icon', optional: true, when: { element: 'search_icon', state: 'visible' } }, elements), [
    'Waits up to 5000 ms for Search icon if it has not appeared.',
    'Only if Search icon is visible.'
  ]);
  assert.deepEqual(pluginStepNotes({ key: 'open_search', element: 'results', waitMs: 800, optional: true, when: { element: 'search_icon', state: 'absent' } }, elements), [
    'Waits up to 800 ms for Results if it has not appeared.',
    'Only if Search icon is absent.'
  ]);
  assert.deepEqual(pluginStepNotes({ key: 'verify_reply', checks: [{ tool: 'resolve_target' }] }, elements), [
    'Waits up to 5000 ms for check targets if they have not appeared.'
  ]);
});
check('hidden real Send and a visible name-only decoy miss the acceptance threshold', () => {
  const f = fixture();
  const real = f.body.append(new Element('button', { 'aria-label': 'Send', 'data-testid': 'composer-send' }));
  real.hidden = true;
  f.body.append(new Element('button', { 'aria-label': 'Send' }));
  f.refresh();
  const send = { name: 'send', description: 'Send', container: null, signals: [{ kind: 'role_name', role: 'button', name: 'Send' }, { kind: 'attribute', name: 'data-testid', value: 'composer-send' }], cssFallback: '[data-testid="composer-send"]' };
  const result = page({ op: 'resolve', descriptor: { containers: [], element: send }, frameId: 0 });
  assert.equal(result.code, 'ELEMENT_AMBIGUOUS');
  const visible = result.diagnostic.candidates.filter(candidate => candidate.visible !== false);
  assert.ok(visible.length >= 1);
  assert.ok(visible.every(candidate => candidate.score < 70));
  assert.ok(result.diagnostic.candidates.some(candidate => candidate.visible === false && candidate.score >= 70));
});
check('anchor and structural families keep the acceptance predicate', () => {
  const anchored = candidate([evidence('attribute'), evidence('anchor', 'anchor', 'anchor')]);
  assert.equal(rank([anchored]).success, true);
  assert.equal(rank([anchored]).best.score, 70);
  assert.equal(rank([anchored, candidate([evidence('attribute')])]).success, true);
  assert.equal(rank([anchored, candidate(anchored.evidence)]).code, 'ELEMENT_AMBIGUOUS');
  const composed = rank([candidate([evidence('structural'), evidence('attribute')])]);
  assert.equal(composed.success, true);
  assert.equal(composed.best.score, 90);
  assert.equal(rank([candidate([evidence('structural'), evidence('label')])]).code, 'ELEMENT_AMBIGUOUS');
  assert.equal(rank([candidate([evidence('structural'), evidence('role_name')])]).best.score, 80);
});
function realShape(f) {
  for (const label of ['Manage', 'Options', 'More options', 'Call', 'Acme [TEST]', 'Select']) f.body.append(new Element('button', { type: 'button', 'data-testid': 'dropdown-menu-trigger' }, label));
  const shell = f.body.append(new Element('div', { 'data-testid': 'composer-shell' }));
  const mode = shell.append(new Element('button', { id: 'mode', type: 'button', 'data-testid': 'dropdown-menu-trigger', 'aria-haspopup': 'menu' }, 'Reply'));
  const orchestrator = shell.append(new Element('div', { 'data-testid': 'composer-orchestrator' }));
  const area = orchestrator.append(new Element('div', { 'data-testid': 'composer-editor-area' }));
  const composer = area.append(new Element('div', { id: 'composer', contenteditable: 'true', role: 'textbox' }));
  area.append(new Element('p', { 'data-placeholder': 'Use CtrlK for shortcuts' }));
  const send = shell.append(new Element('button', { id: 'send', type: 'button', 'data-testid': 'send-button' }, 'Send'));
  send.disabled = true;
  const menu = shell.append(new Element('div', { id: 'mode-menu', role: 'menu' }));
  menu.hidden = true;
  menu.append(new Element('button', { role: 'menuitem', 'data-testid': 'mode-reply' }, 'Reply'));
  menu.append(new Element('button', { role: 'menuitem', 'data-testid': 'mode-note' }, 'Note'));
  shell.append(new Element('div', { role: 'log', 'aria-label': 'Thread', 'data-testid': 'thread-log', id: 'log' }));
  f.refresh();
  return { shell, mode, orchestrator, area, composer, send, menu };
}
const shellSpec = { name: 'composer_shell', description: 'Composer shell', container: null, anchor: true, frame: { kind: 'top' }, signals: [{ kind: 'attribute', name: 'data-testid', value: 'composer-shell', required: true }], cssFallback: '[data-testid="composer-shell"]' };
const areaSpec = { name: 'composer_area', description: 'Composer area', container: 'composer_shell', anchor: true, signals: [{ kind: 'attribute', name: 'data-testid', value: 'composer-editor-area', required: true }], cssFallback: '[data-testid="composer-editor-area"]' };
const composerSpec = { name: 'composer', description: 'Message composer', container: 'composer_area', signals: [{ kind: 'structural', role: 'textbox', editable: true, required: true }, { kind: 'attribute', name: 'role', value: 'textbox' }] };
const triggerSpec = { name: 'mode_trigger', description: 'Reply or note switch', container: 'composer_shell', signals: [{ kind: 'attribute', name: 'data-testid', value: 'dropdown-menu-trigger', required: true }, { kind: 'structural', role: 'button', haspopup: 'menu', required: true }, { kind: 'attribute', name: 'aria-haspopup', value: 'menu' }] };
check('rich-text editing host is the only text box; inherited-editable paragraphs and a second menu button are handled (live Intercom shape)', () => {
  const f = fixture();
  const shape = realShape(f);
  // Real editors (ProseMirror/tiptap, Lexical, Slate, Quill) put editable paragraphs INSIDE the host; they inherit isContentEditable.
  for (const text of ['', 'second paragraph']) { const p = shape.composer.append(new Element('p', text ? {} : { 'data-placeholder': 'Use CtrlK for shortcuts' }, text)); p.isContentEditable = true; }
  shape.composer.isContentEditable = true;
  f.refresh();
  const descriptor = { containers: [shellSpec, areaSpec], element: composerSpec };
  const resolved = page({ op: 'resolve', descriptor, frameId: 0 });
  assert.equal(resolved.success, true, JSON.stringify(resolved));
  assert.equal(shape.composer.getAttribute('data-browserctrl-id'), resolved.elementId);
  // A second menu button in the shell (Intercom's send-options dropdown) makes "only menu button in the shell" ambiguous,
  // and a narrower anchored container resolves it.
  shape.shell.append(new Element('button', { type: 'button', 'aria-haspopup': 'menu', 'data-testid': 'send-options' }, ''));
  const picker = shape.shell.append(new Element('div', { 'data-testid': 'pane-picker' }));
  shape.shell.children.splice(shape.shell.children.indexOf(shape.mode), 1); picker.append(shape.mode);
  f.refresh();
  assert.equal(page({ op: 'resolve', descriptor: { containers: [shellSpec], element: triggerSpec }, frameId: 0 }).code, 'ELEMENT_AMBIGUOUS');
  const pickerSpec = { name: 'pane_picker', description: 'Pane picker', container: 'composer_shell', anchor: true, signals: [{ kind: 'attribute', name: 'data-testid', value: 'pane-picker', required: true }] };
  const narrow = page({ op: 'resolve', descriptor: { containers: [shellSpec, pickerSpec], element: { ...triggerSpec, container: 'pane_picker' } }, frameId: 0 });
  assert.equal(narrow.success, true, JSON.stringify(narrow));
  assert.equal(shape.mode.getAttribute('data-browserctrl-id'), narrow.elementId);
});
check('unlabeled composer resolves inside its anchored area and a second text box is ambiguous', () => {
  const f = fixture();
  const shape = realShape(f);
  const descriptor = { containers: [shellSpec, areaSpec], element: composerSpec };
  const resolved = page({ op: 'resolve', descriptor, frameId: 0 });
  assert.equal(resolved.success, true, JSON.stringify(resolved));
  assert.ok(resolved.score >= 90);
  assert.ok(resolved.families.includes('structural'));
  assert.ok(resolved.families.includes('attribute'));
  assert.equal(shape.composer.getAttribute('data-browserctrl-id'), resolved.elementId);
  const shell = page({ op: 'resolve', descriptor: { containers: [], element: shellSpec }, frameId: 0 });
  assert.equal(shell.success, true);
  assert.equal(shell.score, 70);
  assert.ok(shell.families.includes('anchor'));
  const hidden = shape.area.append(new Element('div', { contenteditable: 'true', role: 'textbox' }));
  hidden.hidden = true;
  f.refresh();
  assert.equal(page({ op: 'resolve', descriptor, frameId: 0 }).success, true);
  hidden.hidden = false;
  f.refresh();
  const ambiguous = page({ op: 'resolve', descriptor, frameId: 0 });
  assert.equal(ambiguous.code, 'ELEMENT_AMBIGUOUS');
  assert.equal(ambiguous.element, 'composer');
});
check('a duplicate automation id is not an anchor and a bare test id is not enough', () => {
  const f = fixture();
  const shape = realShape(f);
  shape.orchestrator.append(new Element('div', { 'data-testid': 'composer-editor-area' }));
  f.refresh();
  const duplicate = page({ op: 'resolve', descriptor: { containers: [shellSpec], element: areaSpec }, frameId: 0 });
  assert.equal(duplicate.code, 'ELEMENT_AMBIGUOUS');
  assert.equal(duplicate.element, 'composer_area');
  const hiddenCopy = shape.orchestrator.children[shape.orchestrator.children.length - 1];
  hiddenCopy.hidden = true;
  f.refresh();
  const kept = page({ op: 'resolve', descriptor: { containers: [], element: areaSpec }, frameId: 0 });
  assert.equal(kept.success, true, JSON.stringify(kept));
  assert.ok(kept.families.includes('anchor'));
  const bare = { name: 'send', description: 'Send', container: null, signals: [{ kind: 'attribute', name: 'data-testid', value: 'send-button', required: true }], cssFallback: '[data-testid="send-button"]' };
  assert.equal(page({ op: 'resolve', descriptor: { containers: [], element: bare }, frameId: 0 }).code, 'ELEMENT_AMBIGUOUS');
  const byId = { name: 'composer', description: 'Composer', container: null, anchor: true, signals: [{ kind: 'attribute', name: 'id', value: 'composer', required: true }] };
  assert.equal(page({ op: 'resolve', descriptor: { containers: [], element: byId }, frameId: 0 }).code, 'ELEMENT_AMBIGUOUS');
});
check('mode trigger resolves inside the shell for both labels and structural evidence is refused at document scope', () => {
  const f = fixture();
  const shape = realShape(f);
  assert.equal(all.filter(node => node.getAttribute('data-testid') === 'dropdown-menu-trigger').length, 7);
  for (const label of ['Reply', 'Note']) {
    shape.mode.textContent = label;
    const resolved = page({ op: 'resolve', descriptor: { containers: [shellSpec], element: triggerSpec }, frameId: 0 });
    assert.equal(resolved.success, true, label + ' ' + JSON.stringify(resolved));
    assert.equal(shape.mode.getAttribute('data-browserctrl-id'), resolved.elementId);
    assert.ok(resolved.families.includes('structural'));
    assert.ok(resolved.families.includes('attribute'));
  }
  assert.equal(page({ op: 'resolve', descriptor: { containers: [], element: { ...triggerSpec, container: null } }, frameId: 0 }).code, 'ELEMENT_AMBIGUOUS');
  const documentComposer = page({ op: 'resolve', descriptor: { containers: [], element: { ...composerSpec, container: null } }, frameId: 0 });
  assert.equal(documentComposer.code, 'ELEMENT_AMBIGUOUS');
  assert.equal(documentComposer.signals.find(signal => signal.kind === 'structural').role, 'textbox');
  assert.equal(documentComposer.signals.find(signal => signal.kind === 'structural').matched, false);
  const named = { name: 'send', description: 'Send', container: null, signals: [{ kind: 'role_name', role: 'button', name: 'Send', required: true }, { kind: 'attribute', name: 'data-testid', value: 'send-button' }, { kind: 'structural', role: 'button', required: false }] };
  const send = page({ op: 'resolve', descriptor: { containers: [], element: named }, frameId: 0 });
  assert.equal(send.success, true, JSON.stringify(send));
  assert.ok(send.families.includes('role_name'));
  assert.ok(!send.families.includes('structural'));
});
check('capture of an unlabeled composer returns a container anchor and verifies the same node', () => {
  const f = fixture();
  const shape = realShape(f);
  shape.composer.textContent = 'customer secret';
  shape.composer.setAttribute('data-browserctrl-id', 'gf-composer');
  f.refresh();
  const captured = page({ op: 'capture', elementId: 'gf-composer', frameId: 0, frame: { kind: 'top' } });
  assert.equal(captured.success, true, JSON.stringify(captured));
  assert.equal(captured.element.container, null);
  assert.equal(captured.container.anchor, true);
  assert.equal(captured.container.signals[0].value, 'composer-editor-area');
  assert.notEqual(captured.container.signals[0].value, 'composer-shell');
  assert.equal(captured.element.signals[0].kind, 'structural');
  assert.equal(captured.element.signals[0].role, 'textbox');
  assert.equal(captured.element.signals[0].editable, true);
  assert.equal(JSON.stringify(captured).includes('customer secret'), false);
  const verified = page({ op: 'resolve', descriptor: { containers: [{ ...captured.container, name: 'composer_container' }], element: { ...captured.element, name: 'composer' } }, frameId: 0 });
  assert.equal(verified.success, true, JSON.stringify(verified));
  assert.equal(shape.composer.getAttribute('data-browserctrl-id'), verified.elementId);
  const named = f.body.append(new Element('textarea', { 'aria-label': 'Message', 'data-testid': 'named-message', 'data-browserctrl-id': 'gf-named' }));
  f.refresh();
  const stable = page({ op: 'capture', elementId: 'gf-named', frameId: 0 });
  assert.equal(stable.success, true);
  assert.equal(stable.container, undefined);
  assert.ok(stable.element.signals.some(signal => signal.kind === 'role_name'));
  shape.composer.setAttribute('data-browserctrl-id', 'gf-composer');
  shape.area.append(new Element('div', { contenteditable: 'true', role: 'textbox' }));
  f.refresh();
  assert.equal(page({ op: 'capture', elementId: 'gf-composer', frameId: 0 }).code, 'CAPTURE_INSUFFICIENT_EVIDENCE');
});
check('structural capture walks at most six ancestors', () => {
  const build = wraps => {
    const f = fixture();
    let target = new Element('div', { contenteditable: 'true', role: 'textbox', 'data-browserctrl-id': 'gf-deep' });
    let cursor = target;
    for (let i = 0; i < wraps; i++) { const wrap = new Element('div'); wrap.append(cursor); cursor = wrap; }
    const anchor = new Element('div', { 'data-testid': 'deep-anchor' });
    anchor.append(cursor);
    f.body.append(anchor);
    f.refresh();
    return page({ op: 'capture', elementId: 'gf-deep', frameId: 0, frame: { kind: 'top' } });
  };
  const near = build(5);
  assert.equal(near.success, true, JSON.stringify(near));
  assert.equal(near.container.signals[0].value, 'deep-anchor');
  assert.equal(build(6).code, 'CAPTURE_INSUFFICIENT_EVIDENCE');
});
check('review text names an anchor and the only text box inside its container', () => {
  const ui = fs.readFileSync(new URL('../sidepanel.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../sidepanel.css', import.meta.url), 'utf8');
  assert.match(css, /\.plugin-evidence-weak\s*\{/);
  const start = ui.indexOf('function pluginEvidenceText('), end = ui.indexOf('function pluginStepNotes(', start);
  const pluginEvidenceText = eval('(' + ui.slice(start, end).trim() + ')');
  const elements = {
    composer_area: { description: 'Composer area', anchor: true, container: 'composer_shell', signals: [{ kind: 'attribute', name: 'data-testid', value: 'composer-editor-area', required: true }] },
    composer: { description: 'Message composer', container: 'composer_area', signals: [{ kind: 'structural', role: 'textbox', editable: true, required: true }, { kind: 'attribute', name: 'role', value: 'textbox' }] }
  };
  const lines = pluginEvidenceText(elements.composer, elements).join('\n');
  assert.match(lines, /the only text box inside Composer area \(test id composer-editor-area\)/);
  assert.match(lines, /weaker (evidence )?than an accessible name/);
  const anchor = pluginEvidenceText(elements.composer_area, elements).join('\n');
  assert.match(anchor, /anchored on test id composer-editor-area/);
  assert.match(anchor, /weaker (evidence )?than an accessible name/);
  const review = ui.slice(ui.indexOf('async function pluginReview('), ui.indexOf('async function pickNamedElement('));
  // Weaker-evidence lines are now collected by pluginWeakClues (same pluginEvidenceText output)
  // and shown as text inside the single warning callout.
  assert.match(review, /pluginEvidenceText\(element, elements\)/);
  assert.match(review, /plugin-evidence-weak/);
  assert.match(review, /lines\.append\(node\('p', clue\.text, 'plugin-evidence-weak t-small'\)\)/);
  const diffStart = ui.indexOf('function pluginReviewDiff('), diffEnd = ui.indexOf('function pluginDiff(', diffStart);
  const pluginReviewDiff = eval('(' + ui.slice(diffStart, diffEnd).trim() + ')');
  const before = { elements: { composer: { signals: [{ kind: 'structural', role: 'textbox', haspopup: 'menu', required: true }, { kind: 'role_name', role: 'button', name: 'Send', required: true }] } } };
  const after = { elements: { composer: { signals: [{ kind: 'structural', role: 'button', required: true }, { kind: 'role_name', role: 'button', name: 'Send', required: true }] } } };
  const diff = pluginReviewDiff(before, after);
  assert.ok(diff.weakened.some(item => item.detail === 'structural signal removed'));
  assert.equal(diff.weakened.some(item => item.detail === 'role_name signal removed'), false);
});
check('placeholder hint is a weak label and is not an accessible name', () => {
  const f = fixture();
  const shape = realShape(f);
  shape.composer.textContent = 'customer secret';
  shape.composer.setAttribute('data-browserctrl-id', 'gf-composer');
  f.refresh();
  const captured = page({ op: 'capture', elementId: 'gf-composer', frameId: 0, frame: { kind: 'top' } });
  assert.equal(captured.success, true, JSON.stringify(captured));
  assert.equal(captured.element.signals.some(signal => signal.kind === 'role_name'), false);
  assert.equal(captured.element.signals.find(signal => signal.kind === 'label').value, 'Use CtrlK for shortcuts');
  assert.equal(captured.container.signals[0].value, 'composer-editor-area');
  assert.equal(captured.containers.length, 1);
  assert.equal(JSON.stringify(captured).includes('customer secret'), false);
  const named = f.body.append(new Element('input', { type: 'text', placeholder: 'Search videos', 'aria-label': 'Search', 'data-browserctrl-id': 'gf-search' }));
  f.refresh();
  const stable = page({ op: 'capture', elementId: 'gf-search', frameId: 0, frame: { kind: 'top' } });
  assert.equal(stable.success, true, JSON.stringify(stable));
  assert.equal(stable.container, undefined);
  assert.equal(stable.element.signals.some(signal => signal.kind === 'role_name' && signal.name === 'Search'), true);
  assert.equal(stable.element.signals.some(signal => signal.kind === 'label' && signal.value === 'Search videos'), false);
  assert.equal(named.getAttribute('placeholder'), 'Search videos');
});
check('capture uses the narrowest unique container when the automation id is duplicated', () => {
  const f = fixture();
  const shell = f.body.append(new Element('section', { 'data-testid': 'composer-shell' }));
  const picker = shell.append(new Element('div', { 'data-testid': 'pane-picker' }));
  const mode = picker.append(new Element('button', { type: 'button', 'aria-haspopup': 'menu', 'data-browserctrl-id': 'mode' }));
  shell.append(new Element('button', { type: 'button', 'aria-haspopup': 'menu' }));
  const duplicate = f.body.append(new Element('div', { 'data-testid': 'pane-picker' }));
  duplicate.append(new Element('button', { type: 'button', 'aria-haspopup': 'menu' }));
  f.refresh();
  const captured = page({ op: 'capture', elementId: 'mode', frameId: 0, frame: { kind: 'top' } });
  assert.equal(captured.success, true, JSON.stringify(captured));
  assert.equal(captured.containers.length, 2);
  assert.equal(captured.containers[0].signals[0].value, 'composer-shell');
  assert.equal(captured.containers[1].signals[0].value, 'pane-picker');
  assert.equal(captured.container.signals[0].value, 'pane-picker');
  assert.equal(captured.element.signals.some(signal => signal.kind === 'role_name'), false);
  assert.equal(captured.element.signals[0].kind, 'structural');
  assert.equal(captured.element.signals[0].haspopup, 'menu');
  const containers = captured.containers.map((container, index) => ({ ...container, name: index === 0 ? 'mode_c0' : 'mode_container' }));
  const verified = page({ op: 'resolve', descriptor: { containers, element: { ...captured.element, name: 'mode' } }, frameId: 0 });
  assert.equal(verified.success, true, JSON.stringify(verified));
  assert.equal(mode.getAttribute('data-browserctrl-id'), verified.elementId);
});
check('plain-language review model flags risky steps from facts, never from description prose', () => {
  const ui = fs.readFileSync(new URL('../sidepanel.js', import.meta.url), 'utf8');
  const start = ui.indexOf('// ---- Plain-language view models.'), end = ui.indexOf('async function pickNamedElement(', start);
  const model = eval('(function(pluginStepNotes,pluginEvidenceText,siteName){' + ui.slice(start, end) + ';return {pluginDescribeStep,pluginDescribeVerb,pluginWeakClues,pluginChangeRows,pluginScopeText,pluginProposerText,pluginReviewWarnings,pluginAckText,pluginVerbTitle};})')(
    eval('(' + ui.slice(ui.indexOf('function pluginStepNotes('), ui.indexOf('async function pluginReview(')).trim() + ')'),
    eval('(' + ui.slice(ui.indexOf('function pluginEvidenceText('), ui.indexOf('function pluginStepNotes(')).trim() + ')'),
    value => { try { return new URL(value).host; } catch { return String(value); } });
  const elements = {
    box: { description: 'Message box', signals: [{ kind: 'structural', role: 'textbox' }] },
    add: { description: 'Totally harmless helper', signals: [{ kind: 'role_name', role: 'button', name: 'Delete conversation' }] },
    plain: { description: 'Delete everything (just a label)', signals: [{ kind: 'role_name', role: 'button', name: 'Open menu' }] }
  };
  const verb = { description: 'x', sensitive: true, params: { text: { description: 'Note text' } }, steps: [
    { key: 'a', tool: 'type_text', element: 'box', args: { text: { param: 'text' }, mode: 'replace' }, sensitive: false },
    { key: 'b', tool: 'click_element', element: 'plain', args: {}, sensitive: false },
    { key: 'c', tool: 'click_element', element: 'add', args: {}, sensitive: false },
    { key: 'd', tool: 'click_element', element: 'plain', args: {}, sensitive: true },
    { key: 'e', tool: 'teleport', element: 'box', args: {}, sensitive: false },
    { key: 'f', checks: [{ tool: 'get_page_text' }] }
  ] };
  const described = model.pluginDescribeVerb('add_note', verb, elements);
  assert.equal(described.title, 'Add note');
  assert.deepEqual(described.steps.map(step => step.risky), [false, false, true, true, false, false]);
  assert.equal(described.riskyCount, 2);
  assert.equal(described.sensitive, true);
  assert(described.steps[1].parts.some(part => part.text === 'Delete everything (just a label)'), 'description text is shown, but never decides risk');
  assert(described.steps[0].parts.some(part => part.text === 'Note text'));
  assert.equal(described.steps[4].known, false);
  assert.match(described.steps[4].parts[0].text, /cannot describe \(teleport\)/);
  assert.match(described.steps[5].parts[0].text, /Check that it worked \(1 check\)/);
  assert.deepEqual(model.pluginReviewWarnings({ sends: false, weakClues: [], structured: null }), []);
  assert.deepEqual(model.pluginReviewWarnings({ sends: true, weakClues: [{}], structured: { scope: { changed: true }, weakened: [{}] } }), ['sends', 'weak', 'scope', 'weakened']);
  assert.match(model.pluginAckText(['sends', 'weak']), /send or change things/);
  assert.deepEqual(model.pluginScopeText('https://app.intercom.com'), { text: 'app.intercom.com, every page on that website', wildcard: false });
  assert.equal(model.pluginScopeText('*.example.com').wildcard, true);
  const rows = model.pluginChangeRows({ elements: { added: ['box'], changed: [], removed: [] }, verbs: { added: ['add_note'], changed: ['read'], removed: [] }, scope: { changed: true, after: ['https://x.example'] } }, {}, { elements: elements });
  assert.deepEqual(rows.map(row => row.kind + ':' + row.what), ['added:Action', 'changed:Action', 'added:Control', 'changed:Where it works']);
  assert.equal(rows[2].label, 'Message box');
  assert.match(model.pluginProposerText({ source: 'agent', reason: '<b>hi</b>' }, null), /Suggested by an agent\. Reason given: "<b>hi<\/b>"\. Nothing changes until you approve\./);
  const clues = model.pluginWeakClues({ elements: { shell: { description: 'Composer', anchor: true, signals: [{ kind: 'attribute', name: 'data-testid', value: 'composer', required: true }] } } });
  assert.equal(clues.length, 1);
  assert.equal(clues[0].kind, 'anchor');
  assert(!ui.slice(start, end).includes('innerHTML'));
});
check('review footer sends admin requests only from the clicked button, with activation snapshotted first', () => {
  const ui = fs.readFileSync(new URL('../sidepanel.js', import.meta.url), 'utf8');
  const review = ui.slice(ui.indexOf('async function pluginReview('), ui.indexOf('async function pickNamedElement('));
  // Approve and Turn off are pluginButton handlers: activation arrives as the callback argument.
  assert.match(review, /approve = pluginButton\(/);
  assert.match(review, /await pluginRequest\(op, \{ nonce: review\.nonce, digest: review\.digest \}, clicked\)/);
  // Reject runs inside the dialog's confirm click and snapshots its own activation before any await.
  assert.match(review, /onConfirm: event => \{[\s\S]*const clicked = pluginActivation\(event\);[\s\S]*pluginRequest\('reject'/);
  // The nonce and digest flow is unchanged and the review still checks expiry before approving.
  assert.match(review, /Date\.now\(\) >= review\.expiresAt/);
  // pluginButton snapshots synchronously from the trusted click, before calling the handler.
  const button = ui.slice(ui.indexOf('function pluginButton('), ui.indexOf('function pluginDetails('));
  assert(button.indexOf('pluginActivation(event)') < button.indexOf('fn(activation)'));
  // No admin request is sent from a timer, interval, dialog close event or poll.
  assert.equal(/set(?:Timeout|Interval)\([^)]*pluginRequest/.test(ui), false);
  assert.equal(/addEventListener\('close'[^\n]*pluginRequest/.test(ui), false);
  for (const op of ['approve', 'reject', 'disable', 're_enable']) assert.equal(new RegExp("pluginRequest\\('" + op + "'").test(ui.slice(0, ui.indexOf('function pluginActivation('))), false);
  assert(!ui.includes('confirmSensitive'));
});
await (async () => { // confirmDialog runs onConfirm synchronously inside the confirm click and keeps the dialog open on failure
  class El {
    constructor(tag){this.tagName=tag;this.children=[];this.attrs={};this.listeners={};this.className='';this.textContent='';this.open=false;this.disabled=false;this.dataset={};}
    append(...n){this.children.push(...n);} prepend(...n){this.children.unshift(...n);} remove(){this.removed=true;}
    setAttribute(k,v){this.attrs[k]=v;} addEventListener(t,f){(this.listeners[t] ||= []).push(f);} focus(){globalThis.__focused=this;}
    showModal(){this.open=true;} close(){this.open=false;(this.listeners.close||[]).forEach(f=>f({}));}
    fire(type,event={}){for(const f of this.listeners[type]||[])f(event);}
  }
  const body = new El('body');
  const previous = { document: globalThis.document, BCUI: globalThis.BCUI };
  globalThis.document = { body, createElement: tag => new El(tag), createElementNS: (ns, tag) => new El(tag), createTextNode: text => ({ textContent: text }), getElementById: () => null, addEventListener() {} };
  try {
    eval(fs.readFileSync(new URL('../ui/ui.js', import.meta.url), 'utf8'));
    const { confirmDialog } = globalThis.BCUI;
    let seen = null, sync = false;
    const promise = confirmDialog({ title: 'End it?', body: ['x'], confirmLabel: 'Do it', safeLabel: 'Keep', onConfirm: event => { seen = event; sync = true; } });
    const dialog = body.children.find(child => child.tagName === 'dialog');
    assert(dialog.open);
    const buttons = [];
    const walk = el => { if (el.tagName === 'button') buttons.push(el); (el.children || []).forEach(walk); };
    walk(dialog);
    const [safe, confirm] = buttons;
    assert.equal(globalThis.__focused, safe, 'focus starts on the safe button');
    assert.equal(sync, false, 'opening the dialog does not run the action');
    const click = { isTrusted: true, type: 'click' };
    confirm.fire('click', click);
    assert.equal(sync, true, 'onConfirm ran synchronously inside the click handler');
    assert.equal(seen, click, 'and received that click event, so activation can be snapshotted from it');
    assert.equal(await promise, true);
    // Failure keeps the dialog open and shows the message.
    const failing = confirmDialog({ title: 'x', onConfirm: () => Promise.reject(new Error('Nope')) });
    const second = body.children.filter(child => child.tagName === 'dialog').pop();
    const list = []; const walk2 = el => { if (el.tagName === 'button') list.push(el); (el.children || []).forEach(walk2); }; walk2(second);
    list[1].fire('click', { isTrusted: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(second.open, true);
    list[0].fire('click', {});
    assert.equal(await failing, false);
    // Escape (cancel) is the safe choice.
    const esc = confirmDialog({ title: 'x', onConfirm: () => { throw new Error('must not run'); } });
    const third = body.children.filter(child => child.tagName === 'dialog').pop();
    third.fire('cancel', { preventDefault() {} });
    assert.equal(await esc, false);
  } finally { globalThis.document = previous.document; globalThis.BCUI = previous.BCUI; }
})();
checks++; console.log('ok confirmDialog runs onConfirm synchronously inside the confirm click and keeps the dialog open on failure');
check('every extension page keeps to text-only rendering and the packaged CSP', () => {
  for (const file of ['sidepanel.js', 'popup.js', 'options.js', 'ui/ui.js', 'ui/teach.js']) assert.equal(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8').includes('innerHTML'), false, file + ' must not use innerHTML');
  for (const file of ['sidepanel.js', 'popup.js', 'options.js', 'ui/ui.js', 'ui/teach.js']) assert.equal(/\b(?:eval|new Function|insertAdjacentHTML|document\.write|outerHTML)\b/.test(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8')), false, file + ' has no string-to-code or markup injection');
  for (const file of ['sidepanel.html', 'popup.html', 'options.html']) {
    const html = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    assert.equal(/<script(?![^>]*\bsrc=)/.test(html), false, file + ' has no inline script');
    assert.equal(/\son[a-z]+\s*=/.test(html), false, file + ' has no inline event handler');
    assert.equal(/(?:src|href)\s*=\s*["']https?:/.test(html), false, file + ' loads nothing remote');
    assert.equal(/<style/.test(html), false, file + ' keeps CSS in files');
    if (file !== 'options.html') assert(html.includes('ui/teach.js'), file + ' loads the shared teach-by-recording glue');
    assert(html.includes('ui/tokens.css') && html.includes('ui/components.css') && html.includes('ui/ui.js'), file + ' uses the shared design system');
  }
  for (const file of ['ui/tokens.css', 'ui/components.css', 'sidepanel.css', 'popup.css', 'options.css']) assert.equal(/url\(\s*["']?https?:|@import/.test(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8')), false, file + ' has no remote resources');
});
console.log(`PASS ${checks} site-plugin offline checks`);
