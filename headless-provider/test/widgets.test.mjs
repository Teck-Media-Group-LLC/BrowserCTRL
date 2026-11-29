// Real headless Chrome against hand-written widget DOM shapes.
// Synthetic click and typing are the extension page functions, evaluated in the page:
// the headless provider cannot load the extension service worker.
// Trusted typing is Playwright keyboard.insertText and locator.fill, the same real input
// the headless TYPE path uses. Playwright clicks stay real input and are not reimplemented.
// Offline only: 127.0.0.1 fixtures. Skips when no Chrome/Chromium executable is installed.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { discoverBrowserExecutable } from '../src/browserDiscovery.js';
import { findMatches, scanElements } from '../src/elements.js';
import { pageSitePlugin } from '../src/sitePluginPage.js';

const fixturesDir = path.dirname(fileURLToPath(new URL('../../tools/fixtures/widgets/tiptap.html', import.meta.url)));
const background = fs.readFileSync(new URL('../../extension/background.js', import.meta.url), 'utf8');
function locate(name, from) {
  const hits = ['\n  async function ' + name + '(', '\n  function ' + name + '(']
    .map(marker => background.indexOf(marker, from))
    .filter(index => index >= from);
  return hits.length ? Math.min(...hits) : -1;
}
function extract(name, next) {
  const start = locate(name, 0);
  const stop = locate(next, start + 1);
  assert.ok(start >= 0 && stop > start, name);
  // End at the function's own closing brace (first "\\n  }" at its indent), never at the next
  // function: text between functions (comments, const declarations) must not be swallowed.
  const end = background.indexOf('\n  }', start + 1);
  assert(end > start && end < stop, name + ' closing brace');
  return background.slice(start + 1, end + 4).trim();
}
const sources = {
  click: extract('pageClickById', 'pageClickAt'),
  type: extract('pageTypeById', 'pageReadValue'),
  read: extract('pageReadValue', 'pageWaitForSelector'),
  find: extract('pageFindElements', 'pageCheckIndexedHandle'),
  fill: extract('pageFillForm', 'pageAfterState'),
};

const editors = [
  { file: 'tiptap.html', placeholder: 'Write a message', discover: 'Write a message' },
  { file: 'lexical.html', placeholder: "What's happening?", discover: 'happening' },
  { file: 'slate.html', placeholder: 'Say something', discover: 'Say something' },
  { file: 'quill.html', placeholder: 'Compose an epic', discover: 'Compose an epic' },
  { file: 'draft.html', placeholder: 'Write something', discover: 'Write something' },
  { file: 'ckeditor.html', label: 'Rich text editor', discover: 'Rich text editor', named: true },
  { file: 'plain.html', placeholder: 'Type here', discover: 'Type here', checkbox: true },
];
const menus = [
  { file: 'radix-menu.html', open: 'pointerdown', item: 'item-one', chosen: 'One', query: 'Open menu', rightClick: true },
  { file: 'headless-ui-menu.html', open: 'click', item: 'item-archive', chosen: 'Archive', query: 'Options', keyboard: true },
  { file: 'mui-select.html', open: 'mousedown', item: 'opt-alpha', chosen: 'Alpha', query: 'Choose' },
  { file: 'ariakit-combobox.html', open: 'click', item: 'opt-apple', chosen: 'Apple', query: 'Search fruit', readsValue: true },
];

test('widget shapes: discover, capture, synthetic and trusted editing, pointer menus', { timeout: 180_000 }, async (t) => {
  let executable;
  try { executable = discoverBrowserExecutable(); }
  catch (error) {
    t.skip(`No Chrome/Chromium executable discovered (${error.message})`);
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-widgets-'));
  const server = http.createServer((request, response) => {
    let name = '';
    try { name = new URL(request.url || '/', 'http://127.0.0.1').pathname.replace(/^\/+/, ''); }
    catch { name = ''; }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.html$/.test(name)) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
      return;
    }
    const file = path.join(fixturesDir, name);
    if (path.basename(file) !== name) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
      return;
    }
    try {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(fs.readFileSync(file));
    } catch {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
    }
  });
  let context;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    context = await chromium.launchPersistentContext(path.join(root, 'chrome-profile'), {
      executablePath: executable,
      headless: true,
      viewport: { width: 1280, height: 720 },
      args: ['--disable-background-networking', '--disable-component-update'],
    });
    context.setDefaultTimeout(10_000);
    context.setDefaultNavigationTimeout(10_000);
    await context.route('**/*', route => {
      const target = route.request().url();
      if (target === 'about:blank' || target.startsWith('data:')) return route.continue();
      let hostname = '';
      try { hostname = new URL(target).hostname; } catch { return route.abort(); }
      if (hostname === '127.0.0.1' || hostname === 'localhost') return route.continue();
      return route.abort();
    });
    const page = context.pages()[0] || await context.newPage();
    const boot = () => page.evaluate(bundle => {
      const compile = src => (0, eval)('(' + src + ')');
      window.__bc = {
        click: compile(bundle.click),
        type: compile(bundle.type),
        read: compile(bundle.read),
        find: compile(bundle.find),
        fill: compile(bundle.fill),
      };
    }, sources);
    const open = async file => {
      await page.goto(`${origin}/${file}`, { waitUntil: 'load' });
      await boot();
    };

    for (const spec of editors) {
      await open(spec.file);
      const leaked = await page.evaluate(() => new Promise(resolve => {
        const editor = document.getElementById('editor');
        editor.textContent = 'ignored by the editor';
        requestAnimationFrame(() => resolve((editor.textContent || '').includes('ignored')));
      }));
      assert.equal(leaked, false, spec.file + ' accepted a textContent write');

      const discovered = await page.evaluate(query => window.__bc.find({ query, limit: 10 }), spec.discover);
      const hit = discovered.elements.find(element => element.id === 'editor');
      assert.ok(hit, spec.file + ' discover ' + JSON.stringify(discovered.elements));
      assert.equal(hit.contentEditable, true, spec.file);
      assert.equal(hit.role, 'textbox', spec.file);
      if (spec.placeholder) {
        assert.equal(hit.labelSources.placeholder, spec.placeholder, spec.file);
        assert.notEqual(hit.label, spec.placeholder, spec.file);
      }
      if (spec.label) assert.equal(hit.label, spec.label, spec.file);
      for (const query of ['editor', 'text box']) {
        const generic = await page.evaluate(q => window.__bc.find({ query: q, limit: 10 }), query);
        assert.ok(generic.elements.some(element => element.id === 'editor'), spec.file + ' ' + query + ' ' + JSON.stringify(generic.elements));
        assert.equal(generic.elements.some(element => element.label === 'x'), false, spec.file + ' ' + query);
      }
      const scanned = await scanElements(page, { includeOffscreen: true, maxElements: 400 });
      const hostId = await page.locator('#editor').getAttribute('data-browserctrl-headless-id');
      const providerHit = findMatches(scanned, spec.discover)[0];
      assert.equal(providerHit?.id, hostId, spec.file + ' provider discover');
      if (spec.placeholder) {
        assert.equal(providerHit.placeholder, spec.placeholder, spec.file);
        assert.notEqual(providerHit.label, spec.placeholder, spec.file);
      }
      assert.equal(findMatches(scanned, 'editor')[0]?.id, hostId, spec.file + ' provider editor');
      assert.equal(findMatches(scanned, 'text box')[0]?.id, hostId, spec.file + ' provider text box');

      const captured = await page.evaluate(pageSitePlugin, { op: 'capture', elementId: 'editor', frameId: 0, frame: { kind: 'top' } });
      assert.equal(captured.success, true, spec.file + ' ' + JSON.stringify(captured));
      if (spec.named) {
        assert.equal(captured.container, undefined, spec.file);
        assert.equal(captured.element.signals.some(signal => signal.kind === 'role_name' && signal.name === spec.label), true, spec.file);
      } else {
        assert.equal(captured.container.signals[0].value, 'composer-area', spec.file);
        assert.equal(captured.containers[0].signals[0].value, 'composer-area', spec.file);
        assert.equal(captured.containers.length, 1, spec.file);
        assert.equal(captured.element.signals[0].kind, 'structural', spec.file);
        assert.equal(captured.element.signals.some(signal => signal.kind === 'role_name'), false, spec.file);
        assert.equal(captured.element.signals.find(signal => signal.kind === 'label')?.value, spec.placeholder, spec.file);
      }
      const chain = captured.containers || [];
      const resolved = await page.evaluate(pageSitePlugin, {
        op: 'resolve',
        frameId: 0,
        descriptor: {
          containers: chain.map((container, index) => ({ ...container, name: 'editor_c' + index })),
          element: { ...captured.element, name: 'editor' },
        },
      });
      assert.equal(resolved.success, true, spec.file + ' ' + JSON.stringify(resolved));
      assert.equal(await page.locator('#editor').getAttribute('data-browserctrl-id'), resolved.elementId, spec.file);
      await page.locator('#editor').evaluate(node => node.setAttribute('data-browserctrl-id', 'editor'));

      const typed = await page.evaluate(() => window.__bc.type({ id: 'editor', text: 'hello', mode: 'replace' }));
      assert.equal(typed.success, true, spec.file + ' ' + JSON.stringify(typed));
      assert.equal(typed.value, 'hello', spec.file);
      assert.equal((await page.evaluate(() => window.__bc.read('editor'))).value, 'hello', spec.file);
      const appended = await page.evaluate(() => window.__bc.type({ id: 'editor', text: '!', mode: 'append' }));
      assert.equal(appended.value, 'hello!', spec.file + ' ' + JSON.stringify(appended));
      const multiline = await page.evaluate(() => window.__bc.type({ id: 'editor', text: 'hello\nworld', mode: 'replace' }));
      const model = await page.locator('#editor').getAttribute('data-model');
      assert.equal(multiline.success, true, spec.file + ' ' + JSON.stringify(multiline) + ' model=' + model);
      assert.equal(multiline.value, 'hello\nworld', spec.file + ' model=' + model);
      assert.equal((await page.evaluate(() => window.__bc.read('editor'))).value, 'hello\nworld', spec.file + ' model=' + model);
      const cleared = await page.evaluate(() => window.__bc.type({ id: 'editor', text: '', mode: 'replace' }));
      assert.equal(cleared.success, true, spec.file + ' ' + JSON.stringify(cleared));
      assert.equal(cleared.value, '', spec.file);
      const empty = await page.evaluate(() => window.__bc.read('editor'));
      assert.equal(empty.value, '', spec.file);
      assert.equal(empty.hasNonTextContent, undefined, spec.file);
      const filled = await page.evaluate(() => window.__bc.fill({ fields: [{ id: 'editor', value: 'filled line' }] }));
      assert.equal(filled.success, true, spec.file + ' ' + JSON.stringify(filled));
      assert.equal(filled.results[0].value, 'filled line', spec.file);
      await page.evaluate(() => window.__bc.type({ id: 'editor', text: '', mode: 'replace' }));

      await page.locator('#editor').click();
      await page.keyboard.insertText('Trusted hello');
      assert.equal((await page.evaluate(() => window.__bc.read('editor'))).value, 'Trusted hello', spec.file + ' trusted insertText');
      await page.evaluate(() => window.__bc.type({ id: 'editor', text: '', mode: 'replace' }));
      let fillError = null;
      try { await page.locator('#editor').fill('Fill hello'); }
      catch (error) { fillError = error; }
      if (!fillError) assert.equal((await page.evaluate(() => window.__bc.read('editor'))).value, 'Fill hello', spec.file + ' locator.fill');

      if (spec.checkbox) {
        const clicked = await page.evaluate(() => window.__bc.click({ id: 'agree' }));
        assert.equal(clicked.success, true, spec.file);
        assert.equal((await page.evaluate(() => window.__bc.read('agree'))).checked, true, spec.file);
      }
    }

    await open('image-only.html');
    const image = await page.evaluate(() => window.__bc.read('editor'));
    assert.equal(image.value, '');
    assert.equal(image.hasNonTextContent, true);
    const imageFind = await page.evaluate(() => window.__bc.find({ query: 'editor', limit: 5 }));
    assert.ok(imageFind.elements.some(element => element.id === 'editor'), JSON.stringify(imageFind.elements));

    for (const spec of menus) {
      await open(spec.file);
      const found = await page.evaluate(query => window.__bc.find({ query, limit: 10 }), spec.query);
      assert.ok(found.elements.some(element => element.id === 'trigger'), spec.file + ' ' + JSON.stringify(found.elements));
      assert.equal(await page.evaluate(() => document.getElementById('menu').hidden), true, spec.file);
      if (spec.rightClick) {
        await page.evaluate(() => window.__bc.click({ id: 'trigger', button: 'right' }));
        assert.equal(await page.evaluate(() => document.body.dataset.openedBy || ''), '', spec.file + ' right click');
        assert.equal(await page.evaluate(() => document.getElementById('menu').hidden), true, spec.file);
      }
      const opened = await page.evaluate(() => window.__bc.click({ id: 'trigger' }));
      assert.equal(opened.success, true, spec.file + ' ' + JSON.stringify(opened));
      assert.equal(await page.evaluate(() => document.body.dataset.openedBy), spec.open, spec.file);
      assert.equal(await page.evaluate(() => document.getElementById('menu').hidden), false, spec.file);
      const chosen = await page.evaluate(id => window.__bc.click({ id }), spec.item);
      assert.equal(chosen.success, true, spec.file + ' ' + JSON.stringify(chosen));
      assert.equal(await page.evaluate(() => document.body.dataset.chosen), spec.chosen, spec.file);
      if (spec.readsValue) assert.equal((await page.evaluate(() => window.__bc.read('trigger'))).value, spec.chosen, spec.file);
      if (spec.keyboard) {
        await page.evaluate(() => {
          document.getElementById('menu').hidden = true;
          document.body.dataset.openedBy = '';
        });
        await page.locator('#headlessui-menu-button-1').focus();
        await page.keyboard.press('ArrowDown');
        assert.equal(await page.evaluate(() => document.body.dataset.openedBy), 'keyboard', spec.file);
      }
    }

    await open('narrow-capture.html');
    const narrow = await page.evaluate(pageSitePlugin, { op: 'capture', elementId: 'mode', frameId: 0, frame: { kind: 'top' } });
    assert.equal(narrow.success, true, JSON.stringify(narrow));
    assert.equal(narrow.containers.length, 2);
    assert.equal(narrow.containers[0].signals[0].value, 'composer-shell');
    assert.equal(narrow.containers[1].signals[0].value, 'pane-picker');
    assert.equal(narrow.container.signals[0].value, 'pane-picker');
    assert.equal(narrow.element.signals.some(signal => signal.kind === 'role_name'), false);
    const narrowResolved = await page.evaluate(pageSitePlugin, {
      op: 'resolve',
      frameId: 0,
      descriptor: {
        containers: narrow.containers.map((container, index) => ({ ...container, name: 'mode_c' + index })),
        element: { ...narrow.element, name: 'mode' },
      },
    });
    assert.equal(narrowResolved.success, true, JSON.stringify(narrowResolved));
    assert.equal(await page.locator('#mode').getAttribute('data-browserctrl-id'), narrowResolved.elementId);
  } finally {
    try { await context?.close(); } catch { /* already closed */ }
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
