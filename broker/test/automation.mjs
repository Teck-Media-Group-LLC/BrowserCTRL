import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AutomationRunner, validateAutomation, exportAutomation, importAutomation } from '../src/automation.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'browserctrl-automation-test-'));
const copy=value=>JSON.parse(JSON.stringify(value));
const check=(text)=>({tool:'get_page_text',target:'entry',args:{selector:'#status'},path:'text',op:'equals',value:text});
const flow={flowFormat:1,executionMode:'automation-v1',name:'test-workflow',bindings:{entry:{url:'https://example.com/record/{{record}}'}},
 guards:[{...check('account-7'),args:{selector:'#identity'}}],
 steps:[{key:'save-state',label:'Save state',tool:'click_element',target:'entry',args:{query:'Save'},after:[check('saved')]}]};
let count=0;
function test(name,fn){return Promise.resolve().then(fn).then(()=>{count++;console.log(`ok ${name}`);});}
function setup(def=flow){
 let state='draft',identity='account-7',viewerChecked=false,actualUrl='https://example.com/record/7',navigationUrl=null,calls=[],throwAfter=false,executeHook=null,resolveHook=null,staleTarget=false,postRedirect=true;
 const opts={dir:fs.mkdtempSync(path.join(root,'runs-')),store:{async get(){return{flow:copy(def)};}},openSession:()=>({sessionId:'test'}),closeSession:()=>{},
 execute:async(session,tool,args)=>{calls.push({tool,args});if(executeHook)await executeHook(tool,args);
   if(tool==='get_page_snapshot')return{success:true,_pageContext:{url:actualUrl}};
   if(tool==='get_page_text')return{success:true,text:args.selector==='#identity'?identity:state};
   if(tool==='read_field_value')return{success:true,value:args.id==='topic-viewer'&&viewerChecked?'Viewer':'',checked:args.id==='topic-viewer'?viewerChecked:false};
   if(tool==='find_elements'){
     if(args.query==='Viewer')return{success:true,elements:[
       {id:'reason-viewer',tag:'button',role:'button',label:'Viewer',visible:true},
       {id:'topic-viewer',tag:'input',role:'checkbox',label:'Viewer',visible:true,checked:viewerChecked}
     ]};
     return{success:true,elements:[{id:'observed-id',tag:'button',label:'Save',visible:true},{id:'observed-id',tag:'button',label:'Save',visible:true}]};
   }
   if(tool==='resolve_target'){
     if(resolveHook)return resolveHook(args,state);
     return{success:true,unique:true,id:'scoped-save',element:{tag:'button',role:'button',name:'Save'},evidence:{containerCount:1,matchCount:1,fresh:true}};
   }
   if(tool==='activate_tab')return{success:true};
   if(tool==='navigate_and_wait'){actualUrl=navigationUrl || args.url;return{success:true,finalUrl:actualUrl};}
   if(staleTarget&&tool==='click_element'&&args.id==='scoped-save')return{success:false,code:'STALE_ELEMENT',error:'The resolved SPA control was replaced before dispatch.'};
   if(args.query==='Post and close'){state='closed';if(postRedirect)actualUrl='https://example.com/record/next';}
   else state=args.query==='Open editor'?'ready':args.query==='Retry editor'?'draft':'saved';
   if(throwAfter)throw Error('connection lost after dispatch');return{success:true};
 }};
 const runner=new AutomationRunner(opts);
 return{runner,opts,calls,setUrl:v=>actualUrl=v,setState:v=>state=v,setIdentity:v=>identity=v,setViewerChecked:v=>viewerChecked=v,setNavigationUrl:v=>navigationUrl=v,setThrow:v=>throwAfter=v,setHook:v=>executeHook=v,setResolve:v=>resolveHook=v,setStaleTarget:v=>staleTarget=v,setPostRedirect:v=>postRedirect=v};
}
async function preview(env){return(await env.runner.op('preview',{name:flow.name,params:{record:'7'},tabs:{entry:42}})).run;}
async function start(env,run){await env.runner.op('start',{runId:run.runId,digest:run.digest,authorize:true});await done(env,run);return env.runner.get(run.runId);}
async function done(env,run){for(let i=0;i<1000&&env.runner.active.has(run.runId);i++)await new Promise(r=>setTimeout(r,10));assert(!env.runner.active.has(run.runId),'run should settle');}
function recoverableFlow(recovery={key:'open-editor',label:'Open editor',tool:'click_element',target:'entry',args:{query:'Open editor'},before:[check('draft')],after:[check('ready')]}){
 const f=copy(flow);f.steps[0].before=[check('ready')];f.steps[0].recoveries=[recovery];return f;
}
function returningFlow(){
 const f=copy(flow);f.steps=[{key:'post-and-close',label:'Post and close',tool:'click_element',target:'entry',args:{query:'Post and close'},returnToBinding:true,after:[check('closed')]}];return f;
}
const scopedSaveTarget={container:{selector:'#record',contains:['account-7']},element:{tag:'button',label:'Save',attributes:{'data-test':'save'}}};
function resolvedFlow(preflight=false){
 const f=copy(flow);f.flowFormat=2;f.steps[0].args={};f.steps[0].resolve={target:copy(scopedSaveTarget),...(preflight?{preflight:true}:{})};return f;
}
function dialogResolvedFlow(preflight=false){
 const f=copy(flow);f.flowFormat=2;f.steps=[
   {key:'open-editor',label:'Open editor',tool:'click_element',target:'entry',args:{query:'Open editor'},after:[check('ready')]},
   {key:'choose-dialog-value',label:'Choose dialog value',tool:'click_element',target:'entry',args:{},resolve:{target:copy(scopedSaveTarget),...(preflight?{preflight:true}:{})},after:[check('saved')]}
 ];return f;
}
await test('agent-guided definitions cannot execute',()=>assert.throws(()=>validateAutomation({...flow,executionMode:'agent-guided'})));
await test('portable definition rejects runtime IDs and approval injection',()=>{
 for(const key of ['id','tabId','confirmSensitive','frameId']){const f=copy(flow);f.steps[0].args[key]=true;assert.throws(()=>validateAutomation(f));}
 const f=copy(flow);f.steps[0].tool='eval';assert.throws(()=>validateAutomation(f));
});
await test('resolved targets accept only exact stable attributes',()=>{
 const valid=resolvedFlow();assert.doesNotThrow(()=>validateAutomation(valid));
 const legacy=copy(valid);legacy.flowFormat=1;assert.throws(()=>validateAutomation(legacy));
 const dynamic=copy(valid);dynamic.steps[0].resolve.target.element.attributes={class:'button primary'};
 assert.throws(()=>validateAutomation(dynamic));
});
await test('export integrity and private run data isolation',()=>{
 const bundle=exportAutomation(flow);assert.deepEqual(importAutomation(bundle),flow);assert(!JSON.stringify(bundle).includes('tabId'));
 bundle.definition.steps[0].label='tampered';assert.throws(()=>importAutomation(bundle));
});
await test('preview never touches browser; authorization binds exact digest',async()=>{
  const env=setup(),run=await preview(env);assert.equal(env.calls.length,0);
  assert.equal(run.steps[0].args.query,'Save');assert.deepEqual(run.steps[0].after,[check('saved')]);
  run.steps[0].args.query='Injected action';run.bindings.entry.url='https://example.com/record/other';
  assert.equal(env.runner.get(run.runId).flow.steps[0].args.query,'Save');assert.equal(env.runner.get(run.runId).bindings.entry.url,'https://example.com/record/7');
  await assert.rejects(()=>env.runner.op('start',{runId:run.runId,digest:run.digest}));
 await assert.rejects(()=>env.runner.op('start',{runId:run.runId,digest:'wrong',authorize:true}));
 assert.equal(env.calls.length,0);
});
await test('local after-check and durable completion',async()=>{
 const env=setup(),run=await preview(env),result=await start(env,run);assert.equal(result.state,'completed');
 assert.equal(env.calls.filter(c=>c.tool==='click_element').length,1);
 const loaded=new AutomationRunner(env.opts);assert.equal(loaded.get(run.runId).state,'completed');
});
await test('grounded static targets preflight read-only and resolve again just before their write',async()=>{
 const env=setup(resolvedFlow(true)),run=await preview(env),result=await start(env,run);assert.equal(result.state,'completed');
 const resolved=env.calls.filter(c=>c.tool==='resolve_target');assert.equal(resolved.length,2);
 const click=env.calls.findIndex(c=>c.tool==='click_element');assert(env.calls.findIndex(c=>c.tool==='resolve_target')<click);
 assert.equal(env.calls[click].args.id,'scoped-save');assert.equal(env.calls[click].args.query,undefined);
 assert.equal(result.events.filter(e=>e.status==='target-preflight').length,1);
 assert(result.timing.setupMs>=0&&result.timing.runnerMs>=result.timing.setupMs);
});
await test('absent or hidden resolved controls block before business writes with scoped diagnostics',async()=>{
 const env=setup(resolvedFlow(true)),run=await preview(env);
 env.setResolve(()=>({success:false,code:'TARGET_NOT_FOUND',error:'No visible matching element inside the resolved container.',diagnostic:{requested:{container:{selector:'#record'},element:{tag:'button',label:'Save'}},containerCount:1,matchCount:0,candidates:[{tag:'button',label:'Save',visible:false,disabled:false,attributes:{'data-test':'save'}}]}}));
 const result=await start(env,run);assert.equal(result.state,'blocked');assert.equal(result.error.startsWith('TARGET_NOT_FOUND:'),true);
 assert.deepEqual(result.handoff.targetDiagnostic.candidates,[{tag:'button',label:'Save',visible:false,disabled:false,attributes:{'data-test':'save'}}]);
 assert(!env.calls.some(c=>c.tool==='click_element'));
});
await test('dialog targets are not preflight-required and are resolved only after the opener',async()=>{
 const env=setup(dialogResolvedFlow(false)),run=await preview(env);
 env.setResolve((_args,state)=>state==='ready'
   ? {success:true,unique:true,id:'scoped-save',evidence:{containerCount:1,matchCount:1,fresh:true}}
   : {success:false,code:'TARGET_NOT_FOUND',error:'Dialog is not open.'});
 const result=await start(env,run);assert.equal(result.state,'completed');
 const open=env.calls.findIndex(c=>c.tool==='click_element'&&c.args.query==='Open editor');
 const resolve=env.calls.findIndex(c=>c.tool==='resolve_target');assert(resolve>open);
});
await test('declaring a future dialog control as preflight blocks without opening it',async()=>{
 const env=setup(dialogResolvedFlow(true)),run=await preview(env);
 env.setResolve(()=>({success:false,code:'TARGET_NOT_FOUND',error:'Dialog is not open.',diagnostic:{containerCount:0,matchCount:0}}));
 const result=await start(env,run);assert.equal(result.state,'blocked');
 assert(!env.calls.some(c=>c.tool==='click_element'));
});
await test('ambiguous resolved targets hand off only compact scoped candidates',async()=>{
 const env=setup(resolvedFlow()),run=await preview(env);
 env.setResolve(()=>({success:false,code:'AMBIGUOUS_TARGET',error:'Expected one matching element inside the resolved container.',diagnostic:{containerCount:1,matchCount:2,candidates:[{tag:'button',label:'Save',visible:true},{tag:'button',label:'Save',visible:true}]}}));
 const result=await start(env,run);assert.equal(result.state,'blocked');
 assert.equal(result.handoff.targetDiagnostic.matchCount,2);assert.equal(result.handoff.targetDiagnostic.candidates.length,2);
 assert(!('id' in result.handoff.targetDiagnostic.candidates[0]));assert(!env.calls.some(c=>c.tool==='click_element'));
});
await test('a SPA target replaced after just-in-time resolution is uncertain and is never retried',async()=>{
 const env=setup(resolvedFlow()),run=await preview(env);env.setStaleTarget(true);
 let result=await start(env,run);assert.equal(result.state,'needs_review');assert.equal(result.pending,'save-state');
 env.setStaleTarget(false);result=await start(env,run);assert.equal(result.state,'needs_review');
 assert.equal(env.calls.filter(c=>c.tool==='click_element').length,1);
});
await test('a pending preflight-target action reconciles before any old control is rediscovered',async()=>{
 const env=setup(resolvedFlow(true)),run=await preview(env);
 env.setResolve((_args,state)=>state === 'saved'
   ? {success:false,code:'TARGET_NOT_FOUND',error:'The opener is now hidden by its completed state.'}
   : {success:true,unique:true,id:'scoped-save',evidence:{containerCount:1,matchCount:1,fresh:true}});
 env.setThrow(true);let result=await start(env,run);assert.equal(result.state,'needs_review');assert.equal(result.pending,'save-state');
 env.setThrow(false);result=await start(env,run);assert.equal(result.state,'completed');
 assert.equal(env.calls.filter(c=>c.tool==='click_element').length,1);
});
await test('account URL mismatch blocks before mutation',async()=>{
  const env=setup(),run=await preview(env);env.setUrl('https://example.com/record/8');assert.equal((await start(env,run)).state,'blocked');assert(!env.calls.some(c=>c.tool==='click_element'));
});
await test('query and fragment URL changes block before mutation',async()=>{
 for(const changedUrl of ['https://example.com/record/7?other-account=8','https://example.com/record/7#other-account']){
   const env=setup(),run=await preview(env);env.setUrl(changedUrl);assert.equal((await start(env,run)).state,'blocked');assert(!env.calls.some(c=>c.tool==='click_element'));
 }
});
await test('Protected account stop condition blocks all actions',async()=>{
 const f=copy(flow);f.stopIf=[{message:'Legitimate account',all:[check('Active Protected')]}];
 const env=setup(f);env.setState('Active Protected');const result=await start(env,await preview(env));assert.equal(result.state,'blocked');assert.match(result.error,/ELIGIBILITY_STOP/);assert(!env.calls.some(c=>c.tool==='click_element'));
});
await test('already satisfied step is skipped',async()=>{
 const f=copy(flow);f.steps[0].skipIf=[check('saved')];const env=setup(f);env.setState('saved');assert.equal((await start(env,await preview(env))).state,'completed');assert(!env.calls.some(c=>c.tool==='click_element'));
});
await test('portable field-value checks use semantic queries and can skip a checked option',async()=>{
 const f=copy(flow);f.steps[0].skipIf=[{tool:'read_field_value',target:'entry',args:{query:'Viewer'},choose:{role:'checkbox',label:'Viewer'},path:'checked',op:'equals',value:true}];
 const env=setup(f);env.setViewerChecked(true);assert.equal((await start(env,await preview(env))).state,'completed');assert(!env.calls.some(c=>c.tool==='click_element'));
 const read=env.calls.find(c=>c.tool==='read_field_value');assert.equal(read.args.id,'topic-viewer');assert.equal(read.args.query,undefined);
 const invalid=copy(f);invalid.steps[0].skipIf[0].args={id:'stale-id'};assert.throws(()=>validateAutomation(invalid));
 invalid.steps[0].skipIf[0].args={query:'Viewer'};invalid.steps[0].skipIf[0].tool='get_page_text';assert.throws(()=>validateAutomation(invalid));
});
await test('string excludes gates reject non-string values and block matching preconditions',async()=>{
 const f=copy(flow);f.steps[0].before=[{...check('draft'),op:'excludes',value:'denial note'}];
 const allowed=setup(f);assert.equal((await start(allowed,await preview(allowed))).state,'completed');
 const stopped=setup(f);stopped.setState('already has denial note');assert.equal((await start(stopped,await preview(stopped))).state,'blocked');assert(!stopped.calls.some(c=>c.tool==='click_element'));
 const invalid=copy(f);invalid.steps[0].before[0].value=true;assert.throws(()=>validateAutomation(invalid));
});
await test('returnToBinding returns to the exact previewed URL before post-action checks',async()=>{
 const env=setup(returningFlow()),run=await preview(env),result=await start(env,run);assert.equal(result.state,'completed');
 const post=env.calls.findIndex(c=>c.tool==='click_element'&&c.args.query==='Post and close');
 const returned=env.calls.findIndex(c=>c.tool==='navigate_and_wait');
 assert(post>=0&&returned>post,'return navigation follows the dispatched action');
 assert.equal(env.calls[returned].args.url,'https://example.com/record/7');
 assert.equal(env.calls[returned].args.tabId,42);assert.equal(env.calls[returned].args.requireNavigation,true);
 const between=env.calls.slice(post+1,returned);
 assert.equal(between.filter(c=>c.tool==='get_page_snapshot').length,1,'return is authorized only after observing the redirect');
 assert(!between.some(c=>c.tool==='get_page_text'),'next conversation is never read before the approved return');
});
await test('returnToBinding does not reload an original URL while the postcondition settles',async()=>{
 const env=setup(returningFlow()),run=await preview(env);env.setPostRedirect(false);
 assert.equal((await start(env,run)).state,'completed');assert.equal(env.calls.filter(c=>c.tool==='navigate_and_wait').length,0);
});
await test('returnToBinding leaves an exact-url mismatch pending without replaying the action',async()=>{
 const env=setup(returningFlow()),run=await preview(env);env.setNavigationUrl('https://example.com/record/other');
 const result=await start(env,run);assert.equal(result.state,'needs_review');assert.equal(result.pending,'post-and-close');
 assert.equal(env.calls.filter(c=>c.tool==='click_element'&&c.args.query==='Post and close').length,1);
});
await test('pending returnToBinding reconciles after restart without replaying the write',async()=>{
 const env=setup(returningFlow()),run=await preview(env);env.setThrow(true);assert.equal((await start(env,run)).state,'needs_review');
 const loaded=new AutomationRunner(env.opts);assert.equal(loaded.get(run.runId).state,'needs_review');
 env.setThrow(false);await loaded.op('start',{runId:run.runId,digest:run.digest,authorize:true});
 for(let i=0;i<1000&&loaded.active.has(run.runId);i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(loaded.get(run.runId).state,'completed');
 assert.equal(env.calls.filter(c=>c.tool==='click_element'&&c.args.query==='Post and close').length,1);
 assert.equal(env.calls.filter(c=>c.tool==='navigate_and_wait').length,1);
});
await test('pending returnToBinding on its original URL reconciles without a reload',async()=>{
 const env=setup(returningFlow()),run=await preview(env);env.setPostRedirect(false);env.setThrow(true);assert.equal((await start(env,run)).state,'needs_review');
 const loaded=new AutomationRunner(env.opts);env.setThrow(false);await loaded.op('start',{runId:run.runId,digest:run.digest,authorize:true});
 for(let i=0;i<1000&&loaded.active.has(run.runId);i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(loaded.get(run.runId).state,'completed');assert.equal(env.calls.filter(c=>c.tool==='navigate_and_wait').length,0);
});
await test('returnToBinding is rejected on a non-dispatching wait step',()=>{
 const f=copy(flow);f.steps[0]={key:'wait-for-status',label:'Wait for status',tool:'wait_for_text',target:'entry',args:{text:'saved',state:'present'},returnToBinding:true,after:[check('saved')]};
 assert.throws(()=>validateAutomation(f));
});
await test('uncertain mutation reconciles without duplicate execution',async()=>{
 const env=setup(),run=await preview(env);env.setThrow(true);assert.equal((await start(env,run)).state,'needs_review');
 env.setThrow(false);assert.equal((await start(env,run)).state,'completed');assert.equal(env.calls.filter(c=>c.tool==='click_element').length,1);
});
await test('unresolved uncertainty does not repeat mutation',async()=>{
 const env=setup(),run=await preview(env);env.setThrow(true);await start(env,run);env.setState('draft');env.setThrow(false);
 assert.equal((await start(env,run)).state,'needs_review');assert.equal(env.calls.filter(c=>c.tool==='click_element').length,1);
});
await test('crashed run requires reconciliation',async()=>{
 const env=setup(),run=await preview(env);const r=env.runner.get(run.runId);r.state='running';r.pending='save-state';env.runner.persist(r);
 const loaded=new AutomationRunner(env.opts);assert.equal(loaded.get(run.runId).state,'needs_review');
});
await test('candidate duplicates collapse by observed ID',async()=>{
  const f=copy(flow);f.steps[0].choose={tag:'button',label:'Save'};const env=setup(f);await start(env,await preview(env));
  assert.equal(env.calls.find(c=>c.tool==='click_element').args.id,'observed-id');
});
await test('recovery choices are fully previewed and require the reviewed recover operation',async()=>{
 const f=recoverableFlow(),env=setup(f),run=await preview(env);
 assert.deepEqual(run.steps[0].recoveries,f.steps[0].recoveries);
 const handoff=await start(env,run);assert.equal(handoff.state,'needs_agent');
 assert.deepEqual(handoff.handoff.allowedRecoveries,f.steps[0].recoveries);
 await assert.rejects(()=>env.runner.op('start',{runId:run.runId,digest:run.digest,authorize:true}),{code:'RECOVERY_REQUIRED'});
 assert.equal((await env.runner.op('pause',{runId:run.runId})).run.state,'needs_agent');
 await assert.rejects(()=>env.runner.op('recover',{runId:run.runId,digest:run.digest,authorize:true,recoveryKey:'invent-a-click'}),{code:'RECOVERY_NOT_ALLOWED'});
 await env.runner.op('recover',{runId:run.runId,digest:run.digest,authorize:true,recoveryKey:'open-editor'});await done(env,run);
 const result=env.runner.get(run.runId);assert.equal(result.state,'completed');
 assert.deepEqual(env.calls.filter(c=>c.tool==='click_element').map(c=>c.args.query),['Open editor','Save']);
});
await test('guards remain a human-only handoff even when recoveries exist',async()=>{
 const env=setup(recoverableFlow()),run=await preview(env);env.setIdentity('different-account');
 const result=await start(env,run);assert.equal(result.state,'blocked');assert.equal(result.handoff.kind,'human-review');assert.deepEqual(result.handoff.allowedRecoveries,[]);
 await assert.rejects(()=>env.runner.op('recover',{runId:run.runId,digest:run.digest,authorize:true,recoveryKey:'open-editor'}),{code:'RECOVERY_NOT_ALLOWED'});
 assert(!env.calls.some(c=>c.tool==='click_element'));
});
await test('recovery validation forbids changed targets, nesting, sensitive fields, and cross-target checks',()=>{
 const another={url:'https://example.com/other'};
 for(const mutate of [
   f=>{f.bindings.other=another;f.steps[0].recoveries[0].target='other';},
   f=>{f.steps[0].recoveries[0].recoveries=[];},
   f=>{f.steps[0].recoveries[0].sensitive=true;},
   f=>{f.bindings.other=another;f.steps[0].recoveries[0].after=[{...check('ready'),target:'other'}];}
 ]) { const f=recoverableFlow();mutate(f);assert.throws(()=>validateAutomation(f)); }
});
await test('uncertain recovery is reconciled without a second recovery dispatch',async()=>{
 const env=setup(recoverableFlow()),run=await preview(env);assert.equal((await start(env,run)).state,'needs_agent');
 env.setThrow(true);await env.runner.op('recover',{runId:run.runId,digest:run.digest,authorize:true,recoveryKey:'open-editor'});await done(env,run);
 assert.equal(env.runner.get(run.runId).state,'needs_review');assert.equal(env.runner.get(run.runId).pendingRecovery,'open-editor');
 env.setThrow(false);await env.runner.op('start',{runId:run.runId,digest:run.digest,authorize:true});await done(env,run);
 assert.equal(env.runner.get(run.runId).state,'completed');
 assert.deepEqual(env.calls.filter(c=>c.tool==='click_element').map(c=>c.args.query),['Open editor','Save']);
});
await test('a paused selected recovery resumes only that same reviewed choice',async()=>{
 const env=setup(recoverableFlow()),run=await preview(env);assert.equal((await start(env,run)).state,'needs_agent');
 let paused=false;env.setHook(async(tool,args)=>{
   if (!paused && tool==='get_page_text' && args.selector==='#identity') { paused=true;await env.runner.op('pause',{runId:run.runId}); }
 });
 await env.runner.op('recover',{runId:run.runId,digest:run.digest,authorize:true,recoveryKey:'open-editor'});await done(env,run);
 assert.equal(env.runner.get(run.runId).state,'paused');assert.equal(env.runner.get(run.runId).selectedRecovery,'open-editor');
 assert(!env.calls.some(c=>c.tool==='click_element'));
 env.setHook(null);await env.runner.op('start',{runId:run.runId,digest:run.digest,authorize:true});await done(env,run);
 assert.equal(env.runner.get(run.runId).state,'completed');assert.deepEqual(env.calls.filter(c=>c.tool==='click_element').map(c=>c.args.query),['Open editor','Save']);
});
await test('cancel during recovery permits only the in-flight reviewed recovery',async()=>{
 const env=setup(recoverableFlow()),run=await preview(env);assert.equal((await start(env,run)).state,'needs_agent');
 env.setHook(async(tool,args)=>{if(tool==='click_element' && args.query==='Open editor')await env.runner.op('cancel',{runId:run.runId});});
 await env.runner.op('recover',{runId:run.runId,digest:run.digest,authorize:true,recoveryKey:'open-editor'});await done(env,run);
 assert.equal(env.runner.get(run.runId).state,'canceled');assert.deepEqual(env.calls.filter(c=>c.tool==='click_element').map(c=>c.args.query),['Open editor']);
 await assert.rejects(()=>env.runner.op('start',{runId:run.runId,digest:run.digest,authorize:true}),{code:'RUN_FINISHED'});
});
await test('restart preserves uncertain recovery for verification only',async()=>{
 const env=setup(recoverableFlow()),run=await preview(env),journal=env.runner.get(run.runId);
 journal.state='running';journal.pendingRecovery='open-editor';journal.recoveryAttempts=1;env.runner.persist(journal);
 const loaded=new AutomationRunner(env.opts);const restored=loaded.get(run.runId);assert.equal(restored.state,'needs_review');assert.equal(restored.pendingRecovery,'open-editor');
 env.setState('ready');await loaded.op('start',{runId:run.runId,digest:run.digest,authorize:true});
 for(let i=0;i<1000&&loaded.active.has(run.runId);i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(loaded.get(run.runId).state,'completed');assert.deepEqual(env.calls.filter(c=>c.tool==='click_element').map(c=>c.args.query),['Save']);
});
await test('only three reviewed recovery attempts are allowed',async()=>{
 const retry={key:'retry-editor',label:'Retry editor',tool:'click_element',target:'entry',args:{query:'Retry editor'},after:[check('draft')]};
 const env=setup(recoverableFlow(retry)),run=await preview(env);assert.equal((await start(env,run)).state,'needs_agent');
 for(let attempt=1;attempt<=3;attempt++) {
   await env.runner.op('recover',{runId:run.runId,digest:run.digest,authorize:true,recoveryKey:'retry-editor'});await done(env,run);
   assert.equal(env.runner.get(run.runId).recoveryAttempts,attempt);
 }
 assert.equal(env.runner.get(run.runId).state,'blocked');assert.equal(env.calls.filter(c=>c.tool==='click_element').length,3);
 await assert.rejects(()=>env.runner.op('recover',{runId:run.runId,digest:run.digest,authorize:true,recoveryKey:'retry-editor'}),{code:'RECOVERY_NOT_ALLOWED'});
});
await test('pause during dispatch completes only the in-flight step',async()=>{
 const f=copy(flow);f.steps.push({...copy(f.steps[0]),key:'second-save'});const env=setup(f),run=await preview(env);
 env.setHook(async tool=>{if(tool==='click_element')await env.runner.op('pause',{runId:run.runId});});
 const result=await start(env,run);assert.equal(result.state,'paused');assert.equal(result.index,1);assert.equal(env.calls.filter(c=>c.tool==='click_element').length,1);
});
await test('user release during an in-flight click needs review and does not advance', async () => {
  const env = setup(), run = await preview(env);
  env.setHook(async tool => { if (tool === 'click_element') env.runner.interruptSession('test'); });
  const result = await start(env, run);
  assert.equal(result.state, 'needs_review');
  assert.equal(result.pending, 'save-state');
  assert.equal(env.calls.filter(call => call.tool === 'click_element').length, 1);
});
await test('user release before the next step blocks without a click', async () => {
  const env = setup(), run = await preview(env);
  env.setHook(async tool => { if (tool === 'get_page_snapshot') env.runner.interruptSession('test'); });
  const result = await start(env, run);
  assert.equal(result.state, 'blocked');
  assert.equal(env.calls.filter(call => call.tool === 'click_element').length, 0);
});
console.log(`PASS ${count} automation tests; isolated fixtures only`);
