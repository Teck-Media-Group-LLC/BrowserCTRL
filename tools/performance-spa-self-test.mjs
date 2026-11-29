// Real Chromium, isolated temporary contexts; no user tabs or broker connection.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from '../headless-provider/node_modules/playwright-core/index.mjs';
const source = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const indexSource = fs.readFileSync(new URL('../extension/page-index.js', import.meta.url), 'utf8');
function extract(name) {
  const start = source.search(new RegExp(`  (?:async )?function ${name}\\(`));
  assert(start >= 0, name);
  const tail = source.slice(start);
  return tail.slice(0, tail.indexOf('\n  }') + 4).trim();
}
const browser = await chromium.launch({
  executablePath: process.env.BROWSERCTRL_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true
});
let checks = 0;
const ok = (condition, message) => { assert(condition, message); checks++; };
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await context.route('https://spa.test/**', route => route.fulfill({ body: '<html><body></body></html>', contentType: 'text/html' }));
  const page = await context.newPage();
  await page.goto('https://spa.test/one');
  const cdp = await context.newCDPSession(page);
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'browserctrl-test' });
  const isolated = async expression => {
    const result = await cdp.send('Runtime.evaluate', { contextId: executionContextId, expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  await isolated(indexSource);
  const call = (name, args) => isolated(`(${extract(name)})(${JSON.stringify(args)})`);
  const find = (query, containerSelector) => call('pageFindElements', { query, containerSelector, limit: 50 });
  await page.setContent('<aside><button>Save</button></aside><main id="app"><button id="save">Save</button><div><input aria-label="Title" value="old"></div></main>');
  let r = await find('^Save$', '#app');
  ok(r.elements.length === 1, `scoped discovery excludes sidebar duplicate: ${JSON.stringify(r)}`);
  ok(r.index.rebuilds === 1, 'first query builds the index');
  const id = r.elements[0].id;
  r = await find('^Title$', '#app');
  ok(r.index.rebuilds === 1, 'repeat lookup reuses structure');
  await page.locator('input').evaluate(el => { el.value = 'new'; });
  ok((await find('^Title$', '#app')).elements[0].value === 'new', 'programmatic values remain live');
  await page.locator('#save').evaluate(el => { el.textContent = 'Delete'; });
  ok((await call('pageCheckIndexedHandle', { id })).code === 'STALE_ELEMENT', 'recycled node identity invalidates old handle');
  ok((await find('^Delete$', '#app')).elements.length === 1, 'attribute/text updates are discoverable');
  const stale = (await find('^Delete$', '#app')).elements[0].id;
  await page.locator('#save').evaluate(el => { el.outerHTML = '<button id="replacement">Delete</button>'; });
  ok((await call('pageCheckIndexedHandle', { id: stale })).code === 'STALE_ELEMENT', 'replacement invalidates old handle');
  r = await find('^Delete$', '#app');
  ok(r.elements.length === 1 && r.elements[0].id !== stale, 'replacement gets fresh identity');
  await page.locator('#replacement').evaluate(el => { el.style.display = 'none'; });
  ok(!(await find('^Delete$', '#app')).elements.some(el => el.visible), 'visibility changes are read fresh');
  await page.locator('#replacement').evaluate(el => { el.style.display = ''; el.style.marginLeft = '200px'; });
  ok((await find('^Delete$', '#app')).elements[0].geometry.x >= 200, 'layout changes are read fresh');
  await page.evaluate(() => {
    window.fixtureSheet = new CSSStyleSheet();
    document.adoptedStyleSheets = [window.fixtureSheet];
    window.fixtureSheet.replaceSync('#replacement { visibility: hidden; }');
  });
  ok(!(await find('^Delete$', '#app')).elements.some(el => el.visible), 'mutation-free stylesheet changes are read fresh');
  await page.evaluate(() => { document.adoptedStyleSheets = []; });
  await page.evaluate(() => { const host = document.createElement('div'); host.id = 'host'; document.body.append(host); });
  await find('^Delete$');
  await page.locator('#host').evaluate(el => { el.attachShadow({ mode: 'open' }).innerHTML = '<button>Shadow save</button>'; });
  ok((await find('^Shadow save$')).elements.length === 1, 'late attachShadow on indexed host is discovered');
  await page.locator('#host').evaluate(el => { el.shadowRoot.innerHTML = '<button>Changed shadow</button>'; });
  ok((await find('^Changed shadow$')).elements.length === 1, 'shadow subtree replacement is observed');
  ok(!(await find('^Shadow save$')).elements.length, 'removed shadow nodes are discarded');
  await page.evaluate(() => { history.pushState({}, '', '/two'); });
  ok((await find('^Delete$')).index.rebuilds === 2, 'SPA route change rebuilds structure');
  ok((await find('Save', '.missing')).success === false, 'missing scope fails without broadening');
  ok((await find('Save', '[')).code === 'INVALID_SELECTOR', 'invalid scope fails explicitly');
  const exact = { container: { selector: '#app' }, element: { selector: '#replacement', tag: 'button' } };
  const exactResult = await call('pageResolveTarget', { target: exact });
  ok(exactResult.unique && exactResult.element.tag === 'button', 'exact resolution consumes the current index');
  await page.locator('#replacement').evaluate(el => { el.textContent = 'Repurposed'; });
  ok((await call('pageCheckIndexedHandle', { id: exactResult.id })).code === 'STALE_ELEMENT', 'exact handles also reject changed semantic identity');
  // Synchronous mutation followed immediately by query drains pending records.
  r = await isolated(`document.querySelector('#app').innerHTML='<button>Immediate</button>'; (${extract('pageFindElements')})({query:'^Immediate$'})`);
  ok(r.elements.length === 1, 'same-task mutation is not missed');
  await page.evaluate(() => { window.__browserctrlPageIndex = { snapshot() { throw Error('page tampering'); } }; });
  ok((await find('^Immediate$')).elements.length === 1, 'page cannot overwrite extension-isolated index');
  await page.evaluate(() => { const frame = document.createElement('iframe'); frame.srcdoc = '<button>Frame only</button>'; document.body.append(frame); });
  await page.frameLocator('iframe').locator('button').waitFor();
  ok(!(await find('^Frame only$')).elements.length, 'top index never crosses frame boundaries');
  const frameInfo = await cdp.send('Page.getFrameTree');
  const frameWorld = await cdp.send('Page.createIsolatedWorld', { frameId: frameInfo.frameTree.childFrames[0].frame.id, worldName: 'browserctrl-test' });
  await cdp.send('Runtime.evaluate', { contextId: frameWorld.executionContextId, expression: indexSource });
  const frameResult = await cdp.send('Runtime.evaluate', { contextId: frameWorld.executionContextId,
    expression: `(${extract('pageFindElements')})({query:'^Frame only$'})`, returnByValue: true });
  ok(frameResult.result.value.elements.length === 1, 'frame index discovers its own controls independently');
  const identity = await call('pageSnapshot', { detail: 'identity' });
  ok(identity.url.endsWith('/two') && !identity.fingerprint && !identity.iframes, 'identity snapshot avoids DOM fingerprint work');
  const paint = await call('pageWaitForPaint', { timeoutMs: 200 });
  ok(paint.settled && paint.reason === 'paint-quiet', 'paint wait resolves after quiet rendered frames');
  await page.evaluate(() => { window.churn = setInterval(() => document.querySelector('#app').setAttribute('data-tick', String(Math.random())), 5); });
  const busy = await call('pageWaitForPaint', { timeoutMs: 80, quietMs: 32 });
  await page.evaluate(() => clearInterval(window.churn));
  ok(!busy.settled && busy.reason === 'bounded-timeout', 'continuous SPA churn returns bounded uncertainty');
  await call('pageShowActionIndicator', { x: 200, y: 200, label: 'test', animate: false });
  await page.locator('[id^="__browserctrl_"]').evaluateAll(nodes => nodes.forEach(node => node.remove()));
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  // Real screenshot pixels and browser image codec; mock only CDP transport.
  const capture = async (preset, changed = false, backend = 'cdp') => page.evaluate(async ({ source, geometry, data, preset, changed, backend }) => {
    const topGeometry = (0, eval)(`(${geometry})`);
    let reads = 0;
    const runInPage = async () => { const result = topGeometry(); if (changed && ++reads > 1) result.scrollY++; return result; };
    const cdpAttached = new Set(backend === 'cdp' ? [1] : []);
    let tabReads = 0;
    const chrome = { tabs: { get: async () => ({ active: backend !== 'inactive' && !(backend === 'switched' && ++tabReads > 1), url: location.href }) } };
    const captureVisibleTab = async () => `data:image/png;base64,${data}`;
    const cdpSend = async () => ({ data });
    const cdpTouch = () => {};
    const pageCaptureGeometry = topGeometry;
    const fn = eval(`(${source})`);
    try { const result = await fn({ id: 1 }, { screenshotPreset: preset }); return { ...result, dataUrl: undefined, bytes: result.dataUrl.length }; }
    catch (error) { return { error: error.message }; }
  }, { source: extract('capturePage'), geometry: extract('pageCaptureGeometry'), data: shot.data, preset, changed, backend });
  const quick = await capture('quick');
  ok(quick.width === 1280 && quick.height === 800 && quick.format === 'jpeg', 'quick screenshot is bounded at DPR 2');
  ok(quick.cssPixelsPerImagePixelX === 1440 / 1280 && quick.cssPixelsPerImagePixelY === 900 / 800, 'coordinates map image pixels back to CSS pixels');
  const evidence = await capture('evidence');
  const png = Buffer.from(shot.data, 'base64');
  ok(evidence.width === png.readUInt32BE(16) && evidence.height === png.readUInt32BE(20) && evidence.format === 'png', 'evidence retains the actual PNG pixel dimensions');
  ok((await capture('quick', true)).error.includes('SCREENSHOT_PAGE_CHANGED'), 'viewport drift discards capture');
  ok((await capture('quick', false, 'fallback')).width === 1280, 'active-tab fallback uses the same image scaling');
  ok((await capture('quick', false, 'inactive')).error.includes('SCREENSHOT_TAB_NOT_ACTIVE'), 'inactive fallback cannot capture another tab');
  ok((await capture('quick', false, 'switched')).error.includes('SCREENSHOT_TAB_CHANGED'), 'mid-capture tab switching discards pixels');
  // Bounded repeatable microbenchmark: compares exactly the same fixture.
  await page.evaluate(() => { delete window.__browserctrlPageIndex; });
  await page.setContent('<main id="app">' + Array.from({ length: 1200 }, (_, i) => `<section id="row-${i}"><span>Row ${i}</span><button>Action ${i}</button></section>`).join('') + '</main>');
  const median = numbers => numbers.sort((a, b) => a - b)[Math.floor(numbers.length / 2)];
  const timings = { uncachedFind: [], indexedFind: [], scopedFind: [], fullSnapshot: [], identitySnapshot: [] };
  for (let i = 0; i < 5; i++) {
    timings.uncachedFind.push(await page.evaluate(({ fn }) => { const start = performance.now(); eval(`(${fn})`)({ query: '^Action 1199$' }); return performance.now() - start; }, { fn: extract('pageFindElements') }));
    timings.indexedFind.push((await find('^Action 1199$')).discoveryMs);
    timings.scopedFind.push((await find('^Action 1199$', '#row-1199')).discoveryMs);
    for (const [key, detail] of [['fullSnapshot', 'full'], ['identitySnapshot', 'identity']]) {
      timings[key].push(await isolated(`(() => { const start=performance.now(); (${extract('pageSnapshot')})({detail:${JSON.stringify(detail)}}); return performance.now()-start; })()`));
    }
  }
  console.log(JSON.stringify({ fixture: '1200-row SPA, Chromium, DPR 2', medianMs: Object.fromEntries(Object.entries(timings).map(([key, values]) => [key, Math.round(median(values) * 100) / 100])), screenshot: { quickBytes: quick.bytes, evidenceBytes: evidence.bytes } }));
  await page.goto('https://spa.test/three');
  ok(await page.evaluate(() => !globalThis.__browserctrlPageIndex), 'full navigation creates a new document without old state');
  console.log(`PASS ${checks} performance/SPA assertions; isolated Chromium only.`);
} finally { await browser.close(); }
