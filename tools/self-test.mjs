#!/usr/bin/env node
// BrowserCTRL bridge self-test. Serves tools/fixtures/selftest.html,
// drives it through the bridge over MCP stdio, and asserts tool behavior — a
// repeatable regression check against version-controlled ground truth, so a
// silent bug (a \b-vs-\\b escape, an accname regression) is caught without
// hunting a live site whose state we can't control.
//
//   node tools/self-test.mjs            # requires the extension paired + a broker
//
// Exit 0 = all assertions passed.
import { spawn } from 'child_process';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER = path.join(HERE, '..', 'mcp-server', 'index.js');
const FIXTURE = fs.readFileSync(path.join(HERE, 'fixtures', 'selftest.html'), 'utf8');

// --- serve the fixture on a fixed local port ---
const PORT = 8912;
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(FIXTURE); });
await new Promise((r) => server.listen(PORT, r));
const URL = `http://localhost:${PORT}/selftest.html`;

// --- MCP stdio client ---
const mcp = spawn('node', [MCP_SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
let nextId = 1; const pending = new Map(); let buf = '';
mcp.stdout.on('data', (c) => {
  buf += c; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!l) continue;
    try { const m = JSON.parse(l); if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } catch {}
  }
});
const rpc = (method, params = {}, tmo = 60000) => new Promise((res, rej) => {
  const id = nextId++; pending.set(id, res);
  setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, tmo);
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const call = async (name, args) => {
  const r = await rpc('tools/call', { name, arguments: args });
  const text = (r.result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  const m = text.match(/==== BEGIN UNTRUSTED PAGE CONTENT ====\n([\s\S]*?)\n==== END/);
  let json = null; try { json = JSON.parse((m ? m[1] : text)); } catch {}
  return { text, json, hasImage: (r.result?.content || []).some((c) => c.type === 'image') };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const ok = (cond, label) => { if (cond) { pass++; console.log(`  ok   ${label}`); } else { fail++; console.log(`  FAIL ${label}`); } };
const findId = (scan, re) => { const e = (scan.json?.elements || []).find((x) => re.test(x.label || '')); return e?.id; };

try {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'browserctrl-self-test', version: '1' } });
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');

  const status = await call('get_bridge_status', {});
  if (!status.json?.extension?.connected) { console.error('FAIL: extension not connected — pair it and retry.'); process.exit(2); }
  console.log(`bridge ${status.json.server.version}, extension ${status.json.extension?.status?.extensionVersion || status.json.extension?.client?.version || '?'}`);

  const tab = await call('create_tab_and_wait', { url: URL });
  const tabId = tab.json.tabId;
  ok(tab.json?.loadCompleted === true && tab.json?.status === 'complete', 'small-model: create_tab_and_wait returns a ready tab atomically');
  const hashNav = await call('navigate_and_wait', { tabId, url: `${URL}#history-check` });
  ok(hashNav.json?.success === true && hashNav.json?.after?.navigationCompleted === true,
    'navigation: navigate_and_wait completes URL navigation atomically');
  const historyBack = await call('navigate_and_wait', { tabId, historyAction: 'back' });
  ok(historyBack.json?.success === true && historyBack.json?.after?.navigationCompleted === true && historyBack.json?.after?.finalUrl === URL,
    'navigation: navigate_and_wait completes history back atomically');
  await call('wait_for_idle', { tabId, quietMs: 300, timeoutMs: 4000 });

  // 0. window and nested-container scroll paths support relative movement and
  // deterministic absolute restoration.
  const pageDown = await call('scroll_page', { tabId, deltaY: 400 });
  ok(pageDown.json?.success === true && pageDown.json?.scroll?.y > 0 && pageDown.json?.scroll?.maxY > 0,
    'scroll: relative page scroll moves down and reports extents');
  const pageTop = await call('scroll_page', { tabId, toY: 0 });
  ok(pageTop.json?.success === true && pageTop.json?.scroll?.y === 0,
    'scroll: absolute page scroll restores the top');
  const containerDown = await call('scroll_page', { tabId, selector: '#scroll-box', deltaY: 220 });
  ok(containerDown.json?.success === true && containerDown.json?.scroll?.y > 0 && containerDown.json?.scroll?.maxY > 0,
    'scroll: relative container scroll moves independently');
  const containerTop = await call('scroll_page', { tabId, selector: '#scroll-box', toY: 0 });
  ok(containerTop.json?.success === true && containerTop.json?.scroll?.y === 0,
    'scroll: absolute container scroll restores independently');

  const scan = await call('get_page_elements', { tabId, maxElements: 200 });
  const labels = (scan.json?.elements || []).map((e) => e.label);

  // 0b. right-click drives page-owned context menus by semantic target or
  // raw viewport coordinates without invoking a left-click action.
  const contextClicked = await call('click_element', { tabId, query: '^Right-click target$', button: 'right', report: true });
  ok(contextClicked.json?.success === true && contextClicked.json?.button === 'right'
    && /Custom menu action/.test(contextClicked.text),
  'right-click: semantic synthetic click opens a page-owned context menu');
  const contextTarget = (scan.json?.elements || []).find((element) => element.label === 'Right-click target');
  const contextX = contextTarget?.geometry?.x + contextTarget?.geometry?.width / 2;
  const contextY = contextTarget?.geometry?.y + contextTarget?.geometry?.height / 2;
  const coordinateContextClicked = await call('click_coordinates', { tabId, x: contextX, y: contextY, button: 'right' });
  const contextClickText = await call('get_page_text', { tabId, selector: '#context-click-result', maxChars: 200 });
  if (!(coordinateContextClicked.json?.success === true && coordinateContextClicked.json?.button === 'right'
    && /Context menu opened 2/.test(contextClickText.text))) {
    console.log(`       diagnostic: ${JSON.stringify({ contextTarget, contextX, contextY, click: coordinateContextClicked.json, text: contextClickText.json })}`);
  }
  ok(coordinateContextClicked.json?.success === true && coordinateContextClicked.json?.button === 'right'
    && /Context menu opened 2/.test(contextClickText.text),
  'right-click: coordinate synthetic click opens the same page-owned menu');
  const trustedContextClicked = await call('click_element', {
    tabId,
    query: '^Right-click target$',
    button: 'right',
    inputMode: 'trusted'
  });
  const trustedContextText = await call('get_page_text', { tabId, selector: '#context-click-result', maxChars: 200 });
  ok(trustedContextClicked.json?.success === true && trustedContextClicked.json?.button === 'right'
    && trustedContextClicked.json?.inputMode === 'trusted' && /Context menu opened 3/.test(trustedContextText.text),
  'right-click: trusted semantic click opens a page-owned context menu');

  // 1. accname: single label, not tripled
  ok(labels.some((l) => l === 'Customer name:'), 'accname: label-wrapped input is single "Customer name:"');
  ok(!labels.some((l) => /Customer name:.*Customer name:/.test(l || '')), 'accname: no duplicated label text');

  // 2. dedup: three same-href links collapse to one logical control on find
  const dv = await call('find_elements', { tabId, query: 'Study Session lofi' });
  ok((dv.json?.totalMatches ?? 99) <= 2, `dedup: same-href tile collapses (totalMatches=${dv.json?.totalMatches})`);

  // 3. context: calendar cell carries child aria-label + group context
  const day = await call('find_elements', { tabId, query: 'Friday, August 1' });
  ok((day.json?.elements || []).some((e) => /August 1, 2026/.test(e.label || '')), 'accname: cell named by child aria-label');
  ok((day.json?.elements || []).some((e) => /August 2026/.test(e.context || '')), 'context: cell carries group context "August 2026"');

  // 4. region annotation present
  ok((scan.json?.elements || []).some((e) => e.region === 'grid' || e.region === 'form' || e.region), 'region: elements carry landmark region');

  // 5. hover: synthetic leaves dropdown hidden, trusted reveals it
  const trigId = findId(scan, /^Products$/);
  await call('hover_element', { tabId, id: trigId });
  await sleep(300);
  const afterSynthetic = await call('find_elements', { tabId, query: 'Widget Pro' });
  ok(!(afterSynthetic.json?.elements || []).some((e) => e.visible), 'hover: synthetic leaves CSS :hover dropdown hidden');
  await call('hover_element', { tabId, id: trigId, inputMode: 'trusted' });
  await sleep(300);
  const afterTrusted = await call('find_elements', { tabId, query: 'Widget Pro' });
  ok((afterTrusted.json?.elements || []).some((e) => e.visible), 'hover: trusted (real pointer) reveals CSS :hover dropdown');

  // 6. scan_products: structured records with the size/seller/marketplace trap surfaced
  const prod = await call('scan_products', { tabId });
  const products = prod.json?.products || [];
  ok(products.length >= 2, `scan_products: found ${products.length} cards`);
  const rice = products.find((p) => /Jasmine Rice/.test(p.name || ''));
  ok(rice && /\$49\.99/.test(rice.price || ''), 'scan_products: rice price extracted');
  ok(rice && rice.marketplace === true, 'scan_products: third-party seller flagged marketplace');

  // 6b. extract_page_facts returns bounded field evidence instead of a full transcript
  const factsResult = await call('extract_page_facts', {
    tabId,
    fields: ['director', 'main cast', 'IMDb rating', 'user reviews'],
    maxMatchesPerField: 2,
    contextLines: 4
  });
  const factText = JSON.stringify(factsResult.json?.facts || []);
  ok(/Ada Director/.test(factText), 'fact extraction: director found');
  ok(/Actor One/.test(factText) && /Actor Three/.test(factText), 'fact extraction: main cast found');
  ok(/8\.7/.test(factText), 'fact extraction: rating found');
  ok(/9\.4K|9400/.test(factText), 'fact extraction: user-review count found');
  const bestFacts = Object.fromEntries((factsResult.json?.facts || []).map((fact) => [fact.field, fact.bestValue]));
  ok(JSON.stringify(bestFacts.director).includes('Ada Director'), 'fact extraction: director bestValue');
  ok(JSON.stringify(bestFacts['main cast']).includes('Actor Three'), 'fact extraction: cast bestValue');
  ok(Number(bestFacts['IMDb rating']) === 8.7, 'fact extraction: rating bestValue');
  ok(String(bestFacts['user reviews']) === '9.4K', 'fact extraction: review-count bestValue');
  if (String(bestFacts['user reviews']) !== '9.4K') {
    console.log(`       diagnostic: ${JSON.stringify((factsResult.json?.facts || []).find((fact) => fact.field === 'user reviews'))}`);
  }

  // 6c. long-document reading supports a cheap heading outline followed by a
  // bounded range so unrelated later sections do not inflate model context.
  const outline = await call('get_page_text', { tabId, selector: '#t-document-range', mode: 'outline' });
  ok(outline.json?.mode === 'outline'
    && (outline.json?.headings || []).some((heading) => heading.text === 'Adding References')
    && (outline.json?.headings || []).some((heading) => heading.text === 'Editing References'),
  'document reading: outline mode returns the heading hierarchy');
  const boundedText = await call('get_page_text', {
    tabId,
    selector: '#t-document-range',
    startHeading: 'Adding References',
    endBeforeHeading: 'Editing References',
    maxChars: 1000
  });
  ok(boundedText.json?.success === true && /Use the connector/.test(boundedText.json?.text || '')
    && !/Editing details/.test(boundedText.json?.text || ''),
  'document reading: heading range excludes unrelated later sections');

  // 7. consent detection reaches the shadow-DOM CMP with acknowledge-only button
  const interr = await call('detect_interruptions', { tabId });
  ok((interr.json?.interruptions || []).some((i) => i.kind === 'cookie-consent'), 'consent: shadow-DOM CMP with "Got it" detected');

  // 8. capture_marked returns an image + marks
  const marked = await call('capture_marked', { tabId, maxMarks: 30 });
  ok(marked.hasImage && (marked.json?.count ?? 0) > 0, `capture_marked: image + ${marked.json?.count} marks`);

  // 9. semantic diff: report:true surfaces newly-appeared actionable elements
  const revealed = await call('click_element', { tabId, query: '^Reveal options$', report: true });
  if (!(/Confirm order/.test(revealed.text) && /"appeared"/.test(revealed.text))) {
    console.log(`       diagnostic: ${JSON.stringify(revealed.json)}`);
  }
  ok(/Confirm order/.test(revealed.text) && /"appeared"/.test(revealed.text), 'consequence report: appeared[] lists newly-revealed buttons');

  // 10. idempotency: repeated keyed click replays
  const addId = findId(scan, /^Add$/) || products[0]?.actionId;
  const k = 'selftest-add-1';
  await call('click_element', { tabId, id: addId, idempotencyKey: k });
  const replay = await call('click_element', { tabId, id: addId, idempotencyKey: k });
  ok(/"replayed"\s*:\s*true/.test(replay.text), 'idempotency: same-key retry replays, not re-executes');

  // 11. human-handoff: condition-based auto-resume (the login-redirect case)
  const handoff = await call('request_human_handoff', { tabId, reason: 'self-test', resumeTextVisible: 'BrowserCTRL self-test fixture' });
  ok(handoff.json?.resumed === true && /condition/.test(handoff.json?.via || ''), `handoff: auto-resumes on a text condition (via ${handoff.json?.via})`);

  // 12. query-first action results carry a copy-safe exact-id template
  const searchField = await call('find_elements', { tabId, query: 'Small-model search' });
  const recommended = searchField.json?.recommendedAction;
  ok(recommended?.tool === 'type_and_submit' && recommended?.arguments?.query === 'Small-model search',
    'small-model: find recommends query-only type_and_submit for a search form');
  ok(typeof searchField.json?.elements?.[0]?.exactIdAction?.arguments?.id === 'string',
    'small-model: exact-id action remains available only as an ambiguity fallback');

  // 13. type+submit is atomic and reports same-page navigation evidence
  const typedAndSubmitted = await call('type_and_submit', {
    tabId,
    query: 'Small-model search',
    text: 'browserctrl',
    navigationTimeoutMs: 500
  });
  ok(typedAndSubmitted.json?.formSubmitted === true, 'small-model: type_and_submit submits containing form atomically');
  ok(typedAndSubmitted.json?.after?.navigationStarted === false && typedAndSubmitted.json?.after?.navigationCompleted === false,
    'small-model: waitForNavigation reports same-page submit honestly');
  const submittedText = await call('get_page_text', { tabId, maxChars: 30000 });
  ok(/Submitted: browserctrl/.test(submittedText.text), 'small-model: atomic submit consequence is visible');

  // 14. press_key supports query targeting, no stale id needed
  const keyed = await call('press_key', { tabId, query: 'Keyboard target', key: 'Escape' });
  ok(keyed.json?.resolvedFromQuery?.query === 'Keyboard target', 'small-model: press_key resolves an element query');
  const keyedText = await call('get_page_text', { tabId, maxChars: 30000 });
  ok(/Escape received/.test(keyedText.text), 'small-model: query-targeted key reached the intended field');

  // 15. A same-document route can render late inside nested open shadow roots.
  // The fixture recreates this component on every load, so this remains valid
  // after the extension/browser is reloaded before running the self-test.
  const shadowSpa = await call('click_element', {
    tabId,
    query: '^Open shadow search$',
    waitForNavigation: true,
    navigationTimeoutMs: 3000
  });
  ok(shadowSpa.json?.after?.navigationCompleted === true && /#shadow-spa-results$/.test(shadowSpa.json?.after?.finalUrl || ''),
    'shadow SPA: query click reports same-document route completion');
  const shadowResult = await call('wait_for_text', { tabId, text: 'No results found', timeoutMs: 3000 });
  ok(shadowResult.json?.success === true,
    'shadow SPA: wait_for_text observes a late nested open-shadow result');
  const shadowText = await call('get_page_text', { tabId, maxChars: 30000 });
  ok(/No results found/.test(shadowText.text) && !/Hidden shadow sentinel/.test(shadowText.text),
    'shadow SPA: get_page_text reads visible nested shadow text and excludes hidden text');
  await call('click_element', { tabId, query: '^Clear shadow search$' });
  const shadowAbsent = await call('wait_for_text', { tabId, text: 'No results found', state: 'absent', timeoutMs: 3000 });
  ok(shadowAbsent.json?.success === true,
    'shadow SPA: wait_for_text absent waits for a nested shadow result to clear');

  // 16. guessed/stale ids return deterministic structured recovery
  const stale = await call('click_element', { tabId, id: 'g-never-infer-2' });
  ok(stale.json?.code === 'ELEMENT_NOT_FOUND'
    && stale.json?.likelyCause === 'stale_or_invented_id'
    && stale.json?.recovery?.recommendedTool === 'find_elements',
  'small-model: ELEMENT_NOT_FOUND carries structured never-guess recovery');

  // 17. query resolution is action-aware: duplicate label/span/icon text does
  // not make set_checkbox ambiguous, and native + ARIA controls are idempotent.
  const checked = await call('set_checkbox', { tabId, query: '^Enable streaming$', checked: true });
  if (checked.json?.success !== true) console.log(`       diagnostic: ${JSON.stringify(checked.json)}`);
  ok(checked.json?.success === true && checked.json?.checked === true && checked.json?.changed === true,
    'action compatibility: set_checkbox ignores duplicate decorative matches');
  const readChecked = await call('read_field_value', { tabId, query: '^Enable streaming$' });
  ok(readChecked.json?.success === true && readChecked.json?.checked === true,
    'action compatibility: read_field_value resolves a styled checkbox proxy to its native control');
  const checkedAgain = await call('set_checkbox', { tabId, query: '^Enable streaming$', checked: true });
  if (checkedAgain.json?.success !== true || checkedAgain.json?.changed !== false) console.log(`       diagnostic: ${JSON.stringify(checkedAgain.json)}`);
  ok(checkedAgain.json?.success === true && checkedAgain.json?.changed === false,
    'action compatibility: native checkbox replay is idempotent');
  const ariaUnchecked = await call('set_checkbox', { tabId, query: '^Enable ARIA streaming$', checked: false });
  ok(ariaUnchecked.json?.success === true && ariaUnchecked.json?.changed === true && ariaUnchecked.json?.checked === false,
    'action compatibility: ARIA switch changes to the requested state');
  const ariaUncheckedAgain = await call('set_checkbox', { tabId, query: '^Enable ARIA streaming$', checked: false });
  ok(ariaUncheckedAgain.json?.success === true && ariaUncheckedAgain.json?.changed === false && ariaUncheckedAgain.json?.checked === false,
    'action compatibility: ARIA switch replay is idempotent');
  const selectValue = await call('read_field_value', { tabId, query: '^Delivery speed$' });
  ok(selectValue.json?.success === true && selectValue.json?.value === 'express',
    'action compatibility: read_field_value query supports selects');
  const editableRecommendation = await call('find_elements', { tabId, query: '^Editable note$' });
  ok(editableRecommendation.json?.recommendedAction?.tool === 'type_text'
    && editableRecommendation.json?.elements?.[0]?.exactIdAction?.tool === 'type_text',
  'action compatibility: role-less contenteditable recommends type_text for query and exact-id paths');
  const typedEditable = await call('type_text', { tabId, query: '^Editable note$', text: 'Updated note' });
  ok(typedEditable.json?.success === true && typedEditable.json?.value === 'Updated note',
    'action compatibility: type_text query supports role-less contenteditable editors');
  const semanticNav = await call('click_element', { tabId, query: '^Target Settings$' });
  ok(semanticNav.json?.success === true && semanticNav.json?.resolvedFromQuery?.label === 'Target Settings',
    'semantic tiers: a direct label match beats nearby/attribute context matches');

  // 17. Semantic actions prefer the executable descendant over ARIA/pointer
  // wrappers, and tracking-only href variants collapse to one destination.
  const wrappedSubmit = await call('type_and_submit', {
    tabId,
    query: '^Wrapped search$',
    text: 'descendant selected',
    navigationTimeoutMs: 500
  });
  ok(wrappedSubmit.json?.success === true && wrappedSubmit.json?.tag !== 'div' && wrappedSubmit.json?.formSubmitted === true,
    'semantic descendants: type_and_submit selects nested editable instead of ARIA wrapper');
  const wrappedText = await call('get_page_text', { tabId, selector: '#wrapped-search-result', maxChars: 500 });
  ok(/Wrapped submitted: descendant selected/.test(wrappedText.text),
    'semantic descendants: nested editable submit reaches the intended form');
  const nativeResult = await call('click_element', { tabId, query: 'Benchmark Result 2026 movie' });
  if (!(nativeResult.json?.success === true && nativeResult.json?.tag === 'a')) {
    console.log(`       diagnostic: ${JSON.stringify(nativeResult.json)}`);
  }
  ok(nativeResult.json?.success === true && nativeResult.json?.tag === 'a',
    'semantic descendants: click prefers native link over pointer result container');
  const trackingDestination = await call('click_element', { tabId, query: '^Tracking Destination$' });
  ok(trackingDestination.json?.success === true && trackingDestination.json?.code !== 'AMBIGUOUS_MATCH',
    'semantic dedup: tracking-only href variants resolve as one destination');

  await call('close_tab', { tabId, confirmSensitive: true }).catch(() => {});
  console.log(`\nself-test: ${pass} passed, ${fail} failed`);
} catch (e) {
  console.error('self-test error:', e.message); fail++;
} finally {
  server.close(); mcp.kill();
  process.exit(fail ? 1 : 0);
}
