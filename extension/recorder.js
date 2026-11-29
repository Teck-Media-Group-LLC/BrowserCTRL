// BrowserCTRL teach-mode recorder. ISOLATED-world content script on every page.
// Dormant until the user starts a recording (extension popup) — then captures
// the user's own interactions (clicks, field changes, submits, Enter, and
// optional keyboard shortcuts) with
// rich SEMANTIC element descriptors so an agent can later re-ground each step
// with find_elements and build a replayable automation. Works across
// navigations and origins because it re-arms on every page load.
//
// Privacy: recording only runs while the user has explicitly toggled Record
// (badge shows REC). Values in password fields, credit-card/OTP autocomplete
// fields, and fields whose label smells like a secret are never captured —
// they are replaced with «redacted:<reason>» so the workflow still shows THAT
// a value was entered, but never what.
(() => {
  const api = (typeof browser !== 'undefined' && browser?.runtime) ? browser : chrome;
  if (!api?.runtime?.sendMessage) return;
  const INSTALL_KEY = '__browserctrlRecorder';
  if (window[INSTALL_KEY]?.installed) {
    window[INSTALL_KEY].reinjectedAt = Date.now();
    return;
  }
  window[INSTALL_KEY] = {
    installed: true,
    installedAt: Date.now(),
    version: api.runtime.getManifest?.().version || 'unknown',
    eventSeenCount: 0,
    eventSentCount: 0,
    eventAckCount: 0,
    lastSeenEvent: null,
    lastSentEvent: null,
    lastAckAt: null
  };

  let armed = false;
  let captureKeystrokes = false;
  let recordingId = null;
  let generation = null;
  let lastPointer = null;
  const pendingInputs = new Map();
  let lastInputValues = new WeakMap();

  const MAX_VALUE = 300;
  const MAX_TEXT = 160;
  const SECRET_AUTOCOMPLETE = /cc-|one-time-code|current-password|new-password/i;
  const SECRET_LABEL = /password|passcode|secret|token|api[-_ ]?key|card number|cvv|cvc|ssn|social security/i;

  const trim = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const visibleText = (el, n = MAX_TEXT) => trim(el?.innerText || el?.textContent || '', n);

  const labelledBy = (el) => {
    const ids = trim(el?.getAttribute?.('aria-labelledby'), 500);
    if (!ids) return '';
    return trim(ids.split(/\s+/).map((id) => {
      try { return document.getElementById(id)?.innerText || document.getElementById(id)?.textContent || ''; } catch { return ''; }
    }).filter(Boolean).join(' '), MAX_TEXT);
  };

  const dataHint = (el) => {
    const names = ['data-testid', 'data-test-id', 'data-test', 'data-qa', 'data-cy', 'data-action', 'data-intercom-target'];
    for (const name of names) {
      const value = trim(el?.getAttribute?.(name), MAX_TEXT);
      if (value) return value.replace(/[-_]+/g, ' ');
    }
    return '';
  };

  const svgHint = (el) => {
    try {
      const svg = el?.matches?.('svg') ? el : el?.querySelector?.('svg');
      if (!svg) return '';
      const explicit = trim(svg.getAttribute('aria-label') || svg.getAttribute('title') || svg.querySelector('title')?.textContent || '', MAX_TEXT);
      if (explicit) return explicit;
      const className = typeof svg.className === 'string' ? svg.className : svg.className?.baseVal || '';
      const iconToken = String(className).split(/\s+/).map((name) => {
        const match = name.match(/^o__standard__([a-z0-9-]+)$/i);
        return match ? match[1].replace(/[-_]+/g, ' ') : '';
      }).find(Boolean);
      return trim(iconToken || '', MAX_TEXT);
    } catch {
      return '';
    }
  };

  const tokenHint = (el) => {
    const raw = [el?.id || '', el?.className && typeof el.className === 'string' ? el.className : ''].join(' ');
    return trim(raw
      .split(/\s+/)
      .filter((t) => /close|open|reply|note|macro|send|snooze|assign|priority|more|action|search|conversation|inbox/i.test(t))
      .map((t) => t.replace(/[-_]+/g, ' '))
      .join(' '), MAX_TEXT);
  };

  const nearbyText = (el) => {
    try {
      const rect = el.getBoundingClientRect?.();
      if (!rect) return '';
      const parent = el.parentElement;
      if (!parent) return '';
      const pieces = [];
      for (const node of parent.children || []) {
        if (node === el || node.contains?.(el) || el.contains?.(node)) continue;
        const r = node.getBoundingClientRect?.();
        if (!r || r.width <= 0 || r.height <= 0) continue;
        const nearVert = Math.abs((r.top + r.bottom) / 2 - (rect.top + rect.bottom) / 2) < Math.max(rect.height, r.height, 24);
        const nearHoriz = Math.abs((r.left + r.right) / 2 - (rect.left + rect.right) / 2) < 260;
        if (nearVert && nearHoriz) pieces.push(visibleText(node, 80));
      }
      return trim(pieces.filter(Boolean).join(' '), MAX_TEXT);
    } catch {
      return '';
    }
  };

  const urlShape = () => {
    try {
      const url = new URL(location.href);
      const parts = url.pathname.split('/');
      const last = parts[parts.length - 1];
      if (/^(?:\d{7,}|[0-9a-f]{8}-[0-9a-f-]{27,})$/i.test(last || '')) parts[parts.length - 1] = ':recordId';
      return `${url.origin}${parts.join('/')}`.slice(0, 500);
    } catch {
      return location.href.slice(0, 500);
    }
  };

  // Short structural path (up to 4 ancestors) — a hint, not a contract; the
  // semantic fields are what replay should ground on.
  const cssHint = (el) => {
    const parts = [];
    let node = el;
    for (let depth = 0; node && node.nodeType === 1 && depth < 4; depth++) {
      let part = node.tagName.toLowerCase();
      if (node.id) { parts.unshift(`${part}#${node.id}`); break; }
      const cls = trim(node.className && typeof node.className === 'string' ? node.className : '', 40)
        .split(' ').filter(Boolean).slice(0, 2).join('.');
      if (cls) part += `.${cls}`;
      parts.unshift(part);
      node = node.parentElement;
    }
    return parts.join(' > ').slice(0, 200);
  };

  const labelFor = (el) => {
    if (el.id) {
      const lab = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lab) return trim(lab.innerText, MAX_TEXT);
    }
    const wrap = el.closest?.('label');
    if (wrap) return trim(wrap.innerText, MAX_TEXT);
    return '';
  };

  const describe = (el) => {
    if (!el || el.nodeType !== 1) return null;
    const tag = el.tagName.toLowerCase();
    const text = trim(el.innerText, MAX_TEXT) || undefined;
    const nearby = nearbyText(el) || undefined;
    const d = {
      tag,
      type: (el.type || '').toLowerCase() || undefined,
      role: el.getAttribute('role') || undefined,
      name: el.getAttribute('name') || undefined,
      ariaLabel: trim(el.getAttribute('aria-label'), MAX_TEXT) || undefined,
      labelledBy: labelledBy(el) || undefined,
      placeholder: trim(el.getAttribute('placeholder'), MAX_TEXT) || undefined,
      fieldLabel: labelFor(el) || undefined,
      text,
      nearbyText: nearby && nearby !== text ? nearby : undefined,
      href: tag === 'a' ? (el.href || undefined) : undefined,
      title: trim(el.getAttribute('title'), MAX_TEXT) || undefined,
      dataHint: dataHint(el) || undefined,
      iconHint: svgHint(el) || undefined,
      tokenHint: tokenHint(el) || undefined,
      cssHint: cssHint(el) || undefined
    };
    const r = el.getBoundingClientRect?.();
    if (r) d.geometry = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    return d;
  };

  const semanticTarget = (el) => {
    if (!el || el.nodeType !== 1) return el?.parentElement || null;
    return el.closest?.('button,a,input,textarea,select,option,label,[role="button"],[role="link"],[role="menuitem"],[role="option"],[role="tab"],[role="combobox"],[contenteditable="true"],[tabindex]:not([tabindex="-1"]),[aria-haspopup],[aria-expanded],[data-testid],[data-test-id],[data-test],[data-qa],[data-cy],[data-action],[data-intercom-target]') || el;
  };

  const secretReason = (el, d) => {
    if ((el.type || '').toLowerCase() === 'password') return 'password-field';
    if (SECRET_AUTOCOMPLETE.test(el.getAttribute('autocomplete') || '')) return 'sensitive-autocomplete';
    const hay = `${d?.fieldLabel || ''} ${d?.ariaLabel || ''} ${d?.placeholder || ''} ${d?.name || ''}`;
    if (SECRET_LABEL.test(hay)) return 'sensitive-label';
    return null;
  };

  const send = (event) => {
    const state = window[INSTALL_KEY];
    if (state) {
      state.eventSeenCount += 1;
      state.lastSeenEvent = { kind: event.kind, source: event.source, ts: Date.now() };
    }
    return new Promise((resolve) => {
      try {
        api.runtime.sendMessage({
          type: 'BROWSERCTRL_REC_EVENT',
          event: {
            ...event,
            recordingId: event.recordingId ?? recordingId,
            generation: event.generation ?? generation,
            ts: Date.now(),
            pageUrl: location.href.slice(0, 500),
            pageUrlShape: urlShape(),
            pageTitle: trim(document.title, 120)
          }
        }, (response) => {
          void api.runtime.lastError;
          const ok = response?.ok === true;
          if (state) {
            state.eventSentCount += 1;
            state.lastSentEvent = { kind: event.kind, source: event.source, ok, ts: Date.now() };
            if (ok) {
              state.eventAckCount += 1;
              state.lastAckAt = Date.now();
            }
          }
          resolve(ok);
        });
      } catch { resolve(false); }
    });
  };

  const valueOf = (el, d) => {
    const reason = secretReason(el, d);
    if (reason) return `«redacted:${reason}»`;
    const t = (el.type || '').toLowerCase();
    if (t === 'checkbox' || t === 'radio') return undefined; // covered by `checked`
    if (el.tagName === 'SELECT') {
      const opt = el.selectedOptions && el.selectedOptions[0];
      return trim(opt ? (opt.label || opt.text || el.value) : el.value, MAX_VALUE);
    }
    return trim(el.value ?? el.textContent, MAX_VALUE);
  };

  const onClick = (e) => {
    if (!armed) return;
    const raw = e.composedPath?.().find((node) => node?.nodeType === 1) || e.target;
    const el = semanticTarget(raw);
    if (lastPointer?.el === el && Date.now() - lastPointer.ts < 1200) return;
    const d = describe(el);
    if (!d) return;
    // Ignore clicks on plain page body/text — they're noise, not workflow.
    if (d.tag === 'body' || d.tag === 'html') return;
    send({ kind: 'click', trusted: e.isTrusted === true, source: 'click', target: d });
  };

  // Pointerdown is harder for complex SPAs to swallow than click and occurs
  // before navigation/unmount. The later click listener deduplicates it.
  const onPointerDown = (e) => {
    if (!armed || e.button !== 0 || e.isPrimary === false) return;
    const raw = e.composedPath?.().find((node) => node?.nodeType === 1) || e.target;
    const el = semanticTarget(raw);
    const d = describe(el);
    if (!d || d.tag === 'body' || d.tag === 'html') return;
    lastPointer = { el, ts: Date.now() };
    send({ kind: 'click', trusted: e.isTrusted === true, source: 'pointerdown', target: d });
  };

  const flushInput = (el, kind = 'input') => {
    const pending = pendingInputs.get(el);
    if (pending?.timer) clearTimeout(pending.timer);
    pendingInputs.delete(el);
    if (!el || !('value' in el || el.isContentEditable)) return Promise.resolve(false);
    const d = describe(el);
    if (!d || d.type === 'hidden') return Promise.resolve(false);
    const value = valueOf(el, d);
    const signature = `${value ?? ''}|${el.checked ?? ''}`;
    if (lastInputValues.get(el) === signature) return Promise.resolve(false);
    lastInputValues.set(el, signature);
    const t = (el.type || '').toLowerCase();
    return send({
      kind,
      trusted: pending?.trusted === true,
      recordingId: pending?.recordingId,
      generation: pending?.generation,
      target: d,
      value,
      checked: (t === 'checkbox' || t === 'radio') ? !!el.checked : undefined
    });
  };

  const onInput = (e) => {
    if (!armed) return;
    const el = semanticTarget(e.composedPath?.().find((node) => node?.nodeType === 1) || e.target);
    if (!el || !('value' in el || el.isContentEditable)) return;
    const previous = pendingInputs.get(el);
    if (previous?.timer) clearTimeout(previous.timer);
    const timer = setTimeout(() => flushInput(el), 1200);
    pendingInputs.set(el, { timer, trusted: e.isTrusted === true, recordingId, generation });
  };

  const onChange = (e) => {
    if (!armed) return;
    const el = semanticTarget(e.composedPath?.().find((node) => node?.nodeType === 1) || e.target);
    if (!el || !('value' in el || el.isContentEditable)) return;
    const pending = pendingInputs.get(el) || {};
    pending.trusted = e.isTrusted === true;
    pending.recordingId ??= recordingId;
    pending.generation ??= generation;
    pendingInputs.set(el, pending);
    flushInput(el, 'change');
  };

  const onSubmit = (e) => {
    if (!armed) return;
    const d = describe(e.composedPath?.().find((node) => node?.nodeType === 1) || e.target);
    send({ kind: 'submit', trusted: e.isTrusted === true, target: d });
  };

  const onKeydown = (e) => {
    if (!armed || e.isComposing || e.key === 'Process' || e.key === 'Dead' || e.key === 'Unidentified') return;
    // Native events are retargeted to the shadow host at this listener.
    // Use the original field for both semantic capture and typing exclusion.
    const el = e.composedPath?.().find((node) => node?.nodeType === 1) || e.target;
    if (!el || el.nodeType !== 1) return;
    const d = describe(el);
    if (e.key === 'Enter') {
      // Capture the field's value at Enter time too — Enter-submits can skip
      // the change event entirely.
      send({
        kind: 'enter',
        trusted: e.isTrusted === true,
        target: d,
        value: ('value' in el) ? valueOf(el, d) : undefined
      });
      return;
    }
    if (!captureKeystrokes || e.repeat) return;

    const modified = e.ctrlKey || e.metaKey || e.altKey;
    const editable = el.isContentEditable || /^(input|textarea|select)$/i.test(el.tagName);
    const printable = e.key.length === 1;
    // Never turn teach mode into a keylogger: ordinary text typed into an
    // editor is represented by the existing final-value `change` event.
    // Modified shortcuts are safe to retain, as are non-text control keys.
    if (editable && printable && !modified) return;
    if (secretReason(el, d) && !modified) return;

    const key = e.key === ' ' ? 'Space' : e.key;
    const modifiers = {
      ctrl: e.ctrlKey || undefined,
      alt: e.altKey || undefined,
      shift: e.shiftKey || undefined,
      meta: e.metaKey || undefined
    };
    const combo = [
      e.ctrlKey ? 'Ctrl' : '',
      e.altKey ? 'Alt' : '',
      e.shiftKey ? 'Shift' : '',
      e.metaKey ? 'Meta' : '',
      key
    ].filter(Boolean).join('+');
    send({ kind: 'key', trusted: e.isTrusted === true, key, code: e.code || undefined, combo, modifiers, target: d });
  };

  window.addEventListener('click', onClick, { capture: true, passive: true });
  window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
  window.addEventListener('input', onInput, { capture: true, passive: true });
  window.addEventListener('change', onChange, { capture: true, passive: true });
  window.addEventListener('submit', onSubmit, { capture: true, passive: true });
  window.addEventListener('keydown', onKeydown, { capture: true, passive: true });

  api.runtime.onMessage?.addListener?.((msg, _sender, sendResponse) => {
    if (msg?.type === 'BROWSERCTRL_REC_FLUSH') {
      Promise.all([...pendingInputs.keys()].map((el) => flushInput(el)))
        .then(() => sendResponse?.({ ok: true }));
      return true;
    }
    if (msg?.type === 'BROWSERCTRL_REC_STATE') {
      const priorGeneration = generation;
      armed = msg.recording === true;
      captureKeystrokes = armed && msg.captureKeystrokes === true;
      recordingId = armed && typeof msg.recordingId === 'string' ? msg.recordingId : null;
      generation = armed && typeof msg.generation === 'string' ? msg.generation : null;
      if (priorGeneration !== generation) {
        for (const pending of pendingInputs.values()) if (pending?.timer) clearTimeout(pending.timer);
        pendingInputs.clear();
        lastInputValues = new WeakMap();
      }
      if (window[INSTALL_KEY]) {
        window[INSTALL_KEY].lastStateAt = Date.now();
        window[INSTALL_KEY].armed = armed;
        window[INSTALL_KEY].captureKeystrokes = captureKeystrokes;
      }
    }
    if (msg?.type === 'BROWSERCTRL_REC_DIAG') {
      const active = document.activeElement && document.activeElement !== document.body ? describe(document.activeElement) : null;
      sendResponse?.({
        ok: true,
        installed: true,
        version: window[INSTALL_KEY]?.version || 'unknown',
        installedAt: window[INSTALL_KEY]?.installedAt,
        reinjectedAt: window[INSTALL_KEY]?.reinjectedAt,
        lastStateAt: window[INSTALL_KEY]?.lastStateAt,
        armed,
        captureKeystrokes,
        recordingId,
        generation,
        url: location.href.slice(0, 500),
        pageUrlShape: urlShape(),
        title: trim(document.title, 120),
        activeElement: active,
        eventSeenCount: window[INSTALL_KEY]?.eventSeenCount || 0,
        eventSentCount: window[INSTALL_KEY]?.eventSentCount || 0,
        eventAckCount: window[INSTALL_KEY]?.eventAckCount || 0,
        lastSeenEvent: window[INSTALL_KEY]?.lastSeenEvent || null,
        lastSentEvent: window[INSTALL_KEY]?.lastSentEvent || null,
        lastAckAt: window[INSTALL_KEY]?.lastAckAt || null
      });
      return false;
    }
    return false;
  });

  // Arm on load if a recording is already running (mid-workflow navigation).
  try {
    api.runtime.sendMessage({ type: 'BROWSERCTRL_REC_QUERY' }, (resp) => {
      void api.runtime.lastError;
      if (resp?.recording === true) {
        armed = true;
        captureKeystrokes = resp.captureKeystrokes === true;
        recordingId = typeof resp.recordingId === 'string' ? resp.recordingId : null;
        generation = typeof resp.generation === 'string' ? resp.generation : null;
        if (window[INSTALL_KEY]) {
          window[INSTALL_KEY].lastStateAt = Date.now();
          window[INSTALL_KEY].armed = armed;
          window[INSTALL_KEY].captureKeystrokes = captureKeystrokes;
        }
      }
    });
  } catch {}

  window.addEventListener('pagehide', () => {
    if (armed) for (const el of [...pendingInputs.keys()]) flushInput(el);
  }, { capture: true });
})();
