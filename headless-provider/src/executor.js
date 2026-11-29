import { fillForm } from './fillForm.js';
import { maskStrings } from '../../broker/src/secrets.js';
import { secretGuardsAllowed } from '../../broker/src/sitePatterns.js';
import {
  findMatches,
  isSensitiveAction,
  resolveElement,
  scanElements,
} from './elements.js';
import { executeSitePlugin, isSitePluginCommand, rejectForeignHandle } from './sitePlugin.js';

function failure(action, code, error, extra = {}) {
  return { action, success: false, code, error, ...extra };
}

function safeHttpUrl(value) {
  if (value === 'about:blank') return value;
  const parsed = new URL(value);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Only http(s) URLs are supported');
  return parsed.href;
}

async function settleAfterClick(page, beforeUrl, timeoutMs = 2_000) {
  const canWaitUrl = typeof page?.waitForURL === 'function';
  const canWaitLoad = typeof page?.waitForLoadState === 'function';
  if (!canWaitUrl && !canWaitLoad) return;
  if (canWaitUrl && beforeUrl) {
    try {
      await page.waitForURL((url) => String(url) !== beforeUrl, { timeout: 220 });
    } catch {}
  }
  if (canWaitLoad) {
    try {
      const waitMs = page.url() !== beforeUrl ? timeoutMs : 150;
      await page.waitForLoadState('domcontentloaded', { timeout: waitMs });
    } catch {}
  }
}

async function pageContext(page, tabId) {
  const url = page.url();
  let origin = null;
  let host = null;
  try {
    const parsed = new URL(url);
    origin = parsed.origin;
    host = parsed.host;
  } catch {}
  return { tabId, url, title: await page.title(), origin, host };
}

async function readableText(page, args) {
  const selector = args.selector || null;
  const mode = args.mode === 'outline' ? 'outline' : 'readable';
  const root = selector
    ? page.locator(selector).first()
    : page.locator('main, article, body').first();
  if (await root.count() === 0) return failure('GET_TEXT', 'NO_CONTENT', 'No readable root matched');
  if (mode === 'outline') {
    const cap = Math.min(Math.max(1, args.maxHeadings || 100), 200);
    const headings = await root.locator('h1, h2, h3, h4, h5, h6').evaluateAll((nodes, limit) => nodes
      .slice(0, limit)
      .map((heading) => ({
        level: Number(heading.tagName.slice(1)),
        text: (heading.innerText || heading.textContent || '').replace(/\s+/g, ' ').trim(),
        id: heading.id || undefined,
      }))
      .filter((heading) => heading.text), cap);
    return { success: true, mode, source: selector || 'document', headingCount: headings.length, headings };
  }
  const fullText = (await root.innerText()).trim();
  const lines = fullText.split(/\r?\n/);
  const normalize = (value) => String(value || '').replace(/\s*#\s*$/, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const find = (wanted, from = 0) => lines.findIndex((line, index) => index >= from && normalize(line) === normalize(wanted));
  let start = 0;
  let end = lines.length;
  if (args.startHeading) {
    start = find(args.startHeading);
    if (start < 0) return failure('GET_TEXT', 'HEADING_NOT_FOUND', `Start heading not found: ${args.startHeading}`);
  }
  if (args.endBeforeHeading) {
    end = find(args.endBeforeHeading, start + 1);
    if (end < 0) return failure('GET_TEXT', 'HEADING_NOT_FOUND', `End heading not found: ${args.endBeforeHeading}`);
  }
  const text = lines.slice(start, end).join('\n').trim();
  const limit = Math.min(Math.max(100, args.maxChars || 20_000), 100_000);
  return {
    success: true,
    mode,
    source: selector || 'document',
    documentChars: fullText.length,
    totalChars: text.length,
    truncated: text.length > limit,
    text: text.slice(0, limit),
  };
}

async function scrollPage(page, args) {
  return page.evaluate(async (options) => {
    const element = options.selector ? document.querySelector(options.selector) : null;
    if (options.selector && !element) {
      return { success: false, code: 'SELECTOR_NOT_FOUND', error: `No element matches ${options.selector}` };
    }
    const target = element || document.scrollingElement || document.documentElement;
    const useWindow = !element;
    const position = () => ({
      x: useWindow ? window.scrollX : target.scrollLeft,
      y: useWindow ? window.scrollY : target.scrollTop,
      maxX: Math.max(0, target.scrollWidth - (useWindow ? window.innerWidth : target.clientWidth)),
      maxY: Math.max(0, target.scrollHeight - (useWindow ? window.innerHeight : target.clientHeight)),
    });
    const before = position();
    const requestedX = Number.isFinite(options.toX)
      ? options.toX
      : before.x + (Number.isFinite(options.deltaX) ? options.deltaX : 0);
    const requestedY = Number.isFinite(options.toY)
      ? options.toY
      : before.y + (Number.isFinite(options.deltaY) ? options.deltaY : 0);
    const behavior = options.behavior === 'smooth' ? 'smooth' : 'instant';
    if (useWindow) window.scrollTo({ left: requestedX, top: requestedY, behavior });
    else target.scrollTo({ left: requestedX, top: requestedY, behavior });
    if (behavior === 'smooth') {
      await new Promise((resolve) => {
        const startedAt = performance.now();
        let previous = position();
        let stableFrames = 0;
        const check = () => {
          const current = position();
          if (current.x === previous.x && current.y === previous.y) stableFrames += 1;
          else stableFrames = 0;
          previous = current;
          if (stableFrames >= 3 || performance.now() - startedAt >= 750) resolve();
          else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      });
    }
    return { success: true, selector: options.selector || null, behavior, before, ...position() };
  }, {
    selector: typeof args.selector === 'string' ? args.selector : null,
    toX: Number.isFinite(args.toX) ? Number(args.toX) : undefined,
    toY: Number.isFinite(args.toY) ? Number(args.toY) : undefined,
    deltaX: Number.isFinite(args.deltaX) ? Number(args.deltaX) : 0,
    deltaY: Number.isFinite(args.deltaY) ? Number(args.deltaY) : 0,
    behavior: args.behavior,
  });
}

export class HeadlessExecutor {
  constructor(manager) {
    this.manager = manager;
    this.automationPaused = false;
    this.pluginHandles = new Map();
    this.pluginFrames = new WeakMap();
  }

  async execute(command) {
    const args = command.args && typeof command.args === 'object' ? command.args : command;
    const proxyValues = this.manager.sessions?.get(command.brokerSession?.executionContextId)?.secretValues || [];
    const sessionKey = this.manager.explicitLifecycle ? command.brokerSession?.executionContextId : command.brokerSession?.sessionId;
    const session = this.manager.sessions?.get(sessionKey);
    if (this.manager.explicitLifecycle && session && session.ownerSessionId !== command.brokerSession?.sessionId) return failure(String(command.action || '').toUpperCase(), 'CONTEXT_LOST', 'Context belongs to another session.');
    session?.diagnostics.rememberSecrets((Array.isArray(args._secretRedactions) ? args._secretRedactions : []).map(secret => secret?.value));
    const action = String(command.action || '').toUpperCase();
    const resolved = !['SESSION_OPEN', 'SESSION_CLOSE', 'CREATE_TAB', 'LIST_TABS', 'EXPORT_STORAGE_STATE'].includes(action)
      ? this.manager.resolvePage(sessionKey, args.tabId) : null;
    const operation = cancellation => this.executeCommand(command, cancellation);
    const result = resolved && session?.diagnostics && action !== 'HANDLE_DIALOG'
      ? { action, ...await session.diagnostics.guard(resolved.tabId, operation) }
      : await operation();
    // Playwright errors and page metadata may contain the submitted value too.
    const values = (Array.isArray(args._secretRedactions) ? args._secretRedactions.map(secret => secret?.value) : []).concat(proxyValues)
      .filter(value => typeof value === 'string' && value).sort((a, b) => b.length - a.length);
    const redact = value => {
      if (typeof value === 'string') return values.reduce((out, text) => out.replaceAll(text, '[REDACTED]'), value);
      if (Array.isArray(value)) return value.map(redact);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]));
      return value;
    };
    return maskStrings(redact(result), proxyValues.map(value => ({ name: 'proxy', value })));
  }

  async executeCommand(command, cancellation = {}) {
    const action = String(command.action || '').toUpperCase();
    const args = command.args && typeof command.args === 'object' ? command.args : command;
    let sessionId = command.brokerSession?.sessionId;
    if (!sessionId) return failure(action, 'SESSION_REQUIRED', 'Headless commands require brokerSession.sessionId');
    if (args.containerSelector) return failure(action, 'UNSUPPORTED_PARAMETER', 'Container-scoped semantic discovery currently requires the WebExtension provider. Scope will not be silently ignored.');
    try {
      const executionContextId = command.brokerSession?.executionContextId;
      if (action === 'SESSION_OPEN') return await this.manager.openSession(sessionId, executionContextId, args.contextConfig || {});
      if (action === 'SESSION_CLOSE') return await this.manager.closeContext(sessionId, executionContextId);
      if (this.manager.explicitLifecycle) {
        const context = this.manager.sessions.get(executionContextId);
        if (!context || context.ownerSessionId !== sessionId) return failure(action, 'CONTEXT_LOST', 'Context was lost; explicitly reset the session.');
        sessionId = executionContextId;
      }
      if (action === 'EXPORT_STORAGE_STATE') return await this.manager.exportStorageState(sessionId, args);
      if (action === 'CREATE_TAB') {
        const url = safeHttpUrl(args.url || 'about:blank');
        const { tabId, page } = await this.manager.createTab(sessionId, url, { timeoutMs: args.timeoutMs });
        const diagnostics = this.manager.sessions?.get(sessionId)?.diagnostics;
        const context = diagnostics ? await diagnostics.guard(tabId, () => pageContext(page, tabId)) : await pageContext(page, tabId);
        if (context.success === false) return { action, tabId, ...context };
        return {
          action, success: true, status: 'complete', tabId, url: context.url, title: context.title,
          loadCompleted: true, _pageContext: context,
        };
      }
      if (action === 'LIST_TABS') {
        return { action, success: true, tabs: await this.manager.listTabs(sessionId) };
      }
      const resolved = this.manager.resolvePage(sessionId, args.tabId);
      if (!resolved) {
        return failure(action, args._secretGuards !== undefined ? 'SECRET_ORIGIN_MISMATCH' : 'TARGET_TAB_NOT_FOUND', 'No tab in this isolated session matches the requested tab id');
      }
      const { tabId, page } = resolved;
      const diagnostics = this.manager.sessions?.get(sessionId)?.diagnostics;
      if (action === 'HANDLE_DIALOG') return { action, ...(diagnostics ? await diagnostics.handleDialog(tabId, args) : failure(action, 'NO_DIALOG_OPEN', 'No open JavaScript dialog on this tab.')) };
      const dialogFailure = diagnostics?.dialogFailure(tabId);
      if (dialogFailure) return { action, ...dialogFailure };
      if (action === 'GET_LOGS' || action === 'READ_NETWORK') return { action, ...diagnostics.read(action === 'GET_LOGS' ? 'console' : 'network', tabId, args) };
      if (isSitePluginCommand(action, args)) {
        const denied = rejectForeignHandle(this, args,
          command.brokerSession.executionContextId || command.brokerSession.sessionId,
          command.brokerSession.sessionId);
        if (denied) return { action, ...denied };
      }
      const before = await pageContext(page, tabId);
      if (cancellation.failure) return { action, ...cancellation.failure };
      if (isSitePluginCommand(action, args)) {
        const payload = await executeSitePlugin(this, {
          action, args, page, tabId,
          ownerSessionId: command.brokerSession.sessionId,
          executionContextId: command.brokerSession.executionContextId || command.brokerSession.sessionId,
        });
        return { action, _pageContext: before, ...payload };
      }
      if (action === 'SCAN') {
        const elements = await scanElements(page, args);
        return {
          action, success: true, elements, count: elements.length,
          actionability: {
            interactiveCount: elements.length,
            inViewportCount: elements.filter((element) => element.inViewport).length,
            likelyVisualUi: elements.length < 3,
          },
          _pageContext: before,
        };
      }
      if (action === 'FIND') {
        const elements = await scanElements(page, { includeOffscreen: true, maxElements: 400 });
        const matches = findMatches(elements, args.query, args.limit || 10);
        const recommended = matches.length === 1 ? matches[0] : null;
        return {
          action, success: true, query: args.query, elements: matches, count: matches.length,
          recommendedAction: recommended ? {
            tool: ['textbox'].includes(recommended.role) ? 'type_text' : 'click_element',
            arguments: { query: args.query },
          } : null,
          _pageContext: before,
        };
      }
      if (action === 'GET_TEXT') {
        const payload = await readableText(page, args);
        return { action, _pageContext: before, ...payload };
      }
      if (action === 'SNAPSHOT') {
        const state = await page.evaluate(() => ({
          readyState: document.readyState,
          scroll: { x: window.scrollX, y: window.scrollY },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          documentMeta: {
            characterSet: document.characterSet,
            lang: document.documentElement.lang || null,
            linkCount: document.links.length,
            formCount: document.forms.length,
          },
        }));
        return { action, success: true, _pageContext: before, ...state };
      }
      if (action === 'SCROLL') {
        const payload = await scrollPage(page, args);
        return { action, _pageContext: before, ...payload };
      }
      if (action === 'CLICK') {
        const resolvedElement = await resolveElement(page, args);
        if (resolvedElement.error) return { action, _pageContext: before, ...resolvedElement.error };
        const { locator, element, resolvedFromQuery } = resolvedElement;
        if (isSensitiveAction(element.label) && args.confirmSensitive !== true) {
          return failure(
            action,
            'SENSITIVE_ACTION_REQUIRES_CONFIRMATION',
            `Refusing sensitive click without confirmSensitive: ${element.label}`,
            { candidate: element, _pageContext: before },
          );
        }
        await locator.scrollIntoViewIfNeeded();
        await locator.click({
          button: args.button === 'right' ? 'right' : 'left',
          clickCount: args.clickCount === 2 ? 2 : 1,
          timeout: args.timeoutMs || 10_000,
        });
        await settleAfterClick(page, before.url);
        const after = await pageContext(page, tabId);
        return {
          action, success: true, id: element.id, label: element.label,
          button: args.button === 'right' ? 'right' : 'left', resolvedFromQuery,
          navigated: Boolean(after.url && before.url && after.url !== before.url),
          _pageContext: before, after,
        };
      }
      if (action === 'CLICK_AT') {
        if (!Number.isFinite(args.x) || !Number.isFinite(args.y)) {
          return failure(action, 'INVALID_ARGS', 'x and y are required', { _pageContext: before });
        }
        const coordinateTarget = await page.evaluate(({ x, y }) => {
          const element = document.elementFromPoint(x, y);
          if (!element) return null;
          const label = element.getAttribute('aria-label')
            || element.closest('label')?.innerText
            || element.innerText
            || element.getAttribute('title')
            || element.getAttribute('name')
            || element.tagName;
          return {
            label: String(label || '').replace(/\s+/g, ' ').trim().slice(0, 300),
            tag: element.tagName.toLowerCase(),
            role: element.getAttribute('role') || null,
          };
        }, { x: Number(args.x), y: Number(args.y) });
        if (coordinateTarget && isSensitiveAction(coordinateTarget.label) && args.confirmSensitive !== true) {
          return failure(
            action,
            'SENSITIVE_ACTION_REQUIRES_CONFIRMATION',
            `Refusing sensitive coordinate click without confirmSensitive: ${coordinateTarget.label}`,
            { candidate: coordinateTarget, _pageContext: before },
          );
        }
        await page.mouse.click(Number(args.x), Number(args.y), {
          button: args.button === 'right' ? 'right' : 'left',
          clickCount: args.clickCount === 2 ? 2 : 1,
        });
        return {
          action, success: true, x: Number(args.x), y: Number(args.y),
          button: args.button === 'right' ? 'right' : 'left', _pageContext: before,
          after: await pageContext(page, tabId),
        };
      }
      if (action === 'FILL_FORM') {
        const result = await fillForm(page, args, diagnostics, tabId, cancellation);
        return { action, ...result, _pageContext: before, after: diagnostics?.dialogFailure(tabId) || await pageContext(page, tabId) };
      }
      if (action === 'TYPE') {
        const resolvedElement = await resolveElement(page, args, { editable: true });
        if (resolvedElement.error) return args._secretGuards !== undefined ? failure(action, 'SECRET_ORIGIN_MISMATCH', 'Cannot verify the typing target.') : { action, _pageContext: before, ...resolvedElement.error };
        const { locator, element, resolvedFromQuery } = resolvedElement;
        let target = locator;
        let handle;
        try {
          if (args._secretGuards !== undefined) {
            // Pin the element so a locator cannot resolve into another document
            // after authorization. A detached handle fails without typing.
            try {
              handle = await locator.elementHandle();
              const frame = await handle?.ownerFrame();
              if (!frame || !secretGuardsAllowed(args._secretGuards, frame.url()).ok) throw new Error('unverified');
              target = handle;
            } catch {
              return failure(action, 'SECRET_ORIGIN_MISMATCH', 'Secret origin does not match the target frame.');
            }
          }
          if (args.mode === 'append') {
            if (handle) await handle.type(String(args.text ?? ''));
            else await target.pressSequentially(String(args.text ?? ''));
          } else await target.fill(String(args.text ?? ''));
          if (args.submit === 'enter' && !cancellation.failure) await target.press('Enter');
        } finally { await handle?.dispose(); }
        return {
          action, success: true, id: element.id, label: element.label, resolvedFromQuery,
          charsTyped: String(args.text ?? '').length, mode: args.mode === 'append' ? 'append' : 'replace',
          formSubmitted: args.submit === 'enter', _pageContext: before,
          after: await pageContext(page, tabId),
        };
      }
      if (action === 'READ_VALUE') {
        const resolvedElement = await resolveElement(page, args);
        if (resolvedElement.error) return { action, _pageContext: before, ...resolvedElement.error };
        const value = await resolvedElement.locator.evaluate((element) => {
          const tag = element.tagName.toLowerCase();
          const editable = element.isContentEditable === true || ['', 'true', 'plaintext-only'].includes(element.getAttribute?.('contenteditable'));
          let host = element;
          if (editable) {
            const flag = node => node && (node.isContentEditable === true || ['', 'true', 'plaintext-only'].includes(node.getAttribute?.('contenteditable')));
            while (host.parentElement && flag(host.parentElement)) host = host.parentElement;
          }
          const hasMedia = editable && !!host.querySelector?.('img,video,iframe,canvas,object,embed,svg,audio');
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
          let read;
          if (element.type === 'password') read = null;
          else if (tag === 'input' || tag === 'textarea' || tag === 'select') read = element.value;
          else if (editable) {
            const raw = meaningfulText(host);
            read = raw.trim() === '' && !hasMedia ? '' : renderedText(host);
          } else read = element.textContent;
          return {
            value: read,
            checked: 'checked' in element ? Boolean(element.checked) : undefined,
            selectedIndex: 'selectedIndex' in element ? element.selectedIndex : undefined,
            ...(hasMedia ? { hasNonTextContent: true } : {}),
          };
        });
        return {
          action, success: true, id: resolvedElement.element.id, label: resolvedElement.element.label,
          resolvedFromQuery: resolvedElement.resolvedFromQuery, ...value, _pageContext: before,
        };
      }
      if (action === 'WAIT') {
        if (!args.selector) return failure(action, 'INVALID_ARGS', 'selector is required', { _pageContext: before });
        await page.locator(args.selector).first().waitFor({ state: 'visible', timeout: args.timeoutMs || 8_000 });
        return { action, success: true, selector: args.selector, _pageContext: before };
      }
      if (action === 'WAIT_FOR_TEXT') {
        const expected = String(args.text || '').toLowerCase();
        if (!expected) return failure(action, 'INVALID_ARGS', 'text is required', { _pageContext: before });
        const absent = args.state === 'absent';
        await page.waitForFunction(
          ({ wanted, shouldBeAbsent }) => {
            const present = (document.body?.innerText || '').toLowerCase().includes(wanted);
            return shouldBeAbsent ? !present : present;
          },
          { wanted: expected, shouldBeAbsent: absent },
          { timeout: args.timeoutMs || 8_000 },
        );
        return { action, success: true, text: args.text, state: absent ? 'absent' : 'visible', _pageContext: before };
      }
      if (action === 'HOVER') {
        const resolvedElement = await resolveElement(page, args);
        if (resolvedElement.error) return { action, _pageContext: before, ...resolvedElement.error };
        await resolvedElement.locator.hover();
        return {
          action, success: true, id: resolvedElement.element.id, label: resolvedElement.element.label,
          resolvedFromQuery: resolvedElement.resolvedFromQuery, _pageContext: before,
        };
      }
      if (action === 'KEY') {
        let target = null;
        if (args.query || args.id) {
          target = await resolveElement(page, args);
          if (target.error) return { action, _pageContext: before, ...target.error };
          await target.locator.focus();
        }
        const modifierNames = { ctrl: 'Control', alt: 'Alt', shift: 'Shift', meta: 'Meta' };
        const key = [...new Set(Array.isArray(args.modifiers) ? args.modifiers : [])]
          .map((modifier) => modifierNames[modifier])
          .filter(Boolean)
          .concat(String(args.key || ''))
          .join('+');
        if (!args.key) return failure(action, 'INVALID_ARGS', 'key is required', { _pageContext: before });
        await page.keyboard.press(key);
        return { action, success: true, key, id: target?.element.id || null, _pageContext: before };
      }
      if (action === 'SELECT_OPTION') {
        const resolvedElement = await resolveElement(page, args, { selectable: true });
        if (resolvedElement.error) return { action, _pageContext: before, ...resolvedElement.error };
        let selection;
        if (typeof args.value === 'string') selection = { value: args.value };
        else if (typeof args.label === 'string') selection = { label: args.label };
        else if (Number.isInteger(args.index)) selection = { index: args.index };
        else return failure(action, 'INVALID_ARGS', 'value, label, or index is required', { _pageContext: before });
        const selected = await resolvedElement.locator.selectOption(selection);
        return {
          action, success: true, id: resolvedElement.element.id, selected,
          resolvedFromQuery: resolvedElement.resolvedFromQuery, _pageContext: before,
        };
      }
      if (action === 'SET_CHECKED') {
        const resolvedElement = await resolveElement(page, args, { checkable: true });
        if (resolvedElement.error) return { action, _pageContext: before, ...resolvedElement.error };
        if (args.checked) await resolvedElement.locator.check();
        else await resolvedElement.locator.uncheck();
        return {
          action, success: true, id: resolvedElement.element.id, checked: Boolean(args.checked),
          resolvedFromQuery: resolvedElement.resolvedFromQuery, _pageContext: before,
        };
      }
      if (action === 'INSPECT') {
        const resolvedElement = await resolveElement(page, args);
        if (resolvedElement.error) return { action, _pageContext: before, ...resolvedElement.error };
        const inspection = await resolvedElement.locator.evaluate((element) => ({
          attributes: Object.fromEntries([...element.attributes].map((attribute) => [attribute.name, attribute.value])),
          innerText: (element.innerText || element.textContent || '').slice(0, 4_000),
          outerHTMLHead: element.outerHTML.slice(0, 4_000),
        }));
        return { action, success: true, element: resolvedElement.element, ...inspection, _pageContext: before };
      }
      if (action === 'NAVIGATE') {
        if (args.url) await page.goto(safeHttpUrl(args.url), { waitUntil: 'load', timeout: args.navigationTimeoutMs || 15_000 });
        else if (args.historyAction === 'back') await page.goBack({ waitUntil: 'load', timeout: args.navigationTimeoutMs || 15_000 });
        else if (args.historyAction === 'forward') await page.goForward({ waitUntil: 'load', timeout: args.navigationTimeoutMs || 15_000 });
        else if (args.historyAction === 'reload') await page.reload({ waitUntil: 'load', timeout: args.navigationTimeoutMs || 15_000 });
        else return failure(action, 'INVALID_ARGS', 'url or historyAction is required', { _pageContext: before });
        const afterContext = await pageContext(page, tabId);
        return {
          action, success: true, _pageContext: before,
          after: { navigationStarted: true, navigationCompleted: true, finalUrl: afterContext.url, title: afterContext.title },
        };
      }
      if (action === 'WAIT_LOAD') {
        await page.waitForLoadState('load', { timeout: args.timeoutMs || 15_000 });
        return { action, success: true, status: 'complete', _pageContext: await pageContext(page, tabId) };
      }
      if (action === 'ACTIVATE_TAB') {
        this.manager.activate(sessionId, tabId);
        return { action, success: true, tabId, _pageContext: before };
      }
      if (action === 'CLOSE_TAB') {
        await this.manager.closeTab(sessionId, tabId);
        return { action, success: true, closedTabId: tabId, _pageContext: before };
      }
      if (action === 'CAPTURE_AT_VIEWPORT') {
        const presets = { desktop: { width: 1280, height: 720 }, mobile: { width: 375, height: 667 } };
        const size = presets[args.viewport] || {
          width: Math.min(Math.max(320, args.width || 1280), 3840),
          height: Math.min(Math.max(240, args.height || 720), 2160),
        };
        const previous = page.viewportSize();
        await page.setViewportSize(size);
        const data = (await page.screenshot({ type: 'png' })).toString('base64');
        if (previous) await page.setViewportSize(previous);
        return {
          action, success: true, _pageContext: before, data, format: 'png', contentType: 'image/png',
          width: size.width, height: size.height, capturedAt: new Date().toISOString(),
        };
      }
      return failure(
        action,
        'CAPABILITY_UNAVAILABLE',
        `${action} is not implemented by the current headless provider`,
        { requiredTier: 'headless-extended-actions', _pageContext: before },
      );
    } catch (error) {
      return failure(action, error.code || 'HEADLESS_COMMAND_FAILED', error.message || error.error || String(error), error.dialog ? { dialog: error.dialog, recoveryHint: error.recoveryHint, tabId: error.tabId } : {});
    }
  }
}
