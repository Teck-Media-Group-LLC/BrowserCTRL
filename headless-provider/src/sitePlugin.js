import { secretGuardsAllowed } from '../../broker/src/sitePatterns.js';
import { isSensitiveAction } from './elements.js';
import { pageSitePlugin } from './sitePluginPage.js';

const DESCRIPTOR_ACTIONS = new Set(['RESOLVE_DESCRIPTOR', 'CAPTURE_DESCRIPTOR', 'INSPECT_DESCRIPTOR', 'PAGE_IDENTITY']);
const MUTATIONS = new Set(['CLICK', 'TYPE', 'KEY', 'SET_CHECKED', 'SELECT_OPTION']);
const ID_RE = /^[A-Za-z0-9_-]{1,200}$/;

export function isSitePluginCommand(action, args) {
  return DESCRIPTOR_ACTIONS.has(action) || Boolean(args?.sitePlugin && typeof args.sitePlugin === 'object' && !Array.isArray(args.sitePlugin));
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return 'null'; }
}

function failure(code, error = code) {
  return { success: false, code, dispatched: false, error };
}

const PRE_DISPATCH_REFUSAL = new Set(['STALE_ELEMENT', 'ELEMENT_NOT_INTERACTABLE', 'DOCUMENT_CHANGED', 'SITE_SCOPE_MISMATCH', 'DESTINATION_NOT_ALLOWED']);

function withPreDispatchFlag(result) {
  if (!result || result.success === true || !PRE_DISPATCH_REFUSAL.has(result.code) || result.dispatched === false) return result;
  return { ...result, dispatched: false };
}

export function elementIdOf(args) {
  if (typeof args?.id === 'string') return args.id;
  if (typeof args?.elementId === 'string') return args.elementId;
  if (typeof args?.selector === 'string') {
    const match = /^\[data-browserctrl-id="([A-Za-z0-9_-]{1,200})"\]$/.exec(args.selector);
    if (match) return match[1];
  }
  return null;
}

function bookFor(executor, page) {
  let book = executor.pluginFrames.get(page);
  if (!book) {
    book = { next: 1, byFrame: new WeakMap(), byId: new Map() };
    executor.pluginFrames.set(page, book);
  }
  return book;
}

function frameIdFor(executor, page, frame) {
  if (!frame || frame === page.mainFrame()) return 0;
  const book = bookFor(executor, page);
  const existing = book.byFrame.get(frame);
  if (existing) return existing;
  const id = book.next++;
  book.byFrame.set(frame, id);
  book.byId.set(id, frame);
  return id;
}

function frameForId(executor, page, frameId) {
  if (!Number.isInteger(frameId) || frameId < 0) return null;
  if (frameId === 0) return page.mainFrame();
  const frame = bookFor(executor, page).byId.get(frameId);
  if (!frame || frame.isDetached?.()) return null;
  return frame;
}

function remember(executor, elementId, executionContextId, ownerSessionId) {
  if (typeof elementId !== 'string' || !ID_RE.test(elementId)) return;
  executor.pluginHandles.set(elementId, { executionContextId, ownerSessionId });
}

export function rejectForeignHandle(executor, args, executionContextId, ownerSessionId) {
  return foreign(executor, elementIdOf(args), executionContextId, ownerSessionId);
}

function foreign(executor, elementId, executionContextId, ownerSessionId) {
  if (!elementId || !executor.pluginHandles.has(elementId)) return null;
  const record = executor.pluginHandles.get(elementId);
  if (record.executionContextId !== executionContextId || record.ownerSessionId !== ownerSessionId) {
    return failure('CROSS_CONTEXT_HANDLE', 'Element handle belongs to another browser context.');
  }
  return null;
}

async function evalPlugin(frame, page, options) {
  return frame.evaluate(pageSitePlugin, { ...options, topOrigin: options.topOrigin || originOf(page.url()) });
}

export async function resolvePluginFrame(executor, page, frame = { kind: 'top' }) {
  if (!frame || frame.kind === 'top') return { success: true, frameId: 0, target: page.mainFrame() };
  if (frame.kind !== 'iframe' || typeof frame.selector !== 'string' || !frame.selector || !Array.isArray(frame.siteScope) || !frame.siteScope.length) {
    return failure('ELEMENT_NOT_FOUND', 'Frame descriptor is not a literal in-scope iframe.');
  }
  const top = page.mainFrame();
  const selection = await evalPlugin(top, page, { op: 'frame', selector: frame.selector });
  if (!selection?.success) return selection || failure('ELEMENT_NOT_FOUND');
  const hits = [];
  for (const child of page.frames()) {
    if (child === top || child.isDetached?.()) continue;
    let identity;
    try { identity = await child.evaluate(pageSitePlugin, { op: 'frameIdentity' }); }
    catch { continue; }
    if (identity?.direct && identity.index === selection.index) hits.push(child);
  }
  if (hits.length !== 1) return failure(hits.length ? 'ELEMENT_AMBIGUOUS' : 'ELEMENT_NOT_FOUND');
  const verified = await evalPlugin(top, page, { op: 'frame', selector: frame.selector });
  if (!verified?.success || verified.documentId !== selection.documentId || verified.token !== selection.token || verified.index !== selection.index) {
    return failure('ELEMENT_NOT_FOUND');
  }
  const scope = await evalPlugin(hits[0], page, { op: 'scope', scope: frame.siteScope });
  if (!scope?.success) return failure('ELEMENT_NOT_FOUND');
  return { success: true, frameId: frameIdFor(executor, page, hits[0]), target: hits[0] };
}

async function guard(frame, page, args, action, frameId) {
  return evalPlugin(frame, page, {
    op: 'guard',
    pin: args.sitePlugin,
    args: { id: elementIdOf(args), selector: args.selector },
    action,
    frameId,
  });
}

function captureFrame(args) {
  if (args.frame?.kind === 'iframe' && args.frame.selector && args.frame.siteScope?.length) return args.frame;
  const selector = args.frame?.element?.selectorHint;
  const origin = args.frame?.origin;
  if (!selector || !origin) return null;
  return { kind: 'iframe', selector, siteScope: [origin] };
}

export async function executeSitePlugin(executor, { action, args, page, ownerSessionId, executionContextId }) {
  const id = elementIdOf(args);
  const denied = foreign(executor, id, executionContextId, ownerSessionId);
  if (denied) return denied;
  if (MUTATIONS.has(action) && executor.automationPaused) return failure('AUTOMATION_PAUSED', 'Automation is paused.');

  let target;
  let frameId;
  const captureInFrame = action === 'CAPTURE_DESCRIPTOR' && Number.isInteger(args.frameId) && args.frameId > 0;
  if (action === 'RESOLVE_DESCRIPTOR' || action === 'INSPECT_DESCRIPTOR' || (action === 'CAPTURE_DESCRIPTOR' && !captureInFrame)) {
    const selected = await resolvePluginFrame(executor, page, args.frame || { kind: 'top' });
    if (!selected.success) return selected;
    target = selected.target;
    frameId = selected.frameId;
  } else if (captureInFrame) {
    const frame = captureFrame(args);
    if (!frame) return failure('CAPTURE_INSUFFICIENT_EVIDENCE', 'Iframe capture needs a literal selector and origin.');
    const selected = await resolvePluginFrame(executor, page, frame);
    if (!selected.success || selected.frameId !== args.frameId) return failure('CAPTURE_INSUFFICIENT_EVIDENCE', 'Iframe capture could not be re-verified.');
    target = selected.target;
    frameId = selected.frameId;
  } else {
    frameId = Number.isInteger(args.frameId) ? args.frameId : 0;
    target = frameForId(executor, page, frameId);
    if (!target) return failure(args.sitePlugin ? 'DOCUMENT_CHANGED' : 'ELEMENT_NOT_FOUND', 'Plugin frame is gone.');
  }

  if (action === 'PAGE_IDENTITY') return evalPlugin(target, page, { op: 'identity', frameId });
  if (action === 'RESOLVE_DESCRIPTOR' || action === 'INSPECT_DESCRIPTOR') {
    const result = await evalPlugin(target, page, {
      op: 'resolve',
      descriptor: args.descriptor,
      frameId,
      frameScope: args.frame?.kind === 'iframe' ? args.frame.siteScope : undefined,
    });
    if (result?.success && result.elementId) remember(executor, result.elementId, executionContextId, ownerSessionId);
    return result;
  }
  if (action === 'CAPTURE_DESCRIPTOR') {
    const frame = frameId === 0 ? { kind: 'top' } : (captureFrame(args) || { kind: 'top' });
    const result = await evalPlugin(target, page, { op: 'capture', elementId: args.elementId, frameId, frame });
    if (result?.success) {
      remember(executor, args.elementId, executionContextId, ownerSessionId);
      if (result.elementId) remember(executor, result.elementId, executionContextId, ownerSessionId);
    }
    return result;
  }

  if (args.sitePlugin) {
    const guarded = await guard(target, page, args, action, frameId);
    if (!guarded?.success) return withPreDispatchFlag(guarded || failure('DOCUMENT_CHANGED'));
  }
  if (!id || !ID_RE.test(id)) return failure('ELEMENT_NOT_FOUND', 'Plugin element id is invalid.');
  const locator = target.locator(`[data-browserctrl-id="${id}"]`);

  if (action === 'CLICK') {
    const label = await locator.evaluate(element => String(element.getAttribute('aria-label') || element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300));
    // Plugin approval never synthesizes confirmSensitive. A smuggled flag cannot pass the gate.
    const approved = args.sitePlugin ? false : args.confirmSensitive === true;
    if (isSensitiveAction(label) && !approved) {
      return failure('SENSITIVE_ACTION_REQUIRES_CONFIRMATION', `Refusing sensitive click without confirmSensitive: ${label}`);
    }
    await locator.click({
      button: args.button === 'right' ? 'right' : 'left',
      clickCount: args.clickCount === 2 ? 2 : 1,
      timeout: args.timeoutMs || 10_000,
    });
    return { success: true, id, label };
  }
  if (action === 'TYPE') {
    if (args._secretGuards !== undefined && !secretGuardsAllowed(args._secretGuards, typeof target.url === 'function' ? target.url() : target.url).ok) {
      return failure('SECRET_ORIGIN_MISMATCH', 'Secret origin does not match the target frame.');
    }
    const text = String(args.text ?? '');
    if (args.mode === 'append') await locator.pressSequentially(text);
    else await locator.fill(text);
    if (args.submit === 'enter') await locator.press('Enter');
    return { success: true, id, charsTyped: text.length, mode: args.mode === 'append' ? 'append' : 'replace' };
  }
  if (action === 'READ_VALUE') {
    return locator.evaluate((element, elementId) => {
      const tag = element.tagName.toLowerCase();
      const editable = element.isContentEditable === true || ['', 'true', 'plaintext-only'].includes(element.getAttribute?.('contenteditable'));
      let host = element;
      if (editable) {
        const flag = node => node && (node.isContentEditable === true || ['', 'true', 'plaintext-only'].includes(node.getAttribute?.('contenteditable')));
        while (host.parentElement && flag(host.parentElement)) host = host.parentElement;
      }
      const hasMedia = editable && !!host.querySelector?.('img,video,iframe,canvas,object,embed,svg,audio');
      // Same rich-text normalization as the extension: one newline per block, one trailing newline dropped.
      // aria-hidden and data-slate-placeholder text is a hint, not the value.
      // Non-text content (image, video, frame, embed) keeps the empty string and sets hasNonTextContent.
      const meaningfulText = current => {
        if (!current?.childNodes) return current?.textContent || '';
        const noise = node => node?.nodeType === 1 && (node.getAttribute?.('aria-hidden') === 'true' || node.hasAttribute?.('data-slate-placeholder'));
        const parts = [];
        const walk = node => {
          for (const child of node.childNodes || []) {
            if (child.nodeType === 3) parts.push(child.nodeValue || '');
            else if (child.nodeType === 1 && !noise(child)) walk(child);
          }
        };
        walk(current);
        return parts.join('');
      };
      const renderedText = current => {
        if (!current?.childNodes) return String(current?.innerText ?? current?.textContent ?? '').replace(/\n$/, '');
        const noise = node => node?.nodeType === 1 && (node.getAttribute?.('aria-hidden') === 'true' || node.hasAttribute?.('data-slate-placeholder'));
        const isBlock = node => node?.nodeType === 1 && /^(address|blockquote|dd|div|dl|dt|figcaption|figure|h[1-6]|li|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)$/.test((node.tagName || '').toLowerCase());
        const textUnder = node => {
          let out = '';
          for (const child of node.childNodes || []) {
            if (noise(child)) continue;
            if (child.nodeType === 3) out += child.nodeValue || '';
            else if (child.nodeType === 1) {
              if ((child.tagName || '').toLowerCase() === 'br') out += '\n';
              else out += textUnder(child);
            }
          }
          return out;
        };
        const linesOf = node => {
          const lines = [];
          let inline = '';
          let sawBlock = false;
          const flush = () => { lines.push(inline); inline = ''; };
          for (const child of node.childNodes || []) {
            if (noise(child)) continue;
            if (child.nodeType === 3) {
              const text = child.nodeValue || '';
              if (!(sawBlock && text.trim() === '')) inline += text;
              continue;
            }
            if (child.nodeType !== 1) continue;
            const tag = (child.tagName || '').toLowerCase();
            if (tag === 'br') { flush(); continue; }
            if (isBlock(child)) {
              if (inline.trim() !== '') flush();
              else inline = '';
              lines.push(...linesOf(child));
              sawBlock = true;
              continue;
            }
            inline += textUnder(child);
          }
          if (inline.length || lines.length === 0) lines.push(inline);
          return lines;
        };
        return linesOf(current).join('\n').replace(/\n$/, '');
      };
      const value = tag === 'input' || tag === 'textarea' || tag === 'select'
        ? element.value
        : editable ? (meaningfulText(host).trim() === '' && !hasMedia ? '' : renderedText(host))
        : (element.innerText || element.textContent || '');
      const checked = element.type === 'checkbox' || element.type === 'radio' ? !!element.checked : undefined;
      return { success: true, id: elementId, tag, value, checked, ...(hasMedia ? { hasNonTextContent: true } : {}) };
    }, id);
  }
  if (action === 'INSPECT') {
    return locator.evaluate((element, elementId) => {
      const link = element.closest?.('a[href]') || (element.tagName === 'A' && element.hasAttribute('href') ? element : null);
      const href = link ? link.href : undefined;
      const attributes = {};
      let count = 0;
      for (const attribute of element.attributes || []) {
        if (count >= 30) break;
        attributes[attribute.name] = String(attribute.value).slice(0, 200);
        count += 1;
      }
      if (href) attributes.href = href;
      return {
        success: true, id: elementId, tag: element.tagName.toLowerCase(), attributes,
        ...(href ? { href } : {}),
        innerText: String(element.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 500),
      };
    }, id);
  }
  if (action === 'GET_TEXT') {
    const limit = Math.min(Math.max(100, args.maxChars || 20_000), 200_000);
    const text = String(await locator.evaluate(element => (element.innerText || element.textContent || ''))).trim();
    const truncated = text.length > limit;
    return { success: true, text: text.slice(0, limit), totalChars: text.length, truncated, totalCharsExact: !truncated, mode: 'readable', source: args.selector || id };
  }
  if (action === 'KEY') {
    const key = String(args.key || '');
    if (!key) return failure('INVALID_ARGS', 'key is required');
    await locator.focus();
    await page.keyboard.press(key);
    return { success: true, id, key };
  }
  if (action === 'SET_CHECKED') {
    if (args.checked) await locator.check();
    else await locator.uncheck();
    return { success: true, id, checked: Boolean(args.checked) };
  }
  if (action === 'SELECT_OPTION') {
    let selection;
    if (typeof args.value === 'string') selection = { value: args.value };
    else if (typeof args.label === 'string') selection = { label: args.label };
    else if (Number.isInteger(args.index)) selection = { index: args.index };
    else return failure('INVALID_ARGS', 'value, label, or index is required');
    const selected = await locator.selectOption(selection);
    return { success: true, id, selected };
  }
  if (action === 'WAIT' || action === 'WAIT_FOR_TEXT') return { success: true, waitedMs: 0, found: true, selector: args.selector };
  return failure('CAPABILITY_UNAVAILABLE', `${action} is not a site-plugin action`);
}
