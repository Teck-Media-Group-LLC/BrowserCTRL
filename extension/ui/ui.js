// BrowserCTRL shared UI helpers (classic script; exposes globalThis.BCUI).
//
// Rules this file exists to enforce:
//  - Text from pages, agents or websites is only ever set with textContent.
//    Nothing here accepts markup, and this file never assigns markup strings.
//  - Icons come from a fixed whitelist of sprite ids, never from data.
//  - confirmDialog() calls onConfirm() synchronously inside the confirm
//    button's click handler, so a trusted-click admin request can snapshot
//    user activation from that very click (see pluginActivation in sidepanel.js).
(function () {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SPRITE = '<svg xmlns="http://www.w3.org/2000/svg"><defs>' +
    '<symbol id="i-shield" viewBox="0 0 24 24"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/><path d="M9 12l2 2 4-4"/></symbol>' +
    '<symbol id="i-check" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></symbol>' +
    '<symbol id="i-alert" viewBox="0 0 24 24"><path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17.2v.1"/></symbol>' +
    '<symbol id="i-stop" viewBox="0 0 24 24"><path d="M8 3h8l5 5v8l-5 5H8l-5-5V8z"/><path d="M12 8v5M12 16v.1"/></symbol>' +
    '<symbol id="i-pause" viewBox="0 0 24 24"><path d="M9 5v14M15 5v14"/></symbol>' +
    '<symbol id="i-play" viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></symbol>' +
    '<symbol id="i-puzzle" viewBox="0 0 24 24"><path d="M10 4a2 2 0 014 0v2h4v4h-2a2 2 0 100 4h2v4h-4v-2a2 2 0 10-4 0v2H6v-4h2a2 2 0 100-4H6V6h4z"/></symbol>' +
    '<symbol id="i-bot" viewBox="0 0 24 24"><rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 4v4M9 13v1M15 13v1"/></symbol>' +
    '<symbol id="i-globe" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/></symbol>' +
    '<symbol id="i-code" viewBox="0 0 24 24"><path d="M8 8l-4 4 4 4M16 8l4 4-4 4M14 5l-4 14"/></symbol>' +
    '<symbol id="i-upload" viewBox="0 0 24 24"><path d="M12 16V5M7 9l5-5 5 5M5 19h14"/></symbol>' +
    '<symbol id="i-gear" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/></symbol>' +
    '<symbol id="i-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></symbol>' +
    '<symbol id="i-x" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></symbol>' +
    '<symbol id="i-info" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.8v.1"/></symbol>' +
    '<symbol id="i-lock" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 018 0v3"/></symbol>' +
    '<symbol id="i-tab" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 9h18"/></symbol>' +
    '<symbol id="i-rec" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3" fill="currentColor"/></symbol>' +
    '<symbol id="i-flow" viewBox="0 0 24 24"><circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="12" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M8.5 6H12a3 3 0 013 3v.5M8.5 18H12a3 3 0 003-3v-.5"/></symbol>' +
    '<symbol id="i-home" viewBox="0 0 24 24"><path d="M4 11l8-7 8 7v8a1 1 0 01-1 1h-4v-6H9v6H5a1 1 0 01-1-1z"/></symbol>' +
    '<symbol id="i-folder" viewBox="0 0 24 24"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/></symbol>' +
    '<symbol id="i-plug" viewBox="0 0 24 24"><path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 01-12 0zM12 17v4"/></symbol>' +
    '<symbol id="i-send" viewBox="0 0 24 24"><path d="M21 3L3 11l7 3 3 7z"/><path d="M10 14l11-11"/></symbol>' +
    '<symbol id="i-eye" viewBox="0 0 24 24"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></symbol>' +
    '<symbol id="i-sliders" viewBox="0 0 24 24"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></symbol>' +
    '<symbol id="i-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></symbol>' +
    '<symbol id="i-link" viewBox="0 0 24 24"><path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3A4 4 0 0011 18.7l1-1"/></symbol>' +
    '</defs></svg>';

  const ICONS = new Set(['shield', 'check', 'alert', 'stop', 'pause', 'play', 'puzzle', 'bot', 'globe', 'code', 'upload', 'gear', 'clock', 'x', 'info', 'lock', 'tab', 'rec', 'flow', 'home', 'folder', 'plug', 'send', 'eye', 'sliders', 'plus', 'link']);

  function installSprite() {
    if (typeof document === 'undefined' || !document.body || document.getElementById('bc-sprite')) return;
    try {
      const parsed = new DOMParser().parseFromString(SPRITE, 'image/svg+xml');
      const svg = document.importNode(parsed.documentElement, true);
      svg.setAttribute('id', 'bc-sprite');
      svg.setAttribute('class', 'bc-sprite');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('focusable', 'false');
      document.body.prepend(svg);
    } catch { /* icons are decoration; every use is next to a text label */ }
  }

  // node(tag, text, className): the only way text reaches the DOM.
  function node(tag, text, className) {
    const el = document.createElement(tag);
    if (text !== undefined && text !== null && text !== '') el.textContent = text;
    if (className) el.className = className;
    return el;
  }

  // icon(name, extraClass): an <svg><use href="#i-name"/></svg>. Unknown names
  // render nothing so data can never select an arbitrary reference.
  function icon(name, extraClass) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    if (!ICONS.has(name)) return svg;
    svg.setAttribute('class', 'i' + (extraClass ? ' ' + extraClass : ''));
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  // pill(kind, iconName, text): icon + word. Kind is one of ok warn danger info accent or ''.
  function pill(kind, iconName, text) {
    const el = node('span', '', 'pill' + (kind ? ' ' + kind : ''));
    if (iconName) el.append(icon(iconName));
    el.append(document.createTextNode(text));
    return el;
  }

  // button(label, {className, icon, type}): label is always text.
  function button(label, options = {}) {
    const el = document.createElement('button');
    el.type = options.type || 'button';
    el.className = 'btn' + (options.className ? ' ' + options.className : '');
    if (options.icon) el.append(icon(options.icon));
    el.append(document.createTextNode(label));
    return el;
  }

  function callout(kind, iconName, lead, text) {
    const el = node('div', '', 'callout' + (kind ? ' ' + kind : ''));
    el.append(icon(iconName || 'info'));
    const body = node('div');
    if (lead) body.append(node('b', lead));
    if (lead && text) body.append(document.createTextNode(' '));
    if (text) body.append(document.createTextNode(text));
    el.append(body);
    return el;
  }

  function emptyState(iconName, title, text) {
    const el = node('div', '', 'card empty');
    el.append(icon(iconName), node('h3', title));
    if (text) el.append(node('p', text));
    return el;
  }

  // disclosure(title, ...children): native <details>, closed by default.
  function disclosure(title, ...children) {
    const details = document.createElement('details');
    details.append(node('summary', title));
    const body = node('div', '', 'body');
    body.append(...children);
    details.append(body);
    return details;
  }

  // kv([[label, value, className?], ...]): a definition list; values are text.
  function kv(rows) {
    const dl = node('dl', '', 'kv');
    for (const [label, value, className] of rows) dl.append(node('dt', label), node('dd', String(value ?? ''), className));
    return dl;
  }

  // "4:32" style clock for countdowns. Never negative.
  function formatClock(ms) {
    const total = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
    return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
  }

  function agoText(ts, now = Date.now()) {
    if (!Number.isFinite(ts) || ts <= 0) return '';
    const seconds = Math.max(0, Math.round((now - ts) / 1000));
    if (seconds < 10) return 'just now';
    if (seconds < 60) return 'less than a minute ago';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return minutes === 1 ? '1 minute ago' : minutes + ' minutes ago';
    const hours = Math.round(minutes / 60);
    if (hours < 24) return hours === 1 ? '1 hour ago' : hours + ' hours ago';
    const days = Math.round(hours / 24);
    return days === 1 ? '1 day ago' : days + ' days ago';
  }

  // Website names from origins: "https://app.intercom.com" -> "app.intercom.com".
  function siteName(origin) {
    const text = String(origin || '');
    try {
      const url = new URL(text);
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.host;
    } catch { /* not a URL: show as text */ }
    return text;
  }

  // ---- status region (replaces the old bottom-of-page notice paragraphs) ----
  let statusTimer = null;
  function statusRegion() {
    let region = document.getElementById('bc-status');
    if (!region) {
      region = node('div', '', 'bc-status');
      region.id = 'bc-status';
      region.setAttribute('role', 'status');
      region.setAttribute('aria-live', 'polite');
      document.body.prepend(region);
    }
    return region;
  }
  // notify(message, kind): kind is 'ok' | 'error' | 'info'. Success clears
  // itself after a while; errors stay until dismissed. Empty message clears.
  function notify(message, kind = 'info') {
    const region = statusRegion();
    clearTimeout(statusTimer);
    region.replaceChildren();
    const text = message instanceof Error ? message.message : String(message ?? '');
    if (!text) return;
    const isError = kind === 'error';
    const box = callout(isError ? 'danger' : kind === 'ok' ? 'ok' : 'info', isError ? 'alert' : kind === 'ok' ? 'check' : 'info', '', text);
    if (isError) box.setAttribute('role', 'alert');
    const close = button('Dismiss', { className: 'ghost sm x' });
    close.addEventListener('click', () => region.replaceChildren());
    box.append(close);
    region.append(box);
    if (!isError) statusTimer = setTimeout(() => { if (region.contains(box)) region.replaceChildren(); }, 9000);
  }

  // ---- confirmation dialog -------------------------------------------------
  // confirmDialog({ title, body: string | string[], tone, iconName, confirmLabel,
  //                 safeLabel, onConfirm(event), extra: Node })
  // Resolves true when the confirm button is clicked and onConfirm (if any)
  // succeeds, false on the safe button / Escape / backdrop dismissal. onConfirm
  // runs synchronously inside the click handler so the click's user activation
  // is still fresh for admin requests. If it throws or rejects, the dialog
  // shows the message inline and stays open.
  function confirmDialog(options) {
    return new Promise((resolve) => {
      const dialog = document.createElement('dialog');
      const titleId = 'bc-dlg-' + Math.random().toString(36).slice(2, 9);
      dialog.setAttribute('aria-labelledby', titleId);
      const wrap = node('div', '', 'stack');
      const head = node('div', '', 'row top');
      head.append(icon(options.iconName || 'alert', 'lg'));
      const title = node('h2', options.title || 'Are you sure?');
      title.id = titleId;
      head.append(title);
      wrap.append(head);
      for (const paragraph of [].concat(options.body || [])) wrap.append(node('p', paragraph));
      if (options.extra) wrap.append(options.extra);
      const problem = node('p', '', 'field-error');
      problem.setAttribute('role', 'alert');
      wrap.append(problem);
      const safe = button(options.safeLabel || 'Keep things as they are', {});
      const tone = options.tone === 'primary' ? 'primary' : options.tone === 'caution' ? 'caution' : 'danger';
      const confirm = button(options.confirmLabel || 'Continue', { className: tone });
      const actions = node('div', '', 'btn-row');
      actions.append(safe, confirm);
      wrap.append(actions);
      dialog.append(wrap);
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (dialog.open) dialog.close();
        dialog.remove();
        resolve(value);
      };
      safe.addEventListener('click', () => finish(false));
      dialog.addEventListener('cancel', (event) => { event.preventDefault(); finish(false); });
      dialog.addEventListener('close', () => finish(false));
      confirm.addEventListener('click', (event) => {
        if (settled) return;
        let outcome;
        confirm.disabled = true;
        safe.disabled = true;
        try { outcome = options.onConfirm ? options.onConfirm(event) : undefined; }
        catch (error) { outcome = Promise.reject(error); }
        Promise.resolve(outcome).then(() => finish(true), (error) => {
          problem.textContent = error?.message || String(error || 'That did not work.');
          confirm.disabled = false;
          safe.disabled = false;
          safe.focus();
        });
      });
      document.body.append(dialog);
      if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
      safe.focus();
    });
  }

  const api = { node, icon, pill, button, callout, emptyState, disclosure, kv, formatClock, agoText, siteName, notify, confirmDialog, installSprite, ICONS };
  globalThis.BCUI = api;
  if (typeof document !== 'undefined') {
    if (document.body) installSprite();
    else document.addEventListener('DOMContentLoaded', installSprite);
  }
})();
