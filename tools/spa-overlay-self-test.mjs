// Real Chromium/CDP regression checks, using a fresh temporary browser profile.
// No connection to the user's broker or production tabs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { chromium } from '../headless-provider/node_modules/playwright-core/index.mjs';

const source = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
function extract(name) {
  const start = source.search(new RegExp(`  (?:async )?function ${name}\\(`));
  assert.ok(start >= 0, name);
  const tail = source.slice(start);
  const end = tail.indexOf('\n  }');
  return tail.slice(0, end + 4).trim();
}
const browser = await chromium.launch({
  executablePath: process.env.BROWSERCTRL_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true
});
try {
  for (const scale of [1, 2]) {
    const context = await browser.newContext({ viewport: { width: 900, height: 700 }, deviceScaleFactor: scale });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Accessibility.enable');
    const sandbox = {
      crypto: webcrypto, chrome: { debugger: {} }, Date, Map, performance,
      frameIdOf: (tab) => tab.frame || 0,
      runInPage: async (tab, fn, args) => page.evaluate(`(${fn.toString()})(${JSON.stringify(args[0])})`),
      cdpEnsureAttached: async () => {}, cdpTouch: () => {},
      cdpSend: (_id, method, args) => cdp.send(method, args)
    };
    vm.createContext(sandbox);
    vm.runInContext(`const axTargets = new Map();\n${[
      'pageFindElements', 'pageAxCandidate', 'readAxCandidate', 'resolveAxTarget', 'findElementsWithAccessibility', 'cdpClick', 'probeSensitiveTarget'
    ].map(extract).join('\n')}`, sandbox);
    const tab = { id: 1, url: 'about:blank' };
    const find = (query) => sandbox.findElementsWithAccessibility(tab, { query, limit: 20 });
    for (const mode of ['portal', 'open', 'closed']) {
      await page.setContent('<button id="sidebar">Unassigned</button><main id="host"></main><output id="result"></output>');
      await page.evaluate((mode) => {
        const host = document.querySelector('#host');
        const root = mode === 'portal' ? document.body : host.attachShadow({ mode });
        const menu = document.createElement('div');
        menu.setAttribute('role', 'dialog'); menu.setAttribute('aria-label', 'Assign conversation');
        menu.style.cssText = 'position:fixed;left:250px;top:120px;width:250px;background:white;z-index:20;padding:20px';
        menu.innerHTML = '<div class="row" style="padding:15px">Unassigned</div><div class="row" style="padding:15px">Support Team</div>';
        menu.addEventListener('click', (event) => {
          document.querySelector('#result').textContent = `${event.target.textContent}:${event.isTrusted}`;
          menu.remove();
        });
        root.append(menu);
        window.fixtureMenu = menu;
        document.querySelector('#sidebar').onclick = () => { document.querySelector('#result').textContent = 'WRONG SIDEBAR'; };
      }, mode);
      await page.evaluate(() => { document.body.style.zoom = '1.25'; });
      const result = await find('^Unassigned$');
      assert.equal(result.accessibilityScanned, true, result.accessibilityWarning);
      const first = result.elements[0];
      assert.equal(first.activeOverlay, true, `${mode}: overlay should outrank sidebar`);
      if (mode !== 'closed') {
        sandbox.chrome.debugger = null;
        const domOnly = await find('^Unassigned$');
        assert.equal(domOnly.elements[0].activeOverlay, true, 'DOM-only browser should prefer overlay');
        sandbox.chrome.debugger = {};
        const prep = await page.evaluate(`(${extract('pagePrepareTrustedInput')})(${JSON.stringify({ id: domOnly.elements[0].id, purpose: 'click' })})`);
        assert.equal(prep.success, true);
        assert.equal(prep.coveredBy, null, 'native preparation recognizes open shadow hit targets');
      }
      const ax = result.elements.find((e) => e.source === 'accessibility' && e.activeOverlay);
      if (mode === 'closed') assert.ok(ax, 'closed shadow must have AX handle');
      const chosen = ax || first;
      let target;
      if (chosen.source === 'accessibility') {
        assert.equal(await sandbox.resolveAxTarget({ ...tab, id: 2 }, chosen.id), null, 'tab isolation');
        assert.equal(await sandbox.resolveAxTarget({ ...tab, frame: 1 }, chosen.id), null, 'frame isolation');
        target = await sandbox.resolveAxTarget(tab, chosen.id, true);
      } else {
        target = await page.evaluate(({ id, fn }) => {
          const root = window.fixtureMenu.getRootNode();
          return (0, eval)(`(${fn})`).call(root.querySelector(`[data-browserctrl-id="${id}"]`), null, true);
        }, { id: chosen.id, fn: extract('pageAxCandidate') });
      }
      assert.ok(target, `${mode}: live target`);
      await sandbox.cdpClick(tab.id, target.x, target.y, 1);
      assert.equal(await page.locator('#result').textContent(), 'Unassigned:true', `${mode}: correct trusted click at DPR ${scale}`);
      if (ax) assert.equal(await sandbox.resolveAxTarget(tab, ax.id), null, 'removed node cannot be replayed');
    }
    // Plain prose is never promoted merely because AX can read it.
    await page.setContent('<p>Unassigned</p>');
    assert.equal((await find('^Unassigned$')).elements.length, 0);
    // A closed-root row changes identity while keeping its DOM node.
    await page.setContent('<main id="host"></main>');
    await page.evaluate(() => {
      const root = document.querySelector('#host').attachShadow({ mode: 'closed' });
      root.innerHTML = '<div role="dialog" aria-label="Assign" style="position:fixed;top:50px;left:50px"><div>Unassigned</div></div>';
      window.fixtureRow = root.querySelector('div > div');
    });
    const stale = (await find('^Unassigned$')).elements.find((e) => e.source === 'accessibility');
    assert.ok(stale);
    await page.evaluate(() => {
      const cover = document.createElement('div'); cover.id = 'cover';
      cover.style.cssText = 'position:fixed;inset:0;z-index:999;background:white'; document.body.append(cover);
    });
    assert.equal(await sandbox.resolveAxTarget(tab, stale.id), null, 'covered target cannot be clicked');
    await page.locator('#cover').evaluate((el) => el.remove());
    assert.ok(await sandbox.resolveAxTarget(tab, stale.id), 'uncovered handle is still valid');
    await page.evaluate(() => { window.fixtureRow.textContent = 'Delete account'; });
    assert.equal(await sandbox.resolveAxTarget(tab, stale.id), null, 'changed label invalidates handle');
    const destructive = (await find('^Delete account$')).elements.find((e) => e.source === 'accessibility');
    sandbox.securityConfig = { sensitivePatterns: ['delete'] };
    sandbox.isSensitiveText = (text) => /delete/i.test(text) ? 'delete' : null;
    const gate = await sandbox.probeSensitiveTarget('CLICK', { id: destructive.id }, tab);
    assert.equal(gate.matchedPattern, 'delete', 'AX target passes through sensitive-action gate');
    await page.evaluate(() => { window.fixtureRow.setAttribute('aria-disabled', 'true'); });
    assert.equal((await sandbox.resolveAxTarget(tab, destructive.id)).disabled, true);
    let calls = 0;
    const originalSend = sandbox.cdpSend;
    sandbox.cdpSend = (...args) => { calls++; return originalSend(...args); };
    await sandbox.findElementsWithAccessibility({ ...tab, frame: 1 }, { query: 'Delete', limit: 10 });
    assert.equal(calls, 0, 'frame query must not use top-document AX');
    await page.setContent('<aside><button>Save</button></aside><main id="scope"><button>Save</button></main>');
    const scoped = await sandbox.findElementsWithAccessibility(tab, { query: '^Save$', containerSelector: '#scope', limit: 10 });
    assert.equal(scoped.elements.length, 1, 'scoped discovery excludes the sidebar');
    assert.equal(scoped.accessibilityScanned, false);
    assert.equal(calls, 0, 'scoped discovery does not issue a full-document AX query');
    await context.close();
    console.log(`PASS: portal, open/closed shadow, DOM-only fallback, duplicate labels, trusted clicks, stale/covered/disabled handles, sensitivity gate, tab/frame scope, prose rejection (DPR ${scale}, 125% CSS zoom)`);
  }
} finally { await browser.close(); }
