const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button',
  'input:not([type="hidden"])',
  'textarea',
  'select',
  '[role="button"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="textbox"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="combobox"]',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[contenteditable="plaintext-only"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function normalized(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function matcher(query) {
  const source = String(query || '').trim();
  if (!source) return null;
  try { return new RegExp(source, 'i'); } catch {
    return new RegExp(source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }
}

function matchScore(element, query, regex) {
  const wanted = normalized(query).replace(/^\^|\$$/g, '');
  const label = normalized(element.label);
  let score = 0;
  if (label && label === wanted) score = 100;
  else if (regex.test(element.label || '')) score = 80;
  else {
    const secondary = [element.role, element.type, element.name, element.href]
      .filter(Boolean)
      .join(' ');
    regex.lastIndex = 0;
    if (secondary && regex.test(secondary)) score = 50;
    else if (element.context) {
      regex.lastIndex = 0;
      if (regex.test(element.context)) score = 45;
    }
  }
  const hint = normalized(element.placeholder);
  if (hint) {
    let hintScore = 0;
    if (hint === wanted) hintScore = 70;
    else if (wanted && hint.startsWith(wanted)) hintScore = 62;
    else if (wanted && hint.includes(wanted)) hintScore = 55;
    else {
      regex.lastIndex = 0;
      if (regex.test(element.placeholder || '')) hintScore = 45;
    }
    score = Math.max(score, hintScore);
  }
  return score;
}

function hostArea(element) {
  const rect = element?.rect;
  return rect && rect.width > 0 && rect.height > 0 ? rect.width * rect.height : 0;
}

export async function scanElements(page, { includeOffscreen = false, maxElements = 150 } = {}) {
  const cap = Math.min(Math.max(1, maxElements || 150), 400);
  return page.locator(INTERACTIVE_SELECTOR).evaluateAll((nodes, options) => {
    window.__browserctrlHeadlessElementCounter = window.__browserctrlHeadlessElementCounter || 0;
    const text = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const labelsByFor = new Map();
    for (const label of document.querySelectorAll('label[for]')) {
      const targetId = label.htmlFor;
      if (targetId && !labelsByFor.has(targetId)) labelsByFor.set(targetId, label.innerText);
    }
    const nativeRole = (node) => {
      const tag = node.tagName.toLowerCase();
      const type = (node.getAttribute('type') || '').toLowerCase();
      if (tag === 'a') return 'link';
      if (tag === 'button' || ['button', 'submit', 'reset'].includes(type)) return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (tag === 'select') return 'combobox';
      if (tag === 'input' || tag === 'textarea' || node.isContentEditable) return 'textbox';
      return null;
    };
    const labelFor = (node) => {
      const labelledBy = node.getAttribute('aria-labelledby');
      const referenced = labelledBy
        ? labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.innerText).filter(Boolean).join(' ')
        : '';
      const explicit = node.id ? labelsByFor.get(node.id) : '';
      return text(
        node.getAttribute('aria-label')
        || referenced
        || explicit
        || node.closest('label')?.innerText
        || node.getAttribute('placeholder')
        || node.getAttribute('alt')
        || node.getAttribute('title')
        || node.innerText
        || (['button', 'submit', 'reset'].includes((node.type || '').toLowerCase()) ? node.value : '')
        || node.getAttribute('name'),
      );
    };
    const editableNode = node => node.isContentEditable === true || ['', 'true', 'plaintext-only'].includes(node.getAttribute('contenteditable'));
    const isEditingHost = node => editableNode(node) && !(node.parentElement && editableNode(node.parentElement));
    const placeholderHint = node => {
      const clip = value => text(value).slice(0, 200);
      const ariaHint = clip(node.getAttribute('aria-placeholder'));
      if (ariaHint) return ariaHint;
      const hostHint = clip(node.getAttribute('data-placeholder'));
      if (hostHint) return hostHint;
      const first = node.children?.[0];
      const firstHint = clip(first?.getAttribute?.('data-placeholder'));
      if (firstHint) return firstHint;
      const slate = node.querySelector?.('[data-slate-placeholder]');
      if (slate) {
        const slateHint = clip(slate.getAttribute('data-placeholder') || slate.textContent);
        if (slateHint) return slateHint;
      }
      const fieldHint = clip(node.getAttribute('placeholder'));
      if (fieldHint && (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA')) return fieldHint;
      const parentEl = node.parentElement;
      if (!parentEl) return '';
      for (const sib of parentEl.children) {
        if (sib === node) continue;
        const direct = clip(sib.getAttribute('data-placeholder'));
        if (direct) return direct;
        for (const candidate of [sib, ...sib.children]) {
          const cls = typeof candidate.className === 'string' ? candidate.className : '';
          if (cls.split(/\s+/).includes('public-DraftEditorPlaceholder-inner')) {
            const hint = clip(candidate.textContent);
            if (hint) return hint;
          }
          if (/placeholder/i.test(cls) && candidate.getAttribute('aria-hidden') === 'true') {
            const hint = clip(candidate.textContent);
            if (hint) return hint;
          }
        }
      }
      return '';
    };
    const output = [];
    for (const node of nodes) {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      const visible = rect.width > 0 && rect.height > 0 && style.display !== 'none'
        && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0;
      if (!visible) continue;
      const inViewport = rect.bottom > 0 && rect.right > 0
        && rect.top < innerHeight && rect.left < innerWidth;
      if (!options.includeOffscreen && !inViewport) continue;
      const editingHost = isEditingHost(node);
      if (editableNode(node) && !editingHost && !node.matches('input, textarea, select, button, a')) continue;
      let id = node.getAttribute('data-browserctrl-headless-id');
      if (!id) {
        window.__browserctrlHeadlessElementCounter += 1;
        id = `h${window.__browserctrlHeadlessElementCounter}`;
        node.setAttribute('data-browserctrl-headless-id', id);
      }
      const tag = node.tagName.toLowerCase();
      const type = (node.getAttribute('type') || '').toLowerCase() || null;
      const hint = placeholderHint(node);
      // An editing host's own text is customer content. The label is only an
      // authored name. Placeholder text stays on `placeholder`.
      const hostLabelOf = current => {
        const clip = value => text(value).slice(0, 200);
        const fromLabel = labelEl => {
          if (!labelEl) return '';
          const parts = [];
          const walk = node => {
            if (!node || parts.join('').length > 300) return;
            if (node === current) return;
            if (node.nodeType === 3) { parts.push(node.nodeValue || ''); return; }
            if (node.nodeType !== 1) return;
            if (node !== labelEl && editableNode(node)) return;
            if (['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName)) return;
            for (const child of node.childNodes || []) walk(child);
          };
          walk(labelEl);
          return clip(parts.join(' '));
        };
        const ids = current.getAttribute('aria-labelledby') || '';
        if (ids.trim()) {
          const referenced = ids.split(/\s+/).filter(Boolean).map(id => {
            const ref = document.getElementById(id);
            if (!ref || ref === current || current.contains(ref)) return '';
            if (ref.contains(current)) return fromLabel(ref);
            return ref.innerText || ref.textContent || '';
          }).filter(Boolean).join(' ');
          const named = clip(referenced);
          if (named) return named;
        }
        const aria = clip(current.getAttribute('aria-label'));
        if (aria) return aria;
        let native = '';
        try {
          if (current.labels && current.labels.length) native = clip(Array.from(current.labels).map(fromLabel).filter(Boolean).join(' '));
        } catch { native = ''; }
        if (!native) native = fromLabel(current.closest('label'));
        if (native) return native;
        return clip(current.getAttribute('title'));
      };
      const ancestorContext = (current, ownLabel) => {
        try {
          let container = current.closest(
            'tr,[role="row"],li,[role="listitem"],dd,article,fieldset,section,nav,header,form,[role="group"],[role="region"],[role="dialog"],[role="tabpanel"]',
          );
          if (!container || container === current || container === document.body || container === document.documentElement) {
            container = current.parentElement;
          }
          if (!container || container === document.body || container === document.documentElement) return undefined;
          let raw = text(container.innerText || container.textContent).slice(0, 180);
          if (!raw) return undefined;
          const own = text(ownLabel);
          if (own && raw.toLowerCase() === own.toLowerCase()) return undefined;
          if (own && raw.length > own.length && raw.startsWith(own)) {
            raw = raw.slice(own.length).replace(/^[\s\-:|·•,]+/, '').trim();
          }
          return raw ? raw.slice(0, 110) : undefined;
        } catch {
          return undefined;
        }
      };
      const resolvedLabel = editingHost ? hostLabelOf(node) : labelFor(node);
      output.push({
        id,
        label: resolvedLabel,
        context: type === 'password' ? undefined : ancestorContext(node, resolvedLabel),
        tag,
        contentEditable: editingHost || node.isContentEditable,
        editingHost,
        role: node.getAttribute('role') || (editingHost ? 'textbox' : nativeRole(node)),
        type,
        name: node.getAttribute('name') || null,
        placeholder: hint || node.getAttribute('placeholder') || null,
        href: tag === 'a' ? node.href : null,
        value: type === 'password' ? null : ('value' in node ? String(node.value || '') : null),
        checked: 'checked' in node ? Boolean(node.checked) : undefined,
        disabled: 'disabled' in node ? Boolean(node.disabled) : undefined,
        inViewport,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      });
      if (output.length >= options.cap) break;
    }
    return output;
  }, { includeOffscreen, cap });
}

export function findMatches(elements, query, limit = 10) {
  const regex = matcher(query);
  if (!regex) return [];
  const generic = /^(editor|message|text box|textbox|compose|composer)$/i.test(String(query || '').trim());
  let primaryId = null;
  if (generic) {
    const hosts = elements.filter((element) => element.editingHost && element.inViewport !== false);
    hosts.sort((a, b) => hostArea(b) - hostArea(a));
    if (hosts.length === 1 || (hosts.length > 1 && hostArea(hosts[0]) >= hostArea(hosts[1]) * 2)) primaryId = hosts[0].id;
  }
  return elements
    .map((element) => ({ ...element, score: Math.max(matchScore(element, query, regex), element.id === primaryId ? 48 : 0) }))
    .filter((element) => element.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.min(Math.max(1, limit || 10), 50));
}

export async function resolveElement(page, args, { editable = false, selectable = false, checkable = false } = {}) {
  const elements = await scanElements(page, { includeOffscreen: true, maxElements: 400 });
  const compatible = elements.filter((element) => {
    if (editable) return element.tag === 'textarea' || element.tag === 'input'
      || element.role === 'textbox' || element.type === 'search' || element.contentEditable === true || element.editingHost === true;
    if (selectable) return element.tag === 'select';
    if (checkable) return ['checkbox', 'radio'].includes(element.type) || ['checkbox', 'radio', 'switch'].includes(element.role);
    return true;
  });
  let selected;
  let resolvedFromQuery = false;
  if (args.id) selected = compatible.find((element) => element.id === args.id);
  else if (args.query) {
    resolvedFromQuery = true;
    const matches = findMatches(compatible, args.query, 10);
    if (matches.length === 0) {
      return { error: { success: false, code: 'NO_MATCH', error: `No compatible element matched: ${args.query}` } };
    }
    if (matches.length > 1 && matches[0].score === matches[1].score) {
      return {
        error: {
          success: false,
          code: 'AMBIGUOUS_MATCH',
          error: `Multiple elements matched: ${args.query}`,
          candidates: matches.slice(0, 5),
        },
      };
    }
    [selected] = matches;
  } else {
    return { error: { success: false, code: 'INVALID_ARGS', error: 'query or id is required' } };
  }
  if (!selected) return { error: { success: false, code: 'STALE_ELEMENT_ID', error: `Element is unavailable: ${args.id}` } };
  const locator = page.locator(`[data-browserctrl-headless-id="${selected.id}"]`).first();
  if (await locator.count() === 0) {
    return { error: { success: false, code: 'STALE_ELEMENT_ID', error: `Element is unavailable: ${selected.id}` } };
  }
  return { locator, element: selected, resolvedFromQuery };
}

export function isSensitiveAction(label) {
  return /\b(delete|erase|remove account|close account|buy now|purchase|checkout|place order|submit payment|pay now|confirm order|send message|publish)\b/i
    .test(String(label || ''));
}
