// BrowserCTRL page capture. Runs in the MAIN world at document_start so page
// console output, uncaught errors, and network round-trips land in ring
// buffers the read_console / read_network tools can harvest.
//
// Buffers: __wcLogs (console, 300 entries / 500 chars) and __wcNet (network,
// 200 entries; JSON/text response bodies snipped to 2000 chars). Oldest
// entries dropped. Each section installs independently so a partial previous
// install (e.g. a page loaded under an older extension version) still gains
// the newer buffers on soft navigation.
(() => {
  if (!window.__wcLogs) {
    const MAX_ENTRIES = 300;
    const MAX_CHARS = 500;
    const STACK_CHARS = 800;
    const buf = [];
    window.__wcLogs = buf;
    // Monotonic sequence numbers (v2.37.0). The ring buffer drops its oldest
    // entries, so an index is not a stable cursor — a reader that polls with
    // "give me everything after N" needs a number that never rewinds. Kept on
    // the buffer object itself so a soft navigation that reuses the array
    // keeps counting. Entries written by an older capture.js have no seq;
    // read_console synthesizes one for those rather than refusing to page.
    window.__wcLogSeq = 0;
    // Total ever pushed, so a reader can tell "nothing new" from "you fell
    // behind and lost entries".
    window.__wcLogTotal = 0;

    const push = (level, args, stack) => {
      let text;
      try {
        text = args.map((a) => {
          if (typeof a === 'string') return a;
          try { return JSON.stringify(a); } catch { return String(a); }
        }).join(' ');
      } catch {
        text = '[unserializable]';
      }
      window.__wcLogSeq += 1;
      window.__wcLogTotal += 1;
      const entry = { seq: window.__wcLogSeq, level, ts: Date.now(), text: String(text).slice(0, MAX_CHARS) };
      if (stack) entry.stack = String(stack).slice(0, STACK_CHARS);
      buf.push(entry);
      if (buf.length > MAX_ENTRIES) buf.splice(0, buf.length - MAX_ENTRIES);
    };

    // Stack capture is limited to warn/error and uncaught failures. Building a
    // stack costs real time, and chatty pages emit console.log by the hundred
    // — paying for a trace on every one of those would be a measurable tax on
    // the page for information nobody reads. The levels that get one are the
    // levels somebody is debugging.
    const traceFor = (level) => {
      if (level !== 'warn' && level !== 'error') return null;
      try {
        const raw = new Error().stack || '';
        // Drop the Error line and our own wrapper frames.
        return raw.split('\n').slice(3).join('\n').trim() || null;
      } catch { return null; }
    };

    // Capture at the true level, but choose the passthrough channel carefully.
    // Chrome files any console.warn/console.error CALLED FROM A CONTENT SCRIPT
    // onto the extension's own errors page. A page's third-party scripts (ad
    // tags, analytics) emit deprecation warnings through console.warn/error by
    // the hundred; routing them through our wrapper made Chrome attribute every
    // one to BrowserCTRL, burying real extension errors. Fix at the source: echo
    // the two collected levels through the native console.log channel (not
    // collected) so they still appear in the driven tab's DevTools, without
    // polluting our errors page. read_console still records them at their real
    // level, and genuine UNCAUGHT page errors are captured verbatim below.
    const natives = {};
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) natives[level] = console[level];
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const echo = (level === 'warn' || level === 'error') ? natives.log : natives[level];
      try {
        console[level] = function (...args) {
          push(level, args, traceFor(level));
          return echo.apply(this, args);
        };
      } catch {}
    }

    window.addEventListener('error', (e) => {
      let stack = null;
      try { stack = e.error && e.error.stack ? String(e.error.stack) : null; } catch {}
      push('error', [`Uncaught ${e.message || 'error'} at ${e.filename || '?'}:${e.lineno || '?'}`], stack);
    });
    window.addEventListener('unhandledrejection', (e) => {
      let reason = '';
      let stack = null;
      try { reason = e.reason?.message || String(e.reason); } catch {}
      try { stack = e.reason && e.reason.stack ? String(e.reason.stack) : null; } catch {}
      push('error', [`Unhandled rejection: ${reason}`], stack);
    });
  }

  if (!window.__wcNet) {
    const NET_MAX = 200;
    const BODY_CHARS = 2000;
    const net = [];
    window.__wcNet = net;
    // Monotonic cursor, same reasoning as the console buffer: the ring drops
    // its oldest entries, so an index is not a stable "everything after N".
    window.__wcNetSeq = 0;
    window.__wcNetTotal = 0;

    const record = (entry) => {
      window.__wcNetSeq += 1;
      window.__wcNetTotal += 1;
      entry.seq = window.__wcNetSeq;
      net.push(entry);
      if (net.length > NET_MAX) net.splice(0, net.length - NET_MAX);
    };
    // Body snippets only for JSON/plain-text responses — the useful extraction
    // channel — never binary or HTML (huge, and HTML is what get_page_text is for).
    const wantsBody = (ct) => typeof ct === 'string' && /json|text\/plain/i.test(ct);

    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (...args) {
        const started = Date.now();
        let url = '';
        let method = 'GET';
        try {
          const req = args[0];
          url = typeof req === 'string' ? req : (req && req.url) || String(req);
          method = ((args[1] && args[1].method) || (req && req.method) || 'GET').toUpperCase();
        } catch {}
        url = String(url).slice(0, 500);
        // Transparency matters: hand the page back the ORIGINAL promise and
        // observe on a SEPARATE, swallowed branch. The old wrapper returned
        // the .then() result and re-threw on rejection, so a page's
        // fire-and-forget fetch that failed (ad/tracker beacons do this
        // constantly — "Failed to fetch") became an uncaught rejection blamed
        // on capture.js and filed onto the extension's own errors page.
        const p = origFetch.apply(this, args);
        p.then((res) => {
          const entry = {
            kind: 'fetch', method, url,
            status: res.status, ok: res.ok,
            durationMs: Date.now() - started, ts: started,
            contentType: String((res.headers && res.headers.get && res.headers.get('content-type')) || '').slice(0, 100) || null
          };
          if (wantsBody(entry.contentType)) {
            try { res.clone().text().then((t) => { entry.bodySnippet = t.slice(0, BODY_CHARS); }).catch(() => {}); } catch {}
          }
          record(entry);
        }, (err) => {
          // Record the failure for read_network, then STOP. Not re-throwing
          // here is deliberate — the page still holds the original promise `p`
          // and its own .then/.catch see the rejection unchanged; we simply
          // don't manufacture a second, extension-attributed rejection.
          record({
            kind: 'fetch', method, url,
            error: String((err && err.message) || err).slice(0, 200),
            durationMs: Date.now() - started, ts: started
          });
        });
        return p;
      };
    }

    const XHR = window.XMLHttpRequest;
    if (XHR && XHR.prototype) {
      const origOpen = XHR.prototype.open;
      const origSend = XHR.prototype.send;
      XHR.prototype.open = function (method, url, ...rest) {
        try {
          this.__wcMeta = { method: String(method || 'GET').toUpperCase(), url: String(url).slice(0, 500) };
        } catch {}
        return origOpen.call(this, method, url, ...rest);
      };
      XHR.prototype.send = function (...args) {
        const meta = this.__wcMeta || { method: 'GET', url: '' };
        const started = Date.now();
        try {
          this.addEventListener('loadend', () => {
            const entry = {
              kind: 'xhr', method: meta.method, url: meta.url,
              status: this.status, ok: this.status >= 200 && this.status < 400,
              durationMs: Date.now() - started, ts: started,
              contentType: String((this.getAllResponseHeaders && this.getResponseHeader && this.getResponseHeader('content-type')) || '').slice(0, 100) || null
            };
            try {
              if ((this.responseType === '' || this.responseType === 'text') && wantsBody(entry.contentType)) {
                entry.bodySnippet = String(this.responseText || '').slice(0, BODY_CHARS);
              }
            } catch {}
            record(entry);
          });
        } catch {}
        return origSend.apply(this, args);
      };
    }
  }
})();
