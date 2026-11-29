// Shared site-plugin page resolver. One scoring implementation for both providers.
//
// The extension service worker is a classic script (not a module). It loads this
// file with importScripts, which installs pageSitePlugin on the worker global.
// chrome.scripting.executeScript then serializes that function into the page's
// isolated world, the same way the inline copy used to be injected.
//
// The headless provider reads this source and passes the same function to
// page.evaluate / frame.evaluate. Do not copy pluginRank or the signal weights
// anywhere else. The two-space indent is part of the offline extractor's markers.
//
// Site-plugin UI trust boundary lives in background.js. The comment below the
// function bounds the extractor without pulling background source into the slice.

  function pageSitePlugin(options = {}) {
    function pluginStableValue(value) {
      return typeof value === 'string' && value.length > 0 && value.length <= 160
        && !/^(?:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|(?:[a-f0-9]{8}-){3}[a-f0-9]{4}-[a-f0-9]{12}|[a-f0-9]{16,})$/i.test(value);
    }
    function pluginStableId(value) {
      return pluginStableValue(value) && !/^\d+$/.test(value) && !/^:[a-z0-9_-]+:$/i.test(value);
    }
    function pluginStableClass(value) {
      return typeof value === 'string' && value.length > 0 && value.length < 80
        && !value.startsWith('site-modifier')
        && !/^(?:css|jss|jsx|sc|emotion)-[a-z0-9]+$/i.test(value)
        && !/^(?:[a-z]+_){1,}[a-z0-9]{6,}$/i.test(value) && !/__[a-z0-9]{5,}$/i.test(value);
    }
    function pluginRank(candidates) {
      // structural is its own family. anchor is recorded only by evaluate, for a
      // unique automation id. Neither joins attribute / role_name / label as strong evidence.
      const weights = { attribute: 50, role_name: 40, structural: 40, label: 30, text: 25, anchor: 20, css: 10 };
      const ranked = candidates.map(candidate => {
        // Choose the highest-weight independent assignment. Multiple matching
        // attributes must not consume every source and suppress a separate name.
        let families = [], points = -1;
        const keys = Object.keys(weights);
        const assign = (at, sources, chosen, score) => {
          if (at === keys.length) {
            if (score > points) { points = score; families = [...chosen]; }
            return;
          }
          const family = keys[at];
          for (const hit of candidate.evidence.filter(e => e.family === family && e.match)) {
            if (sources.has(hit.source)) continue;
            assign(at + 1, new Set([...sources, hit.source]), [...chosen, family], score + weights[family]);
          }
          assign(at + 1, sources, chosen, score);
        };
        assign(0, new Set(), [], 0);
        return { ...candidate, families, score: Math.min(100, families.reduce((sum, f) => sum + weights[f], 0)),
          eligible: candidate.actionable !== false && !candidate.evidence.some(e => e.required && !e.match) };
      }).sort((a, b) => b.score - a.score);
      // Strong evidence conflicts only when its nonempty support sets are disjoint.
      const strong = new Map();
      for (const c of ranked.filter(c => c.actionable !== false)) for (const e of c.evidence) {
        if (e.match && ['attribute', 'role_name', 'label'].includes(e.family)) {
          if (!strong.has(e.key)) strong.set(e.key, new Set());
          strong.get(e.key).add(c.node);
        }
      }
      const sets = [...strong.values()];
      for (let i = 0; i < sets.length; i++) for (let j = i + 1; j < sets.length; j++) {
        if (![...sets[i]].some(n => sets[j].has(n))) return { success: false, code: 'ELEMENT_SIGNAL_CONFLICT', ranked };
      }
      const eligible = ranked.filter(c => c.eligible), best = eligible[0];
      if (!best || best.score === 0) return { success: false, code: 'ELEMENT_NOT_FOUND', ranked };
      if (best.score < 70 || best.families.filter(f => f !== 'css').length < 2
        || !best.families.some(f => ['attribute', 'role_name'].includes(f))
        || best.score - (eligible[1]?.score || 0) < 20) return { success: false, code: 'ELEMENT_AMBIGUOUS', ranked };
      return { success: true, best, ranked };
    }
    function pluginScopeAllows(raw, scope) {
      if (!Array.isArray(scope) || !scope.length) return false;
      let url; try { url = new URL(raw); } catch { return false; }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
      return scope.some(pattern => {
        if (typeof pattern !== 'string') return false;
        let normalized = pattern.trim().toLowerCase().replace(/\/+$/, '');
        if (/^https?:\/\//.test(normalized) && !normalized.includes('*')) {
          try { normalized = new URL(normalized).origin; } catch { return false; }
        }
        const re = new RegExp('^' + normalized.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
        return re.test(url.origin) || re.test(url.host);
      });
    }
    function pluginPinCheck(pin, actual) {
      if (!pin || pin.documentId !== actual.documentId) return 'DOCUMENT_CHANGED';
      if (pin.frameId !== actual.frameId) return 'DOCUMENT_CHANGED';
      if (pin.origin !== actual.topOrigin || !pluginScopeAllows(actual.topOrigin, pin.siteScope)
        || !pluginScopeAllows(actual.frameUrl, pin.frameScope)) return 'SITE_SCOPE_MISMATCH';
      if (pin.checkLinkDestination && actual.link && (!actual.href || !pluginScopeAllows(actual.href, pin.siteScope))) return 'DESTINATION_NOT_ALLOWED';
      if (!actual.fresh) return 'STALE_ELEMENT';
      return null;
    }
    const fail = code => ({ success: false, code, dispatched: false });
    // getRandomValues is also available on explicitly allowed HTTP documents.
    const opaqueId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    const clean = value => String(value ?? '').slice(0, 200001).replace(/\s+/g, ' ').trim();
    const parent = node => node.parentElement || node.getRootNode()?.host || null;
    const within = (node, scope) => { for (let n = node; n; n = parent(n)) if (n === scope) return true; return false; };
    const visible = node => {
      if (!node.getClientRects().length) return false;
      for (let n = node; n; n = parent(n)) {
        const style = getComputedStyle(n);
        if (n.hidden || n.getAttribute('aria-hidden') === 'true' || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      }
      return true;
    };
    // Absent contenteditable is null. "" is the boolean attribute, and must not be substituted for null.
    const contentEditable = node => node.isContentEditable === true || ['', 'true', 'plaintext-only'].includes(node.getAttribute?.('contenteditable'));
    // Rich-text editors (ProseMirror/tiptap, Lexical, Slate, Quill, Draft.js, CKEditor) mark one editing host;
    // every paragraph inside it inherits isContentEditable. Only the host is a text box, never its descendants.
    const editingHost = node => contentEditable(node) && !(node.parentElement && contentEditable(node.parentElement));
    const pluginEditable = node => {
      if (node.readOnly || node.getAttribute?.('aria-readonly') === 'true') return false;
      if (editingHost(node) || node.tagName === 'TEXTAREA') return true;
      if (node.tagName !== 'INPUT') return false;
      return !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden', 'range', 'color'].includes(node.type);
    };
    // Hints are not accessible names. aria-placeholder, data-placeholder, a Draft.js
    // placeholder sibling, and a Slate placeholder child stay hints. An input's
    // placeholder attribute is still its last-resort name, below, as browsers compute it.
    const placeholderHint = node => {
      const clip = value => clean(value).slice(0, 200);
      if (!node || typeof node.getAttribute !== 'function') return '';
      const ariaHint = clip(node.getAttribute('aria-placeholder'));
      if (ariaHint) return ariaHint;
      const hostHint = clip(node.getAttribute('data-placeholder'));
      if (hostHint) return hostHint;
      const children = node.children ? Array.from(node.children) : [];
      const firstHint = clip(children[0]?.getAttribute?.('data-placeholder'));
      if (firstHint) return firstHint;
      const slateHint = (current, depth, budget) => {
        if (!current || depth > 5 || budget.n > 40) return '';
        for (const child of Array.from(current.children || [])) {
          if (++budget.n > 40) return '';
          if (child.getAttribute?.('data-slate-placeholder') != null) {
            const hint = clip(child.getAttribute('data-placeholder') || child.textContent);
            if (hint) return hint;
          }
          const nested = slateHint(child, depth + 1, budget);
          if (nested) return nested;
        }
        return '';
      };
      const slate = slateHint(node, 0, { n: 0 });
      if (slate) return slate;
      if (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA') {
        const fieldHint = clip(node.getAttribute('placeholder'));
        if (fieldHint) return fieldHint;
      }
      const parentEl = node.parentElement;
      if (!parentEl) return '';
      for (const sib of Array.from(parentEl.children || [])) {
        if (sib === node) continue;
        const direct = clip(sib.getAttribute?.('data-placeholder'));
        if (direct) return direct;
        for (const candidate of [sib, ...Array.from(sib.children || [])]) {
          const cls = typeof candidate.className === 'string' ? candidate.className : '';
          if (cls.split(/\s+/).includes('public-DraftEditorPlaceholder-inner')) {
            const hint = clip(candidate.textContent);
            if (hint) return hint;
          }
          if (/placeholder/i.test(cls) && candidate.getAttribute?.('aria-hidden') === 'true') {
            const hint = clip(candidate.textContent);
            if (hint) return hint;
          }
          if (candidate !== sib) {
            const nested = clip(candidate.getAttribute?.('data-placeholder'));
            if (nested) return nested;
          }
        }
      }
      return '';
    };
    const role = node => node.getAttribute('role') || ({ A: node.hasAttribute('href') ? 'link' : '', BUTTON: 'button', TEXTAREA: 'textbox', SELECT: 'combobox', NAV: 'navigation', MAIN: 'main', DIALOG: 'dialog', ASIDE: 'complementary', ARTICLE: 'article', UL: 'list', OL: 'list', LI: 'listitem', OPTION: 'option', IMG: 'img', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading' }[node.tagName])
      || (node.tagName === 'INPUT' ? ({ checkbox: 'checkbox', radio: 'radio', search: 'searchbox', button: 'button', submit: 'button' }[node.type] || 'textbox') : editingHost(node) ? 'textbox' : '');
    const semantics = node => {
      const root = node.getRootNode();
      const refs = (node.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
      const labelled = clean(refs.map(id => root.getElementById?.(id)?.textContent || '').join(' '));
      const labelText = label => {
        const parts = []; let visited = 0;
        const walk = current => {
          if (++visited > 1000) return;
          if (current.nodeType === 3) { parts.push(current.nodeValue || ''); return; }
          if (['INPUT','TEXTAREA','SELECT'].includes(current.tagName) || contentEditable(current)) return;
          for (const child of current.childNodes || []) walk(child);
        };
        walk(label); return parts.join(' ');
      };
      const native = clean(Array.from(node.labels || [], labelText).join(' '));
      const aria = clean(node.getAttribute('aria-label'));
      const text = clean(typeof node.innerText === 'string' ? node.innerText : node.textContent);
      const fallbackText = ['INPUT','TEXTAREA'].includes(node.tagName) || contentEditable(node) ? '' : text;
      const title = clean(node.getAttribute('title'));
      // Text fields named only by their placeholder (e.g. YouTube search) get it as the
      // last-resort accessible name, after title, as browsers compute it. Authored UI text.
      const placeholder = ['INPUT','TEXTAREA'].includes(node.tagName) ? clean(node.getAttribute('placeholder')) : '';
      const source = labelled ? 'labelledby:' + refs.join(' ') : aria ? 'aria-label' : native ? 'native-label' : fallbackText ? 'text' : title || !placeholder ? 'title' : 'placeholder';
      const name = labelled || aria || native || fallbackText || title || placeholder;
      // Weak label only. Weight stays 30, and it is not copied into `name`, so it cannot become role_name.
      const weakHint = name || !(editingHost(node) || node.tagName === 'INPUT' || node.tagName === 'TEXTAREA') ? '' : placeholderHint(node);
      return { role: role(node), name, label: labelled || native || aria || weakHint, nameSource: source,
        labelSource: labelled ? 'labelledby:' + refs.join(' ') : native ? 'native-label' : weakHint ? 'placeholder' : 'aria-label', text };
    };
    let state = globalThis.__browserctrlPluginDocument;
    if (!state || state.document !== document || state.root !== document.documentElement) {
      state = { document, root: document.documentElement, id: opaqueId(), handles: new Map() };
      globalThis.__browserctrlPluginDocument = state;
    }
    if (options.op === 'resolve' && options.frameScope && !pluginScopeAllows(location.href, options.frameScope)) return fail('ELEMENT_NOT_FOUND');
    if (options.op === 'capture' && options.frame?.kind === 'iframe' && !pluginScopeAllows(location.href, options.frame.siteScope)) return fail('CAPTURE_INSUFFICIENT_EVIDENCE');
    if (options.op === 'scope') return pluginScopeAllows(location.href, options.scope) ? { success: true } : fail('SITE_SCOPE_MISMATCH');
    if (options.op === 'frameIdentity') {
      const direct = window.parent === window.top && window !== window.top;
      let index = -1;
      if (direct) for (let i = 0; i < window.parent.frames.length; i++) if (window.parent.frames[i] === window) index = i;
      return { direct, index };
    }
    if (options.op === 'identity') return { success: true, documentId: state.id, origin: location.origin, url: location.href };
    if (options.op === 'pick') {
      // Empty scope is a refusal. pluginScopeAllows already rejects it; do not fall through to allow-all.
      if (!pluginScopeAllows(location.href, options.siteScope)) return fail('SITE_SCOPE_MISMATCH');
      if (Array.isArray(options.frameScope) && !pluginScopeAllows(location.href, options.frameScope)) return fail('SITE_SCOPE_MISMATCH');
      const previous = globalThis.__browserctrlPluginPicker;
      if (typeof previous?.cancel === 'function') previous.cancel();
      return new Promise(resolve => {
        const highlight = document.createElement('div');
        highlight.setAttribute('id', '__browserctrl_plugin_picker_highlight');
        highlight.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;box-sizing:border-box;border:2px solid #1a73e8;background:rgba(26,115,232,0.15);';
        const banner = document.createElement('div');
        banner.setAttribute('id', '__browserctrl_plugin_picker_banner');
        banner.style.cssText = 'position:fixed;top:8px;left:8px;z-index:2147483647;pointer-events:none;background:#1a73e8;color:#fff;font:13px sans-serif;padding:6px 8px;border-radius:4px;';
        banner.textContent = 'Pick an element. Escape cancels. The page will not receive the click.';
        document.documentElement.appendChild(highlight);
        document.documentElement.appendChild(banner);
        let settled = false;
        const consume = event => { event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); };
        const finish = result => {
          if (settled) return;
          settled = true;
          window.removeEventListener('mousemove', onMove, true);
          for (const type of ['pointerdown', 'mousedown']) window.removeEventListener(type, onDown, true);
          for (const type of ['pointerup', 'mouseup', 'auxclick', 'dblclick', 'contextmenu']) window.removeEventListener(type, onUp, true);
          window.removeEventListener('click', onClick, true);
          window.removeEventListener('keydown', onKey, true);
          highlight.remove(); banner.remove();
          if (globalThis.__browserctrlPluginPicker?.finish === finish) delete globalThis.__browserctrlPluginPicker;
          globalThis.__browserctrlPluginPickResult = result;
          resolve(result);
        };
        const onMove = event => {
          const node = event.target;
          if (!node || node === highlight || node === banner || node.nodeType !== 1) return;
          const rect = node.getBoundingClientRect();
          highlight.style.top = rect.top + 'px'; highlight.style.left = rect.left + 'px'; highlight.style.width = rect.width + 'px'; highlight.style.height = rect.height + 'px';
        };
        const onDown = event => consume(event);
        const onUp = event => consume(event);
        const onKey = event => { consume(event); if (event.key === 'Escape') finish({ success: false, code: 'PICK_CANCELLED', dispatched: false }); };
        const onClick = event => {
          consume(event);
          if (event.button !== 0 && event.button !== undefined) return;
          const node = event.target;
          if (!node || node === highlight || node === banner || node.nodeType !== 1) { finish({ success: false, code: 'PICK_CANCELLED', dispatched: false }); return; }
          let elementId = node.getAttribute('data-browserctrl-id');
          if (!elementId || /^(?:gf|scoped-)/.test(elementId) || !/^[A-Za-z0-9_-]{1,200}$/.test(elementId)) {
            elementId = 'pick' + opaqueId();
            node.setAttribute('data-browserctrl-id', elementId);
          }
          globalThis.__browserctrlPageIndex?.remember(elementId, node);
          finish({ success: true, elementId, dispatched: false });
        };
        // Window capture runs before any document-level page listener. Pointer events are consumed too,
        // because many apps act on pointerdown rather than click.
        window.addEventListener('mousemove', onMove, true);
        for (const type of ['pointerdown', 'mousedown']) window.addEventListener(type, onDown, true);
        for (const type of ['pointerup', 'mouseup', 'auxclick', 'dblclick', 'contextmenu']) window.addEventListener(type, onUp, true);
        window.addEventListener('click', onClick, true);
        window.addEventListener('keydown', onKey, true);
        globalThis.__browserctrlPluginPicker = { cancel: () => finish({ success: false, code: 'PICK_CANCELLED', dispatched: false }), finish };
      });
    }
    const snapshot = globalThis.__browserctrlPageIndex?.snapshot();
    const nodes = snapshot?.nodes ? [...snapshot.nodes] : [], roots = snapshot?.roots || [document];
    let truncated = !!snapshot?.truncated;
    for (let i = 0; !snapshot && i < roots.length; i++) {
      for (const n of roots[i].querySelectorAll('*')) {
        nodes.push(n); if (nodes.length > 25000) { truncated = true; break; }
        if (n.shadowRoot) roots.push(n.shadowRoot);
      }
      if (truncated) break;
    }
    if (nodes.length > 25000) truncated = true;
    const findHandle = id => {
      const current = globalThis.__browserctrlPageIndex?.snapshot();
      if (current) return current.truncated || current.nodes.length > 25000 ? [] : current.nodes.filter(n => n.getAttribute('data-browserctrl-id') === id);
      const found = [], queue = [document]; let visited = 0;
      for (let i = 0; i < queue.length; i++) for (const node of queue[i].querySelectorAll('*')) {
        if (++visited > 25000) return [];
        if (node.getAttribute('data-browserctrl-id') === id) found.push(node);
        if (node.shadowRoot) queue.push(node.shadowRoot);
      }
      return found;
    };
    const fingerprint = n => JSON.stringify([n.tagName, n.getAttribute('role'), n.getAttribute('name'), n.getAttribute('type'), n.getAttribute('aria-label'), n.getAttribute('aria-labelledby'), n.getAttribute('data-testid'),
      // Editable contents legitimately change during TYPE; they are never identity.
      ['INPUT','TEXTAREA'].includes(n.tagName) || contentEditable(n) ? '' : clean(n.textContent).slice(0, 2000), n.closest?.('a[href]')?.href]);
    const guard = (pin, args = {}, action = '') => {
      const id = args.id || (typeof args.selector === 'string' ? /^\[data-browserctrl-id="([A-Za-z0-9_-]{1,200})"\]$/.exec(args.selector)?.[1] : null);
      const hits = id ? findHandle(id) : [], node = hits.length === 1 ? hits[0] : null;
      const record = state.handles.get(id);
      const indexedFresh = globalThis.__browserctrlPageIndex?.check(id);
      const fresh = !truncated && indexedFresh?.success !== false && !!node && node.isConnected && record?.node === node && record.signature === fingerprint(node);
      let topOrigin = options.topOrigin;
      try { topOrigin = window.top.location.origin; } catch { /* Cross-origin top: background freshly probes it. */ }
      const link = node?.closest?.('a') || (node?.tagName === 'A' ? node : null);
      const code = pluginPinCheck(pin, { documentId: globalThis.__browserctrlPluginDocument?.root === document.documentElement ? state.id : null,
        frameId: options.frameId, topOrigin, frameUrl: location.href, fresh, link: !!link, href: link?.hasAttribute('href') ? link.href : undefined });
      if (code) return fail(code);
      const mutating = ['CLICK','TYPE','KEY','SET_CHECKED','SELECT_OPTION'].includes(action);
      if (mutating && (!visible(node) || node.disabled || node.getAttribute('aria-disabled') === 'true')) return fail('ELEMENT_NOT_INTERACTABLE');
      if (action === 'TYPE' && (node.readOnly || !(contentEditable(node) || ['INPUT','TEXTAREA'].includes(node.tagName)))) return fail('ELEMENT_NOT_INTERACTABLE');
      if (action === 'SET_CHECKED' && !['checkbox','radio','switch'].includes(role(node))) return fail('ELEMENT_NOT_INTERACTABLE');
      if (action === 'SELECT_OPTION' && node.tagName !== 'SELECT') return fail('ELEMENT_NOT_INTERACTABLE');
      return { success: true };
    };
    if (options.op === 'guard') {
      // The executable function calls this synchronously in the same isolated world,
      // with its explicit pin, so replacement between scripts cannot authorize it.
      globalThis.__browserctrlPluginGuard = guard;
      return guard(options.pin, options.args, options.action);
    }
    if (options.op === 'frame') {
      if (truncated) return fail('ELEMENT_AMBIGUOUS');
      let matches; try { matches = nodes.filter(n => n.matches(options.selector)); } catch { return fail('ELEMENT_NOT_FOUND'); }
      if (matches.length !== 1 || matches[0].tagName !== 'IFRAME') return fail(matches.length ? 'ELEMENT_AMBIGUOUS' : 'ELEMENT_NOT_FOUND');
      const frame = matches[0];
      // Match by browsing-context WindowProxy, never by src/origin heuristics.
      const index = Array.from(window.frames).findIndex(w => w === frame.contentWindow);
      state.frames ||= new WeakMap();
      if (!state.frames.has(frame)) state.frames.set(frame, opaqueId());
      return index < 0 ? fail('ELEMENT_NOT_FOUND') : { success: true, index, documentId: state.id, token: state.frames.get(frame) };
    }
    if (truncated) return fail(options.op === 'capture' ? 'CAPTURE_INSUFFICIENT_EVIDENCE' : 'ELEMENT_AMBIGUOUS');
    const automationAttrs = ['data-testid', 'data-test', 'data-qa', 'data-cy'];
    const structuralRoles = ['textbox', 'button', 'combobox', 'searchbox', 'menuitem', 'menuitemradio', 'option', 'link'];
    const popupValues = ['menu', 'listbox', 'tree', 'grid', 'dialog', 'true'];
    const structuralSatisfied = (candidate, signal) => {
      if (typeof signal.role !== 'string' || !structuralRoles.includes(signal.role) || candidate.role !== signal.role) return false;
      if (typeof signal.editable === 'boolean' && pluginEditable(candidate.node) !== signal.editable) return false;
      if (typeof signal.haspopup === 'string' && (!popupValues.includes(signal.haspopup) || candidate.node.getAttribute('aria-haspopup') !== signal.haspopup)) return false;
      return true;
    };
    // anchorEligible is true while resolving a container. A leaf needs spec.anchor.
    const evaluate = (spec, scope, anchorEligible = false) => {
      const scoped = nodes.filter(n => scope === document || (n !== scope && within(n, scope)));
      const candidates = scoped.map(node => {
        const s = semantics(node);
        const evidence = (spec.signals || []).map((signal, key) => {
          let match = false, source = signal.kind;
          if (signal.kind === 'attribute') {
            const value = node.getAttribute(signal.name);
            const stable = signal.name === 'id' ? pluginStableId(value) : pluginStableValue(value);
            match = stable && value === signal.value;
            source = signal.name === 'title' ? 'title' : signal.name.startsWith('aria-') ? signal.name === 'aria-labelledby' ? 'labelledby:' + clean(value) : signal.name : 'attribute';
          }
          if (signal.kind === 'role_name') { match = s.role === signal.role && s.name === clean(signal.name); source = s.nameSource; }
          if (signal.kind === 'label') { match = s.label === clean(signal.value); source = s.labelSource; }
          if (signal.kind === 'text') { match = visible(node) && s.text === clean(signal.value); source = 'text'; }
          // Structural matches only after the scope is counted. Document scope never matches.
          if (signal.kind === 'structural') { match = false; source = 'structural'; }
          return { family: signal.kind, key, match, source, required: signal.required === true };
        });
        if (spec.cssFallback) {
          let match = false; try { match = node.matches(spec.cssFallback); } catch {}
          const duplicate = (spec.signals || []).findIndex(signal => signal.kind === 'attribute' && evidence[(spec.signals || []).indexOf(signal)].match
            && (spec.cssFallback.includes('[' + signal.name + '=') || (signal.name === 'id' && spec.cssFallback === '#' + CSS.escape(signal.value))));
          evidence.push({ family: 'css', key: 'css', match, source: duplicate >= 0 ? evidence[duplicate].source : 'css' });
        }
        return { node, evidence, actionable: visible(node), ...s };
      });
      let structuralAmbiguous = false;
      const atDocument = scope === document;
      (spec.signals || []).forEach((signal, key) => {
        if (signal.kind !== 'structural') return;
        if (atDocument) { if (signal.required === true) structuralAmbiguous = true; return; }
        const hits = candidates.filter(candidate => candidate.actionable && structuralSatisfied(candidate, signal));
        if (hits.length === 1) {
          const row = hits[0].evidence.find(item => item.key === key);
          if (row) row.match = true;
        } else if (hits.length >= 2 && signal.required === true) structuralAmbiguous = true;
      });
      const allowAnchor = anchorEligible || spec.anchor === true;
      if (allowAnchor) (spec.signals || []).forEach((signal, key) => {
        if (signal.kind !== 'attribute' || !automationAttrs.includes(signal.name)) return;
        const hits = candidates.filter(candidate => candidate.actionable && candidate.evidence.some(item => item.key === key && item.match));
        if (hits.length !== 1) return;
        const only = hits[0];
        if (only.evidence.some(item => item.required && !item.match)) return;
        only.evidence.push({ family: 'anchor', key: 'anchor', match: true, source: 'anchor', required: false });
      });
      const result = pluginRank(candidates);
      if (!result.success && structuralAmbiguous && result.code === 'ELEMENT_NOT_FOUND') result.code = 'ELEMENT_AMBIGUOUS';
      return result;
    };
    const diagnostic = result => ({ candidateCount: result.ranked.filter(c => c.score > 0).length,
      // Never copy customer names/text or field contents into repair diagnostics.
      candidates: result.ranked.filter(c => c.score > 0).slice(0, 12).map(c => ({ tag: c.node.tagName.toLowerCase(), role: c.role.slice(0, 240), name: '[masked]', label: '[masked]', score: c.score, visible: visible(c.node), disabled: !!c.node.disabled })) });
    if (options.op === 'capture') {
      const hits = findHandle(options.elementId), node = hits.length === 1 ? hits[0] : null;
      if (!node || !node.isConnected || options.elementId?.startsWith('ax-')) return fail('CAPTURE_INSUFFICIENT_EVIDENCE');
      const check = globalThis.__browserctrlPageIndex?.check(options.elementId);
      if (check?.success === false) return fail('CAPTURE_INSUFFICIENT_EVIDENCE');
      const s = semantics(node), signals = [], selectors = [];
      const escape = v => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\n\r\f]/g, '\\ ');
      // Only explicitly authored UI labels, never names obtained from customer text.
      if (s.role && s.name && (s.nameSource !== 'text' || ['button','menuitem'].includes(s.role)) && pluginStableValue(s.name)) signals.push({ kind: 'role_name', role: s.role, name: s.name });
      if (s.label && pluginStableValue(s.label)) signals.push({ kind: 'label', value: s.label });
      for (const name of ['data-testid','data-test','data-qa','data-cy','id','name','type','autocomplete','aria-label','title','role','aria-haspopup']) {
        const value = node.getAttribute(name);
        if (name === 'role' && value !== s.role) continue;
        if (name === 'aria-haspopup' && !popupValues.includes(value)) continue;
        if (!(name === 'id' ? pluginStableId(value) : pluginStableValue(value))) continue;
        signals.push({ kind: 'attribute', name, value }); selectors.push(`[${name}="${escape(value)}"]`);
      }
      if (signals.length > 10) signals.length = 10;
      for (const cls of String(node.className || '').split(/\s+/).filter(pluginStableClass)) selectors.push(`${node.tagName.toLowerCase()}.${CSS.escape(cls)}`);
      let cssFallback = selectors.find(sel => { const matches = nodes.filter(n => n.matches(sel)); return matches.length === 1 && matches[0] === node; });
      if (!cssFallback) {
        const path = []; for (let n = node; n; n = n.parentElement) {
          const siblings = Array.from(n.parentElement?.children || [n]).filter(sibling => sibling.tagName === n.tagName);
          path.unshift(`${n.tagName.toLowerCase()}:nth-of-type(${siblings.indexOf(n) + 1})`);
        }
        cssFallback = path.join(' > ');
      }
      const element = { description: 'Captured ' + (s.role || node.tagName.toLowerCase()), container: null, frame: options.frame || { kind: 'top' }, signals, cssFallback };
      const hasStableName = signals.some(signal => signal.kind === 'role_name');
      const verification = evaluate(element, document);
      // A placeholder label plus role=textbox can score 80. That must not skip the container walk.
      if (hasStableName && verification.success && verification.best.node === node) return { success: true, element, origin: location.origin, documentId: state.id, frameId: options.frameId };
      // No stable name: narrowest automation-id ancestor (≤ 6) under which the node is structurally unique.
      // An id may be unique only inside a document-unique ancestor. containers is outermost first.
      if (!hasStableName && structuralRoles.includes(s.role)) {
        const describe = value => {
          const words = String(value).replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
          return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Container';
        };
        const ancestors = [];
        let ancestor = parent(node);
        for (let depth = 1; ancestor && depth <= 6; depth++, ancestor = parent(ancestor)) {
          if (!visible(ancestor)) continue;
          const anchors = [];
          for (const name of automationAttrs) {
            const value = ancestor.getAttribute(name);
            if (!pluginStableValue(value)) continue;
            anchors.push({ name, value });
          }
          if (anchors.length) ancestors.push({ node: ancestor, anchors });
        }
        const docUnique = (item, anchor) => {
          const owned = nodes.filter(candidate => candidate.getAttribute(anchor.name) === anchor.value && visible(candidate));
          return owned.length === 1 && owned[0] === item.node;
        };
        const uniqueWithin = (item, anchor, outer) => {
          const owned = nodes.filter(candidate => candidate.getAttribute(anchor.name) === anchor.value && visible(candidate) && within(candidate, outer));
          return owned.length === 1 && owned[0] === item.node;
        };
        const chainFor = (index, stack) => {
          if (stack.includes(index) || stack.length > 6) return null;
          const level = ancestors[index];
          for (const anchor of level.anchors) if (docUnique(level, anchor)) return [{ node: level.node, name: anchor.name, value: anchor.value }];
          for (const anchor of level.anchors) {
            for (let farther = index + 1; farther < ancestors.length; farther++) {
              const outer = chainFor(farther, [...stack, index]);
              if (!outer || !uniqueWithin(level, anchor, outer[outer.length - 1].node)) continue;
              return [...outer, { node: level.node, name: anchor.name, value: anchor.value }];
            }
          }
          return null;
        };
        const elementSignals = [{ kind: 'structural', role: s.role, required: true }];
        if (pluginEditable(node)) elementSignals[0].editable = true;
        const popup = node.getAttribute('aria-haspopup');
        if (typeof popup === 'string' && popupValues.includes(popup)) elementSignals[0].haspopup = popup;
        if (s.label && pluginStableValue(s.label)) elementSignals.push({ kind: 'label', value: s.label });
        for (const name of ['role','data-testid','data-test','data-qa','data-cy','id','name','type','autocomplete','aria-label','title','aria-haspopup']) {
          const value = node.getAttribute(name);
          if (name === 'role' && value !== s.role) continue;
          if (name === 'aria-haspopup' && !popupValues.includes(value)) continue;
          if (!(name === 'id' ? pluginStableId(value) : pluginStableValue(value))) continue;
          elementSignals.push({ kind: 'attribute', name, value });
        }
        if (elementSignals.length > 10) elementSignals.length = 10;
        if (elementSignals.some(signal => signal.kind === 'attribute')) {
          const structuralElement = { description: 'Captured ' + s.role, container: null, frame: options.frame || { kind: 'top' }, signals: elementSignals };
          for (let index = 0; index < ancestors.length; index++) {
            const chain = chainFor(index, []);
            if (!chain) continue;
            const containers = [];
            let scope = document;
            let grounded = true;
            for (const item of chain) {
              const container = {
                description: describe(item.value), container: null, anchor: true, frame: options.frame || { kind: 'top' },
                signals: [{ kind: 'attribute', name: item.name, value: item.value, required: true }],
                cssFallback: `[${item.name}="${escape(item.value)}"]`
              };
              const containerCheck = evaluate(container, scope, true);
              if (!containerCheck.success || containerCheck.best.node !== item.node) { grounded = false; break; }
              containers.push(container);
              scope = item.node;
            }
            if (!grounded) continue;
            const elementCheck = evaluate(structuralElement, scope, false);
            if (!elementCheck.success || elementCheck.best.node !== node) continue;
            return { success: true, element: structuralElement, container: containers[containers.length - 1], containers, origin: location.origin, documentId: state.id, frameId: options.frameId };
          }
        }
      }
      return fail('CAPTURE_INSUFFICIENT_EVIDENCE');
    }
    const refusal = (spec, result) => ({
      ...fail(result.code), element: spec.name, diagnostic: diagnostic(result),
      signals: (spec.signals || []).map((signal, index) => {
        const evidence = result.ranked?.[0]?.evidence?.find(item => item.key === index);
        const row = { index, kind: signal.kind, required: signal.required === true, matched: evidence?.match === true };
        if (signal.kind === 'attribute') row.attribute = signal.name;
        if (signal.kind === 'role_name' || signal.kind === 'structural') row.role = signal.role;
        return row;
      })
    });
    let scope = document;
    for (const spec of [...(options.descriptor?.containers || []), options.descriptor?.element]) {
      if (!spec) return fail('ELEMENT_NOT_FOUND');
      const isTarget = spec === options.descriptor.element;
      const result = evaluate(spec, scope, !isTarget);
      if (spec !== options.descriptor.element && result.ranked.filter(c => c.score > 0).length > 256) return refusal(spec, { ...result, code: 'ELEMENT_AMBIGUOUS' });
      if (!result.success) return refusal(spec, result);
      scope = result.best.node;
      if (spec === options.descriptor.element) {
        const elementId = 'scoped-' + opaqueId();
        scope.setAttribute('data-browserctrl-id', elementId);
        globalThis.__browserctrlPageIndex?.remember(elementId, scope);
        state.handles.set(elementId, { node: scope, signature: fingerprint(scope) });
        while (state.handles.size > 1000) state.handles.delete(state.handles.keys().next().value);
        // Plugin handles use their own signature: ordinary index context signatures
        // include composer/log contents that are supposed to change during a verb.
        return { success: true, elementId, documentId: state.id, frameId: options.frameId, score: result.best.score, families: result.best.families };
      }
    }
    return fail('ELEMENT_NOT_FOUND');
  }

  // Site-plugin UI trust boundary is enforced in background.js.
