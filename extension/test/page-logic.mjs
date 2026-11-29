// Page-logic regression suite for BrowserCTRL.
//
//   node extension/test/page-logic.mjs
//
// The functions in extension/background.js that run INSIDE the page are
// serialized standalone by chrome.scripting.executeScript, so they close over
// nothing and depend only on their arguments and the DOM. That makes them
// testable without a browser: this file extracts each one from the source and
// runs it against a hand-built fake DOM.
//
// It is deliberately not a mock of the whole extension — it covers the pure
// measurement and derivation logic, which is where the subtle bugs live (a
// verdict computed from the wrong node, a cursor that silently skips entries,
// an AX subtree dropped along with its ignored parent). Two real bugs were
// caught here before they ever reached a browser: CSS.escape being used inside
// a quoted attribute value, and an invalid selector burning a wait's full
// timeout instead of failing fast.
//
// Extraction is by source markers. If you rename a page function or move the
// comment that follows it, fix the matching slice() call below — a bad marker
// fails loudly at startup rather than silently testing nothing.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '../background.js');
const src = fs.readFileSync(SRC, 'utf8');

function slice(startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  const b = src.indexOf(endMarker, a);
  if (a < 0 || b < 0) throw new Error(`could not slice ${startMarker}`);
  return src.slice(a, b);
}
const scrollSrc = slice('\n  function pageScroll(', '\n  // Structured layout introspection');
const layoutSrc = slice('\n  function pageInspectLayout(', "\n  // Reads the caller's already-validated property list");
const iframeInvSrc = slice('\n  function pageIframeInventory(', '\n  // Enumerate the tab\'s reachable frames');

/* --------------------------------- fake DOM -------------------------------- */

class FakeNode {
  constructor(tagName, opts = {}) {
    this.tagName = tagName.toUpperCase();
    this.id = opts.id || '';
    this.className = opts.className || '';
    this.style = opts.style || {};
    this.clientWidth = opts.clientWidth ?? 1000;
    this.clientHeight = opts.clientHeight ?? 400;
    this.scrollWidth = opts.scrollWidth ?? this.clientWidth;
    this.scrollHeight = opts.scrollHeight ?? this.clientHeight;
    this.scrollTop = opts.scrollTop ?? 0;
    this.scrollLeft = 0;
    this.offsetTop = opts.offsetTop ?? 0;
    this.offsetLeft = 0;
    this.parentElement = null;
    this.children = [];
  }
  appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
  getBoundingClientRect() {
    return { top: this.offsetTop, left: 0, width: this.clientWidth, height: this.clientHeight };
  }
  scrollTo() {}
  scrollBy() {}
  getAttribute(name) { return name === 'class' ? this.className : null; }
}

function buildDom() {
  // <html> -> body -> div.app-runtime-content (block, overflow-y:hidden,
  //   clientHeight 400, scrollHeight 736 => clips 336px)
  //   -> #panel (grew to its content height 736; scrollHeight === clientHeight)
  const html = new FakeNode('html', {
    id: '', className: '', clientHeight: 800, scrollHeight: 800,
    style: { display: 'block', overflowY: 'visible', overflowX: 'visible', position: 'static', height: '800px', width: '1200px', maxHeight: 'none' }
  });
  const body = html.appendChild(new FakeNode('body', {
    clientHeight: 800, scrollHeight: 800,
    style: { display: 'block', overflowY: 'visible', overflowX: 'visible', position: 'static', height: '800px', width: '1200px', maxHeight: 'none' }
  }));
  const runtime = body.appendChild(new FakeNode('div', {
    className: 'app-runtime-content shell',
    clientHeight: 400, scrollHeight: 736, clientWidth: 1000, scrollWidth: 1000,
    style: { display: 'block', overflowY: 'hidden', overflowX: 'hidden', position: 'relative', height: '400px', width: '1000px', maxHeight: 'none' }
  }));
  const panel = runtime.appendChild(new FakeNode('div', {
    id: 'panel',
    clientHeight: 736, scrollHeight: 736, clientWidth: 1000, scrollWidth: 1000,
    style: { display: 'block', overflowY: 'visible', overflowX: 'visible', position: 'static', height: '736px', width: '1000px', maxHeight: 'none' }
  }));
  return { html, body, runtime, panel };
}

function installGlobals(dom, index) {
  globalThis.document = {
    documentElement: dom.html,
    querySelector: (sel) => index[sel] || null,
    querySelectorAll: (sel) => (index[sel] ? [index[sel]] : [])
  };
  globalThis.window = { scrollX: 0, scrollY: 0, innerWidth: 1200, innerHeight: 800, devicePixelRatio: 1, scrollTo() {}, scrollBy() {} };
  globalThis.getComputedStyle = (node) => node.style;
  globalThis.CSS = { escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
}

/* --------------------------------- harness --------------------------------- */

const pageScroll = eval(`(${scrollSrc.trim()})`);
const pageInspectLayout = eval(`(${layoutSrc.trim()})`);

let failures = 0;
const check = (label, cond, detail) => {
  if (cond) { console.log(`  ok  ${label}`); }
  else { failures += 1; console.log(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`); }
};

/* --- Scenario 1: the motivating bug (clipped by a block ancestor) ---------- */
console.log('scenario 1: element grew to content height inside overflow:hidden ancestor');
{
  const dom = buildDom();
  installGlobals(dom, { '#panel': dom.panel, 'div.app-runtime-content.shell': dom.runtime, 'html': dom.html, 'body': dom.body });

  const scroll = pageScroll({ selector: '#panel', deltaY: 500 });
  check('scroll_page still returns the legacy {x,y,maxX,maxY} shape',
    scroll.scroll && scroll.scroll.x === 0 && scroll.scroll.y === 0 && scroll.scroll.maxX === 0 && scroll.scroll.maxY === 0,
    JSON.stringify(scroll.scroll));
  check('scroll_page adds clientHeight/scrollHeight/overflowY',
    scroll.clientHeight === 736 && scroll.scrollHeight === 736 && scroll.overflowY === 'visible');
  check('scroll_page emits the ambiguity hint', typeof scroll.hint === 'string' && /clip/i.test(scroll.hint), scroll.hint);
  check('scroll_page names the clipping ancestor in the hint',
    scroll.hint.includes('<div.app-runtime-content.shell>') && scroll.hint.includes('336px'), scroll.hint);
  check('scroll_page points at inspect_layout', scroll.recommendedNextTool === 'inspect_layout');

  const layout = pageInspectLayout({ selector: '#panel' });
  check('inspect_layout succeeds', layout.success === true);
  check('inspect_layout walks element + ancestors to <html>',
    layout.chain.length === 4 && layout.chain[0].id === 'panel' && layout.chain[3].tag === 'html' && layout.reachedRoot === true,
    layout.chain.map((n) => n.label).join(' < '));
  check('inspect_layout marks the run blocked', layout.blocked === true);
  check('verdict names element, ancestor, display, overflow, and clipped px',
    layout.verdict.includes('<div#panel>')
    && layout.verdict.includes('<div.app-runtime-content.shell>')
    && layout.verdict.includes('block')
    && layout.verdict.includes('overflow-y:hidden')
    && layout.verdict.includes('336px'),
    layout.verdict);
  check('blockingNode carries depth + clipped px', layout.blockingNode?.depth === 1 && layout.blockingNode?.clippedPx === 336);
  check('no scroll container reported', layout.scrollContainer === null);
  check('derived flags: ancestor clips, nothing scrolls',
    layout.chain[1].clipsChildrenY === true && layout.chain.every((n) => n.scrollableY === false));
  check('recommendation steers to viewport emulation, not more scrolling',
    /set_viewport_emulation/.test(layout.recommendation) && !/scroll_page \{/.test(layout.recommendation),
    layout.recommendation);
  console.log(`  verdict: ${layout.verdict}`);
}

/* --- Scenario 2: a real scroll container nearer than any clipper ----------- */
console.log('scenario 2: a genuine scroll container exists');
{
  const dom = buildDom();
  dom.runtime.style.overflowY = 'auto';           // now scrollable, not clipping
  installGlobals(dom, { '#panel': dom.panel, 'div.app-runtime-content.shell': dom.runtime, 'html': dom.html, 'body': dom.body });

  const layout = pageInspectLayout({ selector: '#panel' });
  check('not blocked', layout.blocked === false);
  check('scrollContainer identified with a usable selectorHint',
    layout.scrollContainer?.selectorHint === 'div.app-runtime-content.shell' && layout.scrollContainer?.maxY === 336,
    JSON.stringify(layout.scrollContainer));
  check('verdict describes the scroll container', /nearest scroll container/.test(layout.verdict), layout.verdict);
  check('recommendation hands back a scroll_page call',
    layout.recommendation.includes('scroll_page') && layout.recommendation.includes('div.app-runtime-content.shell'),
    layout.recommendation);
  console.log(`  verdict: ${layout.verdict}`);
}

/* --- Scenario 3: nearest-wins (scroller inside the clipper) ---------------- */
console.log('scenario 3: a scroll container sits BELOW the clipper — content is reachable');
{
  const dom = buildDom();
  // panel itself scrolls; runtime still clips.
  dom.panel.style.overflowY = 'auto';
  dom.panel.clientHeight = 300;
  dom.panel.scrollHeight = 736;
  installGlobals(dom, { '#panel': dom.panel, 'div.app-runtime-content.shell': dom.runtime, 'html': dom.html, 'body': dom.body });

  const layout = pageInspectLayout({ selector: '#panel' });
  check('nearest scroller (depth 0) beats the farther clipper (depth 1)',
    layout.blocked === false && layout.scrollContainer?.depth === 0, layout.verdict);
  console.log(`  verdict: ${layout.verdict}`);
}

/* --- Scenario 4: nothing scrolls, nothing clips ---------------------------- */
console.log('scenario 4: everything fits');
{
  const dom = buildDom();
  dom.runtime.clientHeight = 736;
  dom.runtime.scrollHeight = 736;
  installGlobals(dom, { '#panel': dom.panel, 'div.app-runtime-content.shell': dom.runtime, 'html': dom.html, 'body': dom.body });

  const layout = pageInspectLayout({ selector: '#panel' });
  check('no clipper, no scroller, not blocked',
    layout.blocked === false && layout.scrollContainer === null && /Nothing in the inspected chain/.test(layout.verdict),
    layout.verdict);
  console.log(`  verdict: ${layout.verdict}`);
}

/* --- Scenario 5: error paths ---------------------------------------------- */
console.log('scenario 5: error paths');
{
  const dom = buildDom();
  installGlobals(dom, { '#panel': dom.panel });
  const missing = pageInspectLayout({ selector: '#nope' });
  check('missing element -> ELEMENT_NOT_FOUND', missing.success === false && missing.code === 'ELEMENT_NOT_FOUND');

  globalThis.document.querySelector = () => { throw new Error('bad selector'); };
  const bad = pageInspectLayout({ selector: ':::' });
  check('invalid selector -> INVALID_SELECTOR', bad.success === false && bad.code === 'INVALID_SELECTOR');
}

/* --- Scenario 6: maxAncestors truncation ----------------------------------- */
console.log('scenario 6: maxAncestors cap');
{
  const dom = buildDom();
  installGlobals(dom, { '#panel': dom.panel, 'div.app-runtime-content.shell': dom.runtime });
  const layout = pageInspectLayout({ selector: '#panel', maxAncestors: 1 });
  check('chain capped at element + 1 ancestor', layout.chain.length === 2, String(layout.chain.length));
  check('truncation reported', layout.truncated === true && layout.reachedRoot === false);
  check('maxAncestors echoed', layout.maxAncestors === 1);
}

/* --- Scenario 7: iframe inventory (v2.37 frame targeting) ----------------- */
console.log('scenario 7: top-document iframe inventory');
{
  const pageIframeInventory = eval(`(${iframeInvSrc.trim()})`);
  const mk = (opts) => {
    const n = new FakeNode('iframe', opts);
    n.attrs = opts.attrs || {};
    n.name = opts.name || '';
    n.title = opts.title || '';
    n.getAttribute = (k) => (k === 'class' ? n.className : (n.attrs[k] ?? null));
    return n;
  };
  const withId = mk({ id: 'checkout', attrs: { src: '/pay' }, clientWidth: 400, clientHeight: 300, offsetTop: 100 });
  const withName = mk({ name: 'ad-slot', attrs: { src: 'https://ads.example/x' }, clientWidth: 300, clientHeight: 250 });
  const bare = mk({ attrs: { src: 'https://widget.example/w', sandbox: 'allow-forms' }, clientWidth: 200, clientHeight: 100 });
  const nodes = [withId, withName, bare];

  globalThis.document = {
    documentElement: new FakeNode('html'),
    querySelectorAll: (sel) => {
      if (sel === 'iframe, frame') return nodes;
      if (sel === '#checkout') return [withId];
      if (sel === 'iframe[name="ad-slot"]') return [withName];
      if (sel === 'iframe[src="https://widget.example/w"]') return [bare];
      if (sel === 'iframe:nth-of-type(3)') return [bare];
      return [];
    },
    querySelector: () => null
  };
  globalThis.location = { href: 'https://shop.example/cart' };
  globalThis.CSS = { escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };

  const inv = pageIframeInventory();
  check('inventory covers every iframe element', inv.length === 3);
  check('id wins as the selector hint', inv[0].selectorHint === '#checkout', inv[0].selectorHint);
  check('relative src is resolved against the page URL',
    inv[0].src === 'https://shop.example/pay', inv[0].src);
  check('name is used when there is no id', inv[1].selectorHint === 'iframe[name="ad-slot"]', inv[1].selectorHint);
  check('src attribute selector used when there is no id or name',
    inv[2].selectorHint === 'iframe[src="https://widget.example/w"]', inv[2].selectorHint);
  check('sandbox attribute is surfaced', inv[2].sandbox === 'allow-forms');
  check('geometry is reported for frame picking',
    inv[0].rect.width === 400 && inv[0].rect.height === 300 && inv[0].rect.top === 100,
    JSON.stringify(inv[0].rect));
}

/* --- Scenario 8: computed-style read + element rect (v2.37) --------------- */
console.log('scenario 8: computed style and element rect');
{
  const pageComputedStyle = eval(`(${slice('\n  function pageComputedStyle(', '\n  // Document-relative geometry').trim()})`);
  const pageElementRect = eval(`(${slice('\n  function pageElementRect(', '\n  // One structured-predicate wait').trim()})`);

  const el = new FakeNode('button', {
    id: 'buy', className: 'btn primary',
    clientWidth: 120, clientHeight: 40, offsetTop: 500,
    style: { display: 'inline-flex', color: 'rgb(255, 255, 255)', visibility: 'visible', opacity: '1', '--brand': '#0055ff' }
  });
  el.style.getPropertyValue = (p) => el.style[p] ?? '';
  globalThis.document = { querySelectorAll: (s) => (s === '#buy' ? [el] : []), querySelector: () => null, documentElement: new FakeNode('html') };
  globalThis.window = { scrollX: 0, scrollY: 300, innerWidth: 1200, innerHeight: 800, devicePixelRatio: 2 };
  globalThis.getComputedStyle = (n) => n.style;

  const cs = pageComputedStyle({ selector: '#buy', properties: ['display', 'color', '--brand'], index: 0 });
  check('computed style returns requested properties',
    cs.styles.display === 'inline-flex' && cs.styles.color === 'rgb(255, 255, 255)', JSON.stringify(cs.styles));
  check('custom properties are readable', cs.styles['--brand'] === '#0055ff');
  check('rendered/visible derived', cs.rendered === true && cs.visible === true);
  check('identity reported', cs.tag === 'button' && cs.id === 'buy' && cs.classes.join(' ') === 'btn primary');

  const miss = pageComputedStyle({ selector: '#nope', properties: ['display'] });
  check('missing element -> ELEMENT_NOT_FOUND', miss.success === false && miss.code === 'ELEMENT_NOT_FOUND');

  const rect = pageElementRect({ selector: '#buy', padding: 10, scrollIntoView: false });
  check('rect is page-space (viewport rect + scroll offset) with padding applied',
    rect.clip.x === 0 && rect.clip.y === 500 + 300 - 10 && rect.clip.width === 140 && rect.clip.height === 60,
    JSON.stringify(rect.clip));

  const zero = new FakeNode('span', { clientWidth: 0, clientHeight: 0, style: { display: 'none', visibility: 'visible' } });
  globalThis.document.querySelectorAll = (s) => (s === '#hidden' ? [zero] : []);
  const zres = pageElementRect({ selector: '#hidden', scrollIntoView: false });
  check('zero-size element -> ELEMENT_NOT_RENDERED, not an empty PNG',
    zres.success === false && zres.code === 'ELEMENT_NOT_RENDERED');
}

/* --- Scenario 9: structured waits (v2.37) --------------------------------- */
console.log('scenario 9: structured predicate waits');
{
  const pageWaitForCondition = eval(`(${slice('\n  function pageWaitForCondition(', '\n  function pageHover(').trim()})`);

  // Minimal timer/observer environment.
  globalThis.MutationObserver = class { observe() {} disconnect() {} };

  const node = new FakeNode('div', { id: 'panel', style: { opacity: '0' } });
  node.attrs = { 'aria-busy': 'true' };
  node.hasAttribute = (k) => k in node.attrs;
  node.getAttribute = (k) => node.attrs[k] ?? null;
  node.style.getPropertyValue = (p) => node.style[p] ?? '';
  globalThis.getComputedStyle = (n) => n.style;
  // Model the browser: querySelectorAll THROWS on a malformed selector.
  const qsa = (s) => {
    if (!/^[.#]?[\w[\]="'-]+$/.test(s)) throw new Error(`'${s}' is not a valid selector`);
    return s === '#panel' ? [node] : [];
  };
  globalThis.document = { querySelectorAll: qsa, documentElement: new FakeNode('html') };

  // aria-busy flips to false shortly after the wait starts.
  setTimeout(() => { node.attrs['aria-busy'] = 'false'; }, 120);
  const attr = await pageWaitForCondition({ kind: 'attribute', selector: '#panel', attribute: 'aria-busy', equals: 'false', timeoutMs: 3000, pollMs: 50 });
  check('wait_for_attribute resolves when the attribute reaches the value',
    attr.success === true && attr.observed.value === 'false', JSON.stringify(attr));

  // A style transition that fires no DOM mutation is exactly the case the
  // backstop poll exists for.
  setTimeout(() => { node.style.opacity = '1'; }, 120);
  const style = await pageWaitForCondition({ kind: 'style', selector: '#panel', properties: { opacity: '1' }, timeoutMs: 3000, pollMs: 50 });
  check('wait_for_style_match resolves on a mutation-free style change',
    style.success === true && style.observed.opacity === '1', JSON.stringify(style));

  const timedOut = await pageWaitForCondition({ kind: 'attribute', selector: '#panel', attribute: 'aria-busy', equals: 'never', timeoutMs: 250, pollMs: 50 });
  check('timeout reports WAIT_TIMEOUT and the value actually observed',
    timedOut.success === false && timedOut.code === 'WAIT_TIMEOUT' && timedOut.observed.value === 'false',
    JSON.stringify(timedOut));

  // count_stable: grow the list, then let it settle.
  let rows = 3;
  globalThis.document.querySelectorAll = (s) => { qsa(s); return s === '.row' ? new Array(rows).fill(node) : (s === '#panel' ? [node] : []); };
  setTimeout(() => { rows = 8; }, 80);
  const stable = await pageWaitForCondition({ kind: 'count_stable', selector: '.row', stableForMs: 200, minCount: 5, timeoutMs: 4000, pollMs: 40 });
  check('wait_for_count_stable waits out growth then settles above minCount',
    stable.success === true && stable.observed.count === 8, JSON.stringify(stable));

  rows = 2;
  const belowMin = await pageWaitForCondition({ kind: 'count_stable', selector: '.row', stableForMs: 150, minCount: 5, timeoutMs: 400, pollMs: 40 });
  check('stable-but-below-minCount does NOT satisfy the wait',
    belowMin.success === false && belowMin.observed.count === 2, JSON.stringify(belowMin));

  const badSel = await pageWaitForCondition({ kind: 'value', selector: ':::', timeoutMs: 300 });
  check('invalid selector fails fast rather than burning the timeout',
    badSel.success === false && badSel.code === 'INVALID_SELECTOR');
  const badRx = await pageWaitForCondition({ kind: 'value', selector: '#panel', matches: '([', timeoutMs: 300 });
  check('invalid regex is rejected as INVALID_ARGS', badRx.success === false && badRx.code === 'INVALID_ARGS');
}

/* --- Scenario 10: console cursor / clear / eviction (v2.37) --------------- */
console.log('scenario 10: read_console cursor semantics');
{
  const pageGetLogs = eval(`(${slice('\n  function pageGetLogs(', '\n  // Read the network ring buffer').trim()})`);

  const mkBuf = (n, startSeq = 1) => {
    const b = [];
    for (let i = 0; i < n; i += 1) {
      b.push({ seq: startSeq + i, level: i % 3 === 0 ? 'error' : 'log', ts: 1000 + i, text: `msg ${startSeq + i}`, stack: '    at f (x.js:1:1)' });
    }
    return b;
  };

  globalThis.window = { __wcLogs: mkBuf(10), __wcLogSeq: 10, __wcLogTotal: 10 };
  let r = pageGetLogs({ limit: 50 });
  check('reports lastSeq and oldestSeq', r.lastSeq === 10 && r.oldestSeq === 1, JSON.stringify({ l: r.lastSeq, o: r.oldestSeq }));
  check('stacks stripped unless asked', r.entries.every((e) => !('stack' in e)));
  r = pageGetLogs({ limit: 50, includeStack: true });
  check('includeStack returns traces', r.entries.every((e) => typeof e.stack === 'string'));

  r = pageGetLogs({ sinceSeq: 7, limit: 50 });
  check('cursor returns only newer entries',
    r.entries.length === 3 && r.entries[0].seq === 8, JSON.stringify(r.entries.map((e) => e.seq)));
  check('no false eviction warning when the cursor is current', !r.droppedBeforeCursor);

  r = pageGetLogs({ sinceSeq: 7, level: 'error', limit: 50 });
  check('level filter composes with the cursor', r.entries.every((e) => e.level === 'error'));

  r = pageGetLogs({ sinceSeq: 7, pattern: 'msg 9', limit: 50 });
  check('pattern filter composes with the cursor', r.entries.length === 1 && r.entries[0].seq === 9);
  r = pageGetLogs({ pattern: '([' });
  check('invalid pattern rejected', r.success === false && r.code === 'INVALID_ARGS');

  // Ring buffer evicted 1..40; a stale cursor at 5 must be told it fell behind.
  globalThis.window = { __wcLogs: mkBuf(10, 41), __wcLogSeq: 50, __wcLogTotal: 50 };
  r = pageGetLogs({ sinceSeq: 5, limit: 50 });
  check('stale cursor reports how many entries were lost',
    r.droppedBeforeCursor === 35 && /evicted/.test(r.note || ''), JSON.stringify({ d: r.droppedBeforeCursor }));

  // Legacy page buffer (pre-2.37, no seq) must still page.
  const legacy = [{ level: 'log', ts: 1, text: 'a' }, { level: 'error', ts: 2, text: 'b' }];
  globalThis.window = { __wcLogs: legacy };
  r = pageGetLogs({ limit: 50 });
  check('legacy entries get synthesized sequence numbers',
    r.entries.length === 2 && r.entries.every((e) => typeof e.seq === 'number' && e.seqSynthesized === true),
    JSON.stringify(r.entries));

  // clear truncates in place (the page holds the same array reference).
  const live = mkBuf(5);
  globalThis.window = { __wcLogs: live, __wcLogSeq: 5, __wcLogTotal: 5 };
  r = pageGetLogs({ limit: 50, clear: true });
  check('clear empties the buffer in place', r.cleared === true && live.length === 0 && r.entries.length === 5);

  globalThis.window = {};
  r = pageGetLogs({});
  check('absent buffer reports supported:false and points at the cdp source',
    r.supported === false && /source:"cdp"/.test(r.note));
}

/* --- Scenario 11: accessibility-tree flattening (v2.37) ------------------- */
console.log('scenario 11: AX tree flattening');
{
  // flattenAxTree runs in the service worker (not a serialized page function),
  // so it legitimately closes over the module-scope property allowlist; the
  // harness evaluates both together.
  const axConst = slice('\n  const AX_INTERESTING_PROPERTIES', '\n  function flattenAxTree(');
  const axFn = slice('\n  function flattenAxTree(', '\n  /* ------');
  const flattenAxTree = eval(`(() => { ${axConst}\n${axFn}\n return flattenAxTree; })()`);

  // root -> [ignored wrapper -> button, heading], plus a roleless node.
  const nodes = [
    { nodeId: '1', role: { value: 'WebArea' }, name: { value: 'Checkout' }, childIds: ['2', '4', '5'] },
    { nodeId: '2', ignored: true, role: { value: 'none' }, childIds: ['3'] },
    { nodeId: '3', role: { value: 'button' }, name: { value: 'Pay now' }, properties: [
      { name: 'disabled', value: { value: true } },
      { name: 'focusable', value: { value: true } },
      { name: 'irrelevant', value: { value: 'x' } }
    ] },
    { nodeId: '4', role: { value: 'heading' }, name: { value: 'Order summary' }, properties: [{ name: 'level', value: { value: 2 } }] },
    { nodeId: '5', childIds: [] }
  ];

  const flat = flattenAxTree(nodes, { maxNodes: 100 });
  check('single root detected', flat.tree.length === 1 && flat.tree[0].role === 'WebArea', JSON.stringify(flat.tree.map((n) => n.role)));
  const kids = flat.tree[0].children || [];
  check('ignored wrapper dropped but its child KEPT (no lost subtree)',
    kids.length === 2 && kids[0].role === 'button' && kids[0].name === 'Pay now',
    JSON.stringify(kids.map((k) => k.role)));
  check('interesting properties surfaced', kids[0].disabled === true && kids[0].focusable === true);
  check('uninteresting properties dropped', !('irrelevant' in kids[0]));
  check('heading level kept', kids[1].role === 'heading' && kids[1].level === 2);
  check('roleless node dropped under interestingOnly', kids.length === 2);
  check('node count reported', flat.nodeCount === 3 && flat.truncated === false, JSON.stringify({ n: flat.nodeCount }));

  const raw = flattenAxTree(nodes, { maxNodes: 100, interestingOnly: false });
  check('interestingOnly:false keeps the roleless node',
    (raw.tree[0].children || []).length === 3, JSON.stringify((raw.tree[0].children || []).length));

  const capped = flattenAxTree(nodes, { maxNodes: 2 });
  check('maxNodes truncates and says so', capped.truncated === true && capped.nodeCount <= 2);

  // A cycle in childIds must not hang the walk.
  const cyclic = [
    { nodeId: 'a', role: { value: 'main' }, childIds: ['b'] },
    { nodeId: 'b', role: { value: 'group' }, childIds: ['a'] }
  ];
  const c = flattenAxTree(cyclic, { maxNodes: 50 });
  check('cyclic childIds terminate instead of hanging', c.nodeCount <= 2, JSON.stringify(c.nodeCount));
}

/* --- Scenario 12: read_network filters and summary (v2.37 sweep) ---------- */
console.log('scenario 12: read_network ergonomics');
{
  const pageReadNetwork = eval(`(${slice('\n  function pageReadNetwork(', '\n  // Wait for visible page text').trim()})`);

  const net = [
    { seq: 1, kind: 'fetch', method: 'GET', url: '/api/a', status: 200, ok: true, durationMs: 40, bodySnippet: '{"a":1}' },
    { seq: 2, kind: 'fetch', method: 'POST', url: '/api/b', status: 500, ok: false, durationMs: 120, bodySnippet: 'err' },
    { seq: 3, kind: 'xhr', method: 'GET', url: '/static/x.png', status: 404, ok: false, durationMs: 15 },
    { seq: 4, kind: 'fetch', method: 'GET', url: 'https://third.party/beacon', error: 'Failed to fetch', durationMs: 5 },
    { seq: 5, kind: 'fetch', method: 'GET', url: '/api/slow', status: 200, ok: true, durationMs: 4200 }
  ];
  globalThis.window = { __wcNet: net, __wcNetSeq: 5, __wcNetTotal: 5 };

  let r = pageReadNetwork({ limit: 50 });
  check('network summary counts failures across statuses and transport errors',
    r.summary.total === 5 && r.summary.failed === 3, JSON.stringify(r.summary));
  check('status classes bucketed, transport failure separate',
    r.summary.byStatusClass['2xx'] === 2 && r.summary.byStatusClass['5xx'] === 1
    && r.summary.byStatusClass['4xx'] === 1 && r.summary.byStatusClass.failed === 1,
    JSON.stringify(r.summary.byStatusClass));
  check('slowest reported', r.summary.slowestMs === 4200);

  r = pageReadNetwork({ onlyErrors: true, limit: 50 });
  check('onlyErrors catches 4xx, 5xx AND transport failures with no status',
    r.entries.length === 3 && r.entries.some((e) => e.error === 'Failed to fetch'),
    JSON.stringify(r.entries.map((e) => e.status ?? e.error)));

  r = pageReadNetwork({ slowerThanMs: 1000, limit: 50 });
  check('slowerThanMs isolates the latency outlier', r.entries.length === 1 && r.entries[0].url === '/api/slow');

  r = pageReadNetwork({ sinceSeq: 3, limit: 50 });
  check('network cursor returns only newer requests',
    r.entries.length === 2 && r.entries[0].seq === 4 && r.lastSeq === 5);

  r = pageReadNetwork({ includeBodies: false, limit: 50 });
  check('includeBodies:false strips response snippets', r.entries.every((e) => !('bodySnippet' in e)));

  r = pageReadNetwork({ minStatus: 400, maxStatus: 499, limit: 50 });
  check('status range filter works', r.entries.length === 1 && r.entries[0].status === 404);

  globalThis.window = { __wcNet: net.slice(3), __wcNetSeq: 5, __wcNetTotal: 5 };
  r = pageReadNetwork({ sinceSeq: 1, limit: 50 });
  check('stale network cursor reports eviction', r.droppedBeforeCursor === 2, JSON.stringify(r.droppedBeforeCursor));

  r = pageReadNetwork({ urlPattern: '([' });
  check('invalid urlPattern rejected', r.success === false && r.code === 'INVALID_ARGS');
}

/* --- Scenario 13: composed open-shadow SPA text + fingerprints ------------ */
console.log('scenario 13: open-shadow SPA text and reactive waits');
{
  const pageSnapshot = eval(`(${slice('\n  function pageSnapshot(', '\n  function pageScroll(').trim()})`);
  const pageGetText = eval(`(${slice('\n  function pageGetText(', '\n  function pageExtractFacts(').trim()}\n)`);
  const pageWaitForText = eval(`(${slice('\n  function pageWaitForText(', '\n  // Set many fields').trim()})`);
  const pageAfterState = eval(`(${slice('\n  function pageAfterState(', '\n  // Prepares an element').trim()})`);

  const allDescendants = (root) => {
    const out = [];
    const visit = (node) => {
      for (const child of node.childNodes || []) {
        if (child.nodeType !== 1) continue;
        out.push(child);
        visit(child); // deliberately does not cross child.shadowRoot
      }
    };
    visit(root);
    return out;
  };
  const matches = (node, query) => query.split(',').some((part) => {
    const q = part.trim();
    if (q === '*') return true;
    if (q.startsWith('#')) return node.id === q.slice(1);
    if (q === 'main' || q === 'article' || q === 'button' || q === 'output') return node.tagName.toLowerCase() === q;
    return q === 'iframe' || q === 'frame' ? node.tagName.toLowerCase() === q : false;
  });
  const queryAll = (root, query) => allDescendants(root).filter((node) => matches(node, query));
  class TestRoot {
    constructor(host = null) { this.nodeType = 11; this.host = host; this.childNodes = []; }
    appendChild(child) {
      child.parentNode = this;
      child.parentElement = null;
      child._root = this;
      this.childNodes.push(child);
      return child;
    }
    querySelectorAll(query) { return queryAll(this, query); }
    querySelector(query) { return this.querySelectorAll(query)[0] || null; }
  }
  class TestElement {
    constructor(tag, { id = '', style = {}, text = '' } = {}) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.style = { display: 'block', visibility: 'visible', opacity: '1', ...style };
      this.childNodes = [];
      this.parentElement = null;
      this.parentNode = null;
      this._root = null;
      this.shadowRoot = null;
      this.innerText = text;
      this.value = '';
    }
    appendChild(child) {
      child.parentNode = this;
      child.parentElement = this;
      child._root = this._root;
      this.childNodes.push(child);
      return child;
    }
    attachShadow() { this.shadowRoot = new TestRoot(this); return this.shadowRoot; }
    querySelectorAll(query) { return queryAll(this, query); }
    querySelector(query) { return this.querySelectorAll(query)[0] || null; }
    getRootNode() { return this._root; }
    getAttribute(name) { return name === 'id' ? this.id : null; }
    getBoundingClientRect() { return { top: 0, bottom: 30, left: 0, right: 120, width: 120, height: 30 }; }
  }
  const text = (value) => ({ nodeType: 3, nodeValue: value, textContent: value });
  const html = new TestElement('html');
  const body = html.appendChild(new TestElement('body'));
  const visibleHost = body.appendChild(new TestElement('div', { id: 'spa-host' }));
  const visibleRoot = visibleHost.attachShadow({ mode: 'open' });
  const main = visibleRoot.appendChild(new TestElement('main'));
  const result = main.appendChild(new TestElement('output', { id: 'shadow-result' }));
  result.appendChild(text('No results found'));
  main.appendChild(new TestElement('button', { text: 'Retry search' }));
  const nestedHost = main.appendChild(new TestElement('div', { id: 'nested-host' }));
  const nestedRoot = nestedHost.attachShadow({ mode: 'open' });
  const nested = nestedRoot.appendChild(new TestElement('section'));
  nested.appendChild(new TestElement('button', { text: 'Nested action' }));
  const lateHost = main.appendChild(new TestElement('div', { id: 'late-host' }));
  const hiddenHost = body.appendChild(new TestElement('div', { id: 'opacity-hidden-host', style: { opacity: '0' } }));
  const hiddenRoot = hiddenHost.attachShadow({ mode: 'open' });
  const hidden = hiddenRoot.appendChild(new TestElement('section', { id: 'hidden-shadow-result' }));
  hidden.appendChild(text('Opacity hidden sentinel'));
  hiddenRoot.appendChild(new TestElement('button', { text: 'Hidden action' }));
  const observers = [];
  globalThis.MutationObserver = class {
    constructor(callback) { this.callback = callback; this.roots = new Set(); observers.push(this); }
    observe(root) { this.roots.add(root); }
    disconnect() { this.roots.clear(); }
  };
  const emit = (root) => { for (const observer of observers) if (observer.roots.has(root)) observer.callback([]); };
  globalThis.document = {
    nodeType: 9,
    documentElement: html,
    body,
    title: 'shadow test',
    readyState: 'complete',
    characterSet: 'UTF-8',
    forms: [],
    links: [],
    querySelectorAll: (query) => queryAll({ childNodes: [html] }, query),
    querySelector(query) { return this.querySelectorAll(query)[0] || null; }
  };
  globalThis.window = {
    scrollX: 0, scrollY: 0, innerWidth: 1200, innerHeight: 800, devicePixelRatio: 1,
    __wcLogs: [], __wcScanned: false,
    getComputedStyle: (node) => node.style
  };
  globalThis.location = { href: 'https://fixture.test/#shadow-results' };
  globalThis.getComputedStyle = (node) => node.style;

  const read = pageGetText({ maxChars: 1000 });
  check('default text extraction finds a main inside an open shadow root', /No results found/.test(read.text), read.text);
  const scoped = pageGetText({ selector: '#shadow-result', maxChars: 1000 });
  check('selector-scoped text stays within the matching open-shadow subtree', scoped.text === 'No results found', scoped.text);
  const shadowDocumentHost = main.appendChild(new TestElement('section', { id: 'shadow-document' }));
  const shadowDocument = shadowDocumentHost.attachShadow({ mode: 'open' });
  const shadowIntro = shadowDocument.appendChild(new TestElement('h2'));
  shadowIntro.appendChild(text('Shadow reference guide'));
  const shadowStart = shadowDocument.appendChild(new TestElement('h3'));
  shadowStart.appendChild(text('Adding shadow references'));
  shadowDocument.appendChild(new TestElement('p')).appendChild(text('Use the shadow connector here.'));
  const shadowEnd = shadowDocument.appendChild(new TestElement('h3'));
  shadowEnd.appendChild(text('Editing shadow references'));
  shadowDocument.appendChild(new TestElement('p')).appendChild(text('Later shadow details must stay out of the range.'));
  const shadowOutline = pageGetText({ selector: '#shadow-document', mode: 'outline' });
  const shadowRange = pageGetText({
    selector: '#shadow-document',
    startHeading: 'Adding shadow references',
    endBeforeHeading: 'Editing shadow references',
    maxChars: 1000
  });
  check('shadow document outline and heading range preserve merged extraction semantics',
    shadowOutline.headings?.some((heading) => heading.text === 'Adding shadow references')
      && shadowOutline.headings?.some((heading) => heading.text === 'Editing shadow references')
      && /Use the shadow connector here/.test(shadowRange.text || '')
      && !/Later shadow details/.test(shadowRange.text || ''),
    JSON.stringify({ shadowOutline, shadowRange }));
  result.childNodes[0].nodeValue = 'No\n  results found';
  const normalizedWait = await pageWaitForText({ text: 'No results found', timeoutMs: 100 });
  check('text waits normalize source whitespace like visible text reads', normalizedWait.success === true);
  result.childNodes[0].nodeValue = 'No results found';
  const hiddenRead = pageGetText({ selector: '#hidden-shadow-result', maxChars: 1000 });
  check('selector inside an opacity-hidden shadow host does not leak text', hiddenRead.text === '', hiddenRead.text);
  const snapshot = pageSnapshot({ includeViewport: false, includeScroll: false, includeActiveTab: false });
  const after = pageAfterState({ sinceTs: Date.now(), diff: false });
  check('snapshot and action fingerprints agree over the composed visible tree',
    snapshot.fingerprint.textHash === after.fingerprint.textHash && snapshot.fingerprint.interactiveCount === after.fingerprint.interactiveCount,
    JSON.stringify({ snapshot: snapshot.fingerprint, after: after.fingerprint }));
  result.childNodes[0].nodeValue = 'Shadow result rerendered';
  const afterVisibleRerender = pageSnapshot({ includeViewport: false, includeScroll: false, includeActiveTab: false });
  check('shadow-only visible text changes the snapshot fingerprint',
    afterVisibleRerender.fingerprint.textHash !== snapshot.fingerprint.textHash);
  hidden.childNodes[0].nodeValue = 'Changed hidden sentinel';
  const afterHiddenRerender = pageSnapshot({ includeViewport: false, includeScroll: false, includeActiveTab: false });
  check('shadow-only hidden text does not change the snapshot fingerprint',
    afterHiddenRerender.fingerprint.textHash === afterVisibleRerender.fingerprint.textHash);
  result.childNodes[0].nodeValue = 'No results found';

  const lateWait = pageWaitForText({ text: 'Late shadow result', timeoutMs: 1200 });
  setTimeout(() => {
    const lateRoot = lateHost.attachShadow({ mode: 'open' });
    lateRoot.appendChild(new TestElement('output')).appendChild(text('Late shadow result'));
    // attachShadow itself does not mutate the light DOM; the wait's interval
    // must discover this root before a future mutation can wake it directly.
  }, 80);
  const late = await lateWait;
  check('wait_for_text discovers a late-attached open shadow root', late.success === true && late.waitedMs >= 350, JSON.stringify(late));

  const absentWait = pageWaitForText({ text: 'No results found', state: 'absent', timeoutMs: 1000 });
  setTimeout(() => { result.childNodes[0].nodeValue = ''; emit(visibleRoot); }, 120);
  const absent = await absentWait;
  check('wait_for_text absent waits for visible shadow text to disappear', absent.success === true && absent.waitedMs >= 100, JSON.stringify(absent));

  const oversized = body.appendChild(new TestElement('div'));
  oversized.appendChild(text('x'.repeat(200001)));
  oversized.id = 'oversized-text';
  const boundedRead = pageGetText({ selector: '#oversized-text', maxChars: 100 });
  check('bounded text read reports numeric lower bound and explicit truncation',
    boundedRead.text.length === 100 && boundedRead.truncated === true
      && boundedRead.totalCharsExact === false && boundedRead.totalChars >= boundedRead.text.length,
    JSON.stringify(boundedRead));
  const truncatedAbsent = await pageWaitForText({ text: 'never present', state: 'absent', timeoutMs: 100 });
  check('bounded absent wait refuses to certify absence after a truncated scan',
    truncatedAbsent.success === false && truncatedAbsent.scanTruncated === true, JSON.stringify(truncatedAbsent));
  const longDocument = main.appendChild(new TestElement('section', { id: 'long-document' }));
  for (let i = 0; i < 30001; i++) longDocument.appendChild(new TestElement('span'));
  longDocument.appendChild(new TestElement('h2')).appendChild(text('Beyond scan boundary'));
  const boundedOutline = pageGetText({ selector: '#long-document', mode: 'outline' });
  const boundedRange = pageGetText({ selector: '#long-document', startHeading: 'Beyond scan boundary' });
  check('heading node bound reports incomplete outline and refuses false not-found',
    boundedOutline.truncated === true && boundedOutline.scanTruncated === true
      && boundedRange.success === false && boundedRange.code === 'SCAN_TRUNCATED');
}

console.log(failures === 0 ? '\nALL PAGE-LOGIC CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
