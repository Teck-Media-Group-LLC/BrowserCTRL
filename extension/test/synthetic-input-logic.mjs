// Offline fake DOM for the synthetic click sequence and rich-text insertion.
//   node extension/test/synthetic-input-logic.mjs
// The page functions are extracted from background.js and run here. They are
// also evaluated in real Chrome by headless-provider/test/widgets.test.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const locate = (name, from) => {
  const hits = ['\n  async function ' + name + '(', '\n  function ' + name + '(']
    .map(marker => source.indexOf(marker, from))
    .filter(index => index >= from);
  return hits.length ? Math.min(...hits) : -1;
};
const extract = (name, next) => {
  const start = locate(name, 0);
  const stop = locate(next, start + 1);
  assert(start >= 0 && stop > start, name);
  // End at the function's own closing brace (first "\\n  }" at its indent), never at the next
  // function: text between functions (comments, const declarations) must not be swallowed.
  const end = source.indexOf('\n  }', start + 1);
  assert(end > start && end < stop, name + ' closing brace');
  return source.slice(start + 1, end + 4).trim();
};
const pageClickById = eval('(' + extract('pageClickById', 'pageClickAt') + ')');
const pageClickAt = eval('(' + extract('pageClickAt', 'pageTypeById') + ')');
const pageTypeById = eval('(' + extract('pageTypeById', 'pageReadValue') + ')');
const pageReadValue = eval('(' + extract('pageReadValue', 'pageWaitForSelector') + ')');
const pageFillForm = eval('(' + extract('pageFillForm', 'pageAfterState') + ')');
const clickSrc = extract('pageClickById', 'pageClickAt');
const typeSrc = extract('pageTypeById', 'pageReadValue');
const fillSrc = extract('pageFillForm', 'pageAfterState');

const checks = [];
const check = (name, fn) => { checks.push([name, fn]); };

check('synthetic click source is a pointer sequence and never assigns editor DOM', () => {
  assert.match(clickSrc, /pointerover/);
  assert.match(clickSrc, /pointerenter/);
  assert.match(clickSrc, /pointerdown/);
  assert.match(clickSrc, /pointerup/);
  assert.equal(/\.\s*click\s*\(/.test(clickSrc), false);
  assert.equal(typeSrc.includes('textContent ='), false);
  assert.equal(typeSrc.includes('innerHTML'), false);
  assert.match(typeSrc, /insertParagraph/);
  assert.match(typeSrc, /NOT_EDITABLE_SYNTHETIC/);
  assert.equal(fillSrc.includes('textContent ='), false);
  assert.equal(fillSrc.includes('innerHTML'), false);
  assert.match(source, /NOT_EDITABLE_SYNTHETIC/);
});

class DomEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles !== false;
    this.cancelable = init.cancelable !== false;
    this.composed = init.composed === true;
    this.button = init.button ?? 0;
    this.buttons = init.buttons ?? 0;
    this.detail = init.detail || 0;
    this.clientX = init.clientX;
    this.clientY = init.clientY;
    this.pointerId = init.pointerId;
    this.pointerType = init.pointerType;
    this.isPrimary = init.isPrimary;
    this.width = init.width;
    this.height = init.height;
    this.ctrlKey = init.ctrlKey === true;
    this.metaKey = init.metaKey === true;
    this.shiftKey = init.shiftKey === true;
    this.altKey = init.altKey === true;
    this.inputType = init.inputType;
    this.data = init.data === undefined ? null : init.data;
    this.key = init.key;
    this.code = init.code;
    this.defaultPrevented = false;
  }
  preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  stopPropagation() {}
}
globalThis.Event = DomEvent;
globalThis.PointerEvent = class extends DomEvent {};
globalThis.MouseEvent = class extends DomEvent {};
globalThis.InputEvent = class extends DomEvent {};
globalThis.KeyboardEvent = class extends DomEvent {};
globalThis.CSS = { escape: value => value };
function HTMLInputElement() {}
function HTMLTextAreaElement() {}
for (const ctor of [HTMLInputElement, HTMLTextAreaElement]) {
  Object.defineProperty(ctor.prototype, 'value', {
    get() { return this._protoValue ?? ''; },
    set(value) { this._protoValue = value; },
    configurable: true,
  });
}
globalThis.HTMLInputElement = HTMLInputElement;
globalThis.HTMLTextAreaElement = HTMLTextAreaElement;

const nodes = new Map();
const selection = {
  rangeCount: 0,
  isCollapsed: true,
  removeAllRanges() { this.rangeCount = 0; this.isCollapsed = true; },
  addRange(range) { this.rangeCount = 1; this.isCollapsed = range.collapsed === true; },
};
const commands = [];
let commandMode = 'prosemirror';
let activeHost = null;

function makeElement(tag, attrs = {}) {
  const listeners = {};
  const el = {
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    type: attrs.type || '',
    disabled: false,
    checked: false,
    value: attrs.value || '',
    events: [],
    parentElement: null,
    children: [],
    isContentEditable: attrs.contenteditable === 'true' || attrs.contenteditable === '' || attrs.contenteditable === 'plaintext-only',
    rect: { x: 10, y: 20, width: 100, height: 40 },
    _text: '',
    _innerText: '',
    _blocks: [''],
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    dispatchEvent(event) {
      this.events.push(event);
      for (const fn of listeners[event.type] || []) fn.call(this, event);
      return !event.defaultPrevented;
    },
    focus() { this.events.push(new DomEvent('focus', { bubbles: false, cancelable: false })); document.activeElement = this; },
    scrollIntoView() {},
    getBoundingClientRect() { return this.rect; },
    querySelector() { return this._media || null; },
    closest() { return null; },
    contains() { return false; },
    get innerText() { return this._innerText; },
    get textContent() { return this._text; },
    set textContent(_value) { throw new Error('textContent assignment is forbidden on an editing host'); },
    sync(blocks) {
      this._blocks = blocks;
      const empty = blocks.length === 1 && blocks[0] === '';
      this._text = empty ? '' : blocks.join('');
      this._innerText = empty ? '' : blocks.join('\n');
    },
  };
  if (el.getAttribute('data-browserctrl-id')) nodes.set(el.getAttribute('data-browserctrl-id'), el);
  return el;
}

function proseHost(id) {
  const host = makeElement('div', { contenteditable: 'true', 'data-browserctrl-id': id, role: 'textbox' });
  let blocks = [''];
  const sync = () => host.sync(blocks);
  sync();
  host.addEventListener('beforeinput', event => {
    if (commandMode !== 'prosemirror') return;
    const data = event.data || '';
    if (event.inputType === 'insertText' || event.inputType === 'insertReplacementText') {
      event.preventDefault();
      const replacing = event.inputType === 'insertReplacementText' || !selection.isCollapsed;
      if (replacing) {
        const parts = String(data).split(/\r\n|\r|\n/);
        blocks = parts.length ? parts : [''];
      } else blocks[blocks.length - 1] = (blocks[blocks.length - 1] || '') + data;
      sync();
    } else if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') {
      event.preventDefault();
      blocks.push('');
      sync();
    } else if (event.inputType === 'deleteContentBackward' || event.inputType === 'deleteContentForward' || event.inputType === 'deleteContent' || event.inputType === 'deleteByCut') {
      event.preventDefault();
      if (!selection.isCollapsed) blocks = [''];
      else {
        const last = blocks[blocks.length - 1] || '';
        if (last) blocks[blocks.length - 1] = last.slice(0, -1);
        else if (blocks.length > 1) blocks.pop();
        if (!blocks.length) blocks = [''];
      }
      sync();
    }
  });
  activeHost = host;
  return host;
}

function plainApply(host, command, data) {
  let blocks = host._blocks.slice();
  if (command === 'insertText') {
    if (!selection.isCollapsed) blocks = String(data ?? '').split(/\r\n|\r|\n/);
    else blocks[blocks.length - 1] = (blocks[blocks.length - 1] || '') + String(data ?? '');
    if (!blocks.length) blocks = [''];
  } else if (command === 'insertParagraph') blocks.push('');
  else if (command === 'delete') blocks = [''];
  host.sync(blocks);
}

globalThis.document = {
  activeElement: null,
  querySelector(selector) {
    const match = /\[data-browserctrl-id="([^"]*)"\]/.exec(selector);
    return match ? nodes.get(match[1]) || null : null;
  },
  querySelectorAll() { return []; },
  createRange() {
    return {
      collapsed: false,
      selectNodeContents() { this.collapsed = false; },
      collapse() { this.collapsed = true; },
    };
  },
  execCommand(command, _show, data) {
    commands.push({ command, data });
    const host = activeHost;
    if (!host || commandMode === 'dead') return false;
    if (commandMode === 'plain') {
      plainApply(host, command, data);
      return true;
    }
    const inputType = command === 'insertText' ? 'insertText' : command === 'insertParagraph' ? 'insertParagraph' : 'deleteContentBackward';
    host.dispatchEvent(new DomEvent('beforeinput', { bubbles: true, cancelable: true, inputType, data: data ?? null }));
    return false;
  },
  elementFromPoint() { return this._point || null; },
};
globalThis.requestAnimationFrame = fn => { queueMicrotask(() => fn(0)); return 1; };
globalThis.window = {
  getSelection() { return selection; },
  getComputedStyle() { return { display: 'block', visibility: 'visible', opacity: '1' }; },
  requestAnimationFrame: globalThis.requestAnimationFrame,
};

function resetCommands() { commands.length = 0; selection.removeAllRanges(); }

check('synthetic click dispatches the pointer sequence at the element center', () => {
  nodes.clear();
  const button = makeElement('button', { 'data-browserctrl-id': 'trigger', type: 'button' });
  button.addEventListener('pointerdown', event => {
    if (event.button === 0 && event.ctrlKey === false) button.openedBy = 'pointerdown';
  });
  assert.equal(typeof button.click, 'undefined');
  const result = pageClickById({ id: 'trigger' });
  assert.equal(result.success, true);
  assert.equal(button.openedBy, 'pointerdown');
  const types = button.events.map(event => event.type);
  assert.deepEqual(types, ['pointerover', 'pointerenter', 'mouseover', 'pointerdown', 'mousedown', 'focus', 'pointerup', 'mouseup', 'click']);
  const down = button.events.find(event => event.type === 'pointerdown');
  assert.equal(down.button, 0);
  assert.equal(down.buttons, 1);
  assert.equal(down.pointerType, 'mouse');
  assert.equal(down.isPrimary, true);
  assert.equal(down.pointerId, 1);
  assert.equal(down.width, 1);
  assert.equal(down.height, 1);
  assert.equal(down.ctrlKey, false);
  assert.equal(down.clientX, 60);
  assert.equal(down.clientY, 40);
  assert.equal(down.detail, 1);
  const enter = button.events.find(event => event.type === 'pointerenter');
  assert.equal(enter.bubbles, false);
  assert.equal(enter.cancelable, false);
  assert.equal(enter.button, -1);
  const over = button.events.find(event => event.type === 'mouseover');
  assert.equal(over.button, 0);
  assert.equal(over.buttons, 0);
  assert.equal(over.detail, 0);
  const up = button.events.find(event => event.type === 'pointerup');
  assert.equal(up.buttons, 0);
  assert.equal(button.events.find(event => event.type === 'click').detail, 1);
  assert.equal(button.events.some(event => event.type === 'contextmenu'), false);
});

check('right click fires contextmenu and does not open a left-button menu', () => {
  nodes.clear();
  const button = makeElement('button', { 'data-browserctrl-id': 'trigger', type: 'button' });
  button.addEventListener('pointerdown', event => {
    if (event.button === 0 && event.ctrlKey === false) button.openedBy = 'pointerdown';
  });
  const result = pageClickById({ id: 'trigger', button: 'right', clickCount: 2 });
  assert.equal(result.button, 'right');
  assert.equal(result.clickCount, 1);
  assert.equal(button.openedBy, undefined);
  const types = button.events.map(event => event.type);
  assert.deepEqual(types, ['pointerover', 'pointerenter', 'mouseover', 'pointerdown', 'mousedown', 'focus', 'contextmenu', 'pointerup', 'mouseup']);
  assert.equal(button.events.find(event => event.type === 'pointerdown').button, 2);
  assert.equal(button.events.find(event => event.type === 'pointerdown').buttons, 2);
  assert.equal(button.events.find(event => event.type === 'contextmenu').detail, 1);
});

check('double click uses details 1 then 2 and a dblclick', () => {
  nodes.clear();
  const button = makeElement('button', { 'data-browserctrl-id': 'trigger', type: 'button' });
  const result = pageClickById({ id: 'trigger', clickCount: 2 });
  assert.equal(result.clickCount, 2);
  const downs = button.events.filter(event => event.type === 'pointerdown').map(event => event.detail);
  const clicks = button.events.filter(event => event.type === 'click').map(event => event.detail);
  assert.deepEqual(downs, [1, 2]);
  assert.deepEqual(clicks, [1, 2]);
  assert.equal(button.events.filter(event => event.type === 'dblclick').length, 1);
  assert.equal(button.events.find(event => event.type === 'dblclick').detail, 2);
});

check('coordinate click keeps the requested point', () => {
  nodes.clear();
  const button = makeElement('button', { 'data-browserctrl-id': 'trigger', type: 'button' });
  document._point = button;
  const result = pageClickAt({ x: 3, y: 4 });
  assert.equal(result.success, true);
  assert.equal(button.events.find(event => event.type === 'pointerdown').clientX, 3);
  assert.equal(button.events.find(event => event.type === 'pointerdown').clientY, 4);
});

check('checkbox fallback toggles only when the untrusted click left it unchanged', () => {
  nodes.clear();
  const box = makeElement('input', { type: 'checkbox', 'data-browserctrl-id': 'agree' });
  box.type = 'checkbox';
  box.checked = false;
  pageClickById({ id: 'agree' });
  assert.equal(box.checked, true);
  assert.ok(box.events.some(event => event.type === 'input'));
  assert.ok(box.events.some(event => event.type === 'change'));

  const live = makeElement('input', { type: 'checkbox', 'data-browserctrl-id': 'live' });
  live.type = 'checkbox';
  live.checked = false;
  live.addEventListener('click', () => { live.checked = !live.checked; });
  pageClickById({ id: 'live' });
  assert.equal(live.checked, true);

  const canceled = makeElement('input', { type: 'checkbox', 'data-browserctrl-id': 'canceled' });
  canceled.type = 'checkbox';
  canceled.checked = false;
  canceled.addEventListener('click', event => event.preventDefault());
  pageClickById({ id: 'canceled' });
  assert.equal(canceled.checked, false);

  const disabled = makeElement('input', { type: 'checkbox', 'data-browserctrl-id': 'disabled' });
  disabled.type = 'checkbox';
  disabled.disabled = true;
  disabled.checked = false;
  pageClickById({ id: 'disabled' });
  assert.equal(disabled.checked, false);
  assert.ok(disabled.events.some(event => event.type === 'click'));

  const radio = makeElement('input', { type: 'radio', 'data-browserctrl-id': 'radio' });
  radio.type = 'radio';
  radio.checked = false;
  pageClickById({ id: 'radio' });
  assert.equal(radio.checked, true);

  const doubled = makeElement('input', { type: 'checkbox', 'data-browserctrl-id': 'doubled' });
  doubled.type = 'checkbox';
  doubled.checked = false;
  pageClickById({ id: 'doubled', clickCount: 2 });
  assert.equal(doubled.checked, false);
});

const beforeTypes = host => host.events.filter(event => event.type === 'beforeinput').map(event => event.inputType);

check('a canceled beforeinput is the insert and execCommand is not also run', async () => {
  nodes.clear();
  resetCommands();
  commandMode = 'prosemirror';
  const host = proseHost('editor');
  const typed = await pageTypeById({ id: 'editor', text: 'hello', mode: 'replace' });
  assert.equal(typed.success, true, JSON.stringify(typed));
  assert.equal(typed.value, 'hello');
  assert.equal(host._innerText, 'hello');
  assert.deepEqual(commands, []);
  assert.deepEqual(beforeTypes(host), ['insertReplacementText']);
  const read = pageReadValue('editor');
  assert.equal(read.value, 'hello');
  assert.equal(read.hasNonTextContent, undefined);
  resetCommands();
  host.events.length = 0;
  const appended = await pageTypeById({ id: 'editor', text: '!', mode: 'append' });
  assert.equal(appended.success, true, JSON.stringify(appended));
  assert.equal(appended.value, 'hello!');
  assert.deepEqual(beforeTypes(host), ['insertText']);
  assert.deepEqual(commands, []);
  resetCommands();
  host.events.length = 0;
  const multiline = await pageTypeById({ id: 'editor', text: 'hello\nworld', mode: 'replace' });
  assert.equal(multiline.success, true, JSON.stringify(multiline));
  assert.equal(multiline.value, 'hello\nworld');
  assert.deepEqual(beforeTypes(host), ['insertReplacementText', 'insertParagraph', 'insertText']);
  assert.deepEqual(commands, []);
  assert.equal(pageReadValue('editor').value, 'hello\nworld');
  resetCommands();
  host.events.length = 0;
  const cleared = await pageTypeById({ id: 'editor', text: '', mode: 'replace' });
  assert.equal(cleared.success, true, JSON.stringify(cleared));
  assert.equal(cleared.value, '');
  assert.deepEqual(beforeTypes(host), ['insertReplacementText']);
  assert.deepEqual(commands, []);
  assert.equal(pageReadValue('editor').value, '');
  const filled = await pageFillForm({ fields: [{ id: 'editor', value: 'filled line' }] });
  assert.equal(filled.success, true, JSON.stringify(filled));
  assert.equal(filled.results[0].value, 'filled line');
  assert.equal(pageReadValue('editor').value, 'filled line');
});

check('an editor that ignores beforeinput is inserted once via execCommand', async () => {
  nodes.clear();
  resetCommands();
  commandMode = 'plain';
  const host = proseHost('plain');
  const typed = await pageTypeById({ id: 'plain', text: 'hello', mode: 'replace' });
  assert.equal(typed.success, true, JSON.stringify(typed));
  assert.equal(typed.value, 'hello');
  assert.deepEqual(beforeTypes(host), ['insertReplacementText']);
  assert.equal(host.events.find(event => event.type === 'beforeinput').defaultPrevented, false);
  assert.deepEqual(commands.map(command => command.command), ['insertText']);
});

check('an editor that ignores synthetic input reports NOT_EDITABLE_SYNTHETIC', async () => {
  nodes.clear();
  resetCommands();
  commandMode = 'dead';
  const host = proseHost('dead');
  const typed = await pageTypeById({ id: 'dead', text: 's3cret-value', mode: 'replace' });
  assert.equal(typed.success, false);
  assert.equal(typed.code, 'NOT_EDITABLE_SYNTHETIC');
  assert.equal(typed.hint, "This editor did not accept synthetic text. Retry with inputMode: 'trusted'.");
  assert.equal(JSON.stringify(typed).includes('s3cret-value'), false);
  assert.equal(host._text, '');
  const filled = await pageFillForm({ fields: [{ id: 'dead', value: 's3cret-value' }] });
  assert.equal(filled.success, false);
  assert.equal(filled.results[0].error, 'NOT_EDITABLE_SYNTHETIC');
  assert.equal(filled.results[0].hint, typed.hint);
  assert.equal(JSON.stringify(filled).includes('s3cret-value'), false);
});

check('inputs still use the value setter and image-only editors are not empty', async () => {
  nodes.clear();
  resetCommands();
  const input = makeElement('input', { type: 'text', 'data-browserctrl-id': 'field' });
  Object.setPrototypeOf(input, HTMLInputElement.prototype); // real inputs read value through the prototype accessor
  input.type = 'text';
  delete input.value;
  input._protoValue = 'old';
  const typed = await pageTypeById({ id: 'field', text: 'new', mode: 'replace' });
  assert.equal(typed.success, true, JSON.stringify(typed));
  assert.equal(typed.value, 'new');
  assert.equal(input.value, 'new');
  assert.equal(commands.length, 0);
  const appended = await pageTypeById({ id: 'field', text: '!', mode: 'append' });
  assert.equal(appended.value, 'new!');
  assert.equal(pageReadValue('field').value, 'new!');
  assert.equal(pageReadValue('field').hasNonTextContent, undefined);
  input.value = '';
  assert.equal(pageReadValue('field').value, '');
  assert.equal(pageReadValue('field').hasNonTextContent, undefined);

  commandMode = 'dead';
  const host = proseHost('media');
  host._media = { tagName: 'IMG' };
  host.sync(['']);
  const media = pageReadValue('media');
  assert.equal(media.value, '');
  assert.equal(media.hasNonTextContent, true);
  host.sync(['caption']);
  const caption = pageReadValue('media');
  assert.equal(caption.value, 'caption');
  assert.equal(caption.hasNonTextContent, true);

  const span = makeElement('span', { 'data-browserctrl-id': 'label' });
  assert.equal((await pageTypeById({ id: 'label', text: 'x' })).code, 'NOT_EDITABLE');
});

check('typing in a background tab (animation frames paused) still settles via the timer', async () => {
  nodes.clear();
  resetCommands();
  commandMode = 'prosemirror';
  const host = proseHost('bg');
  const realRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 1; // hidden tab: frames never fire
  try {
    const started = Date.now();
    const typed = await pageTypeById({ id: 'bg', text: 'hello', mode: 'replace' });
    assert.equal(typed.success, true, JSON.stringify(typed));
    assert.equal(typed.value, 'hello');
    assert.ok(Date.now() - started < 2000, 'settled by timer, not hung');
  } finally { globalThis.requestAnimationFrame = realRaf; }
});

let passed = 0;
for (const [name, fn] of checks) {
  await fn();
  passed += 1;
  console.log('ok ' + name);
}
console.log('PASS ' + passed + ' synthetic input checks');
