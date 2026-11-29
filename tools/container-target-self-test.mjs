// Isolated DOM fixtures. No broker, CRM, user profile, or external requests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from '../headless-provider/node_modules/playwright-core/index.mjs';
const source=fs.readFileSync(new URL('../extension/background.js',import.meta.url),'utf8');
const start=source.indexOf('  function pageResolveTarget(');
const tail=source.slice(start), fn=tail.slice(0,tail.indexOf('\n  }')+4).trim();
const browser=await chromium.launch({executablePath:process.env.BROWSERCTRL_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
let count=0;
try {
 const page=await browser.newPage();
 const resolve=target=>page.evaluate(`(${fn})(${JSON.stringify({target})})`);
 const target={container:{role:'article',contains:['Check Account Flags','Account ID: example-account']},element:{role:'link',name:'Open in HubSpot',destinationHost:'app.hubspot.com'}};
 const html='<aside><a href="https://app.hubspot.com/contact/wrong">Open in HubSpot</a></aside><article><p>Check Account Flags</p><p>Account ID: example-account</p><a href="https://app.hubspot.com/company/right">Open in HubSpot</a></article>';
 await page.setContent(html);
 let r=await resolve(target);assert.equal(r.success,true);assert.equal(r.element.href,'https://app.hubspot.com/company/right');count++;
 await page.locator('article').evaluate(el=>el.remove());r=await resolve(target);assert.equal(r.code,'CONTAINER_NOT_FOUND');count++;
 await page.setContent(html+html);r=await resolve(target);assert.equal(r.code,'AMBIGUOUS_CONTAINER');count++;
 await page.setContent(html);await page.locator('article').evaluate(el=>el.append(el.querySelector('a').cloneNode(true)));r=await resolve(target);assert.equal(r.code,'AMBIGUOUS_TARGET');count++;
 await page.setContent(html);await page.locator('article a').evaluate(el=>el.href='https://app.hubspot.com.evil.test/wrong');r=await resolve(target);assert.equal(r.code,'TARGET_NOT_FOUND');count++;
 await page.setContent(html);await page.locator('article').evaluate(el=>el.style.display='none');r=await resolve(target);assert.equal(r.code,'CONTAINER_NOT_FOUND');count++;
 await page.setContent('<aside><button>Unassigned</button></aside><div role="dialog" aria-label="Assign to"><button>Unassigned</button></div>');
 const assign={container:{role:'dialog',name:'Assign to'},element:{role:'button',name:'Unassigned'}};
 r=await resolve(assign);assert.equal(r.success,true);const old=r.id;
 await page.locator('[role=dialog]').evaluate(el=>el.innerHTML='<button>Unassigned</button>');r=await resolve(assign);assert.equal(r.success,true);assert.notEqual(r.id,old);count++;
 await page.locator('[role=dialog] button').evaluate(el=>el.disabled=true);r=await resolve(assign);assert.equal(r.code,'TARGET_DISABLED');count++;
 await page.setContent('<div id="host"></div>');await page.locator('#host').evaluate(el=>el.attachShadow({mode:'open'}).innerHTML='<div role="dialog" aria-label="Assign to"><button>Unassigned</button></div>');r=await resolve(assign);assert.equal(r.success,true);count++;
 r=await resolve({container:{selector:'['},element:{name:'x'}});assert.equal(r.code,'INVALID_TARGET');count++;
 await page.setContent('<article><span aria-hidden="true">Check Account Flags Account ID: example-account</span><a href="https://app.hubspot.com/company/right">Open in HubSpot</a></article>');r=await resolve(target);assert.equal(r.code,'CONTAINER_NOT_FOUND');count++;
 await page.setContent('<article>no target</article>'.repeat(257));r=await resolve(target);assert.equal(r.code,'INDEX_LIMIT');count++;
 await page.setContent('<article><p>Account ID: example-account</p><label for="account-status">Account status</label><input id="account-status" data-selenium-test="property-input-status" value="Trial"></article>');
 const field={container:{role:'article',contains:['Account ID: example-account']},element:{tag:'input',label:'Account status',attributes:{'data-selenium-test':'property-input-status'}}};
 r=await resolve(field);assert.equal(r.success,true);assert.equal(r.element.tag,'input');count++;
 await page.locator('input').evaluate(el=>el.style.display='none');r=await resolve(field);assert.equal(r.code,'TARGET_NOT_FOUND');assert.equal(r.diagnostic.containerCount,1);assert.equal(r.diagnostic.requested.element.label,'Account status');count++;
 console.log(`PASS ${count} container-target fixtures; no live browser changes`);
} finally {await browser.close();}
