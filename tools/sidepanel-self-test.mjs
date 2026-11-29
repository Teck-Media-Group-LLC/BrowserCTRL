// Isolated UI test: mock extension API, no broker or user browser profile.
import assert from 'node:assert/strict';
import { chromium } from '../headless-provider/node_modules/playwright-core/index.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const artifactDir=fs.mkdtempSync(path.join(os.tmpdir(),'browserctrl-sidepanel-'));
const browser=await chromium.launch({executablePath:process.env.BROWSERCTRL_TEST_BROWSER || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
try {
 const page=await browser.newPage({viewport:{width:420,height:900}}),errors=[];
 page.on('pageerror',error=>errors.push(error.message));
 // Serve package files through Playwright's intercepted in-memory HTTP route.
 await page.route('https://panel.test/**',route=>{
   const name=new URL(route.request().url()).pathname.slice(1)||'sidepanel.html';
   if(!/^[a-z0-9/_.-]+$/i.test(name)||name.includes('..'))return route.abort();
   const file=path.join(root,'extension',name);
   const contentType=name.endsWith('.html')?'text/html':name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':name.endsWith('.json')?'application/json':'image/png';
   return route.fulfill({body:fs.readFileSync(file),contentType});
 });
 await page.addInitScript(()=>{
   const saved=new Map();let run=null;
   globalThis.chrome={runtime:{lastError:null,openOptionsPage(){},getURL:p=>'https://panel.test/'+p,
     sendMessage(message,callback){
       let r={success:true};
       if(message.type==='BROWSERCTRL_GET_STATE')r={connectionState:'ONLINE',extensionVersion:'2.44.0'};
       if(message.type==='BROWSERCTRL_REC_STATUS')r={recordings:[]};
       if(message.type==='BROWSERCTRL_FLOW_ADMIN'){
         if(message.op==='list')r={success:true,flows:[...saved.values()].map(f=>({...f,steps:f.steps.length}))};
         if(message.op==='save-automation'){saved.set(message.flow.name,message.flow);}
         if(message.op==='get')r={success:true,flow:saved.get(message.name)};
         if(message.op==='automation'){
           if(message.operation==='runs')r={success:true,runs:[]};
           if(message.operation==='preview'){const f=saved.get(message.name);run={runId:'test-run',digest:'test-digest',name:f.name,state:'ready',params:message.params,bindings:message.tabs,steps:f.steps,nextStep:0,totalSteps:f.steps.length};r={success:true,run};}
           if(message.operation==='start'){run={...run,state:'needs_agent',handoff:{allowedRecoveries:[{key:'open-menu',label:'Open menu'}]}};r={success:true,run};}
           if(message.operation==='recover'){
             if(message.recoveryKey!=='open-menu'||message.authorize!==true||message.digest!=='test-digest')throw Error('Invalid recovery dispatch');
             run={...run,state:'completed',nextStep:run.totalSteps,handoff:null};r={success:true,run};
           }
         }
       }
       if(callback){callback(r);return;}return Promise.resolve(r);
     }},tabs:{query:async()=>[{id:12,title:'Controlled fixture',url:'https://example.com/records/123'}]},storage:{local:{get:(keys,fn)=>fn({})}}};
 });
 await page.goto('https://panel.test/sidepanel.html');
 // Home is the landing tab; the workflow studio is one tab away.
 await page.getByRole('button',{name:'Workflows'}).click();
 await page.getByRole('button',{name:'New workflow',exact:true}).click();
 await page.locator('#definition').waitFor({state:'visible'});
 await page.getByRole('button',{name:'Save definition',exact:true}).click();
 await page.locator('#setup').waitFor({state:'visible'});
 await page.locator('#parameters input').fill('123');
 await page.locator('#bindings select').selectOption('12');
 await page.getByRole('button',{name:'Preview run',exact:true}).click();
 await page.locator('#run-section').waitFor({state:'visible'});
 assert.equal(await page.locator('#run-state').textContent(),'Ready');
 assert.equal(await page.locator('#start').textContent(),'Run workflow');
 await page.locator('#start').click();assert.match(await page.locator('#notice').textContent(),/authorize/);
 await page.locator('#authorize').check();await page.locator('#start').click();
 assert.equal(await page.locator('#run-state').textContent(),'Needs the agent');
 assert.equal(await page.locator('#start').isDisabled(),true);
 await page.getByRole('button',{name:'UI recovery: Open menu',exact:true}).click();
 assert.match(await page.locator('#notice').textContent(),/authorize the recovery/);
 await page.locator('#authorize').check();
 await page.getByRole('button',{name:'UI recovery: Open menu',exact:true}).click();
 assert.equal(await page.locator('#run-state').textContent(),'Done');
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,'panel must fit narrow viewport');
 await page.screenshot({path:path.join(artifactDir,'workflow-studio.png'),fullPage:true});
 await page.locator('#definition').fill('{}');
 assert.equal(await page.locator('#setup').isVisible(),false);
 assert.equal(await page.locator('#export').isDisabled(),true);
 // The old Bridge & recording iframe is gone; the other tabs open and the landing tab is Home.
 assert.equal(await page.locator('#controls').count(),0);
 for(const [nav,view] of [['#plugins-nav','#plugins'],['#sessions-nav','#sessions'],['#home-nav','#home']]){await page.locator(nav).click();assert.equal(await page.locator(view).isVisible(),true);assert.equal(await page.locator(nav).getAttribute('aria-current'),'page');}
 assert.deepEqual(errors,[]);
 console.log('PASS side panel: create, save, bind, preview, authorization, agent handoff/recovery, completion, unsaved-edit safety, narrow layout, tab shell; screenshot '+path.join(artifactDir,'workflow-studio.png'));
} finally { await browser.close(); }
