// BrowserCTRL teach-by-recording glue shared by the popup and the side panel
// (classic script; exposes globalThis.BCTeach). It only wraps the background
// messages and storage keys that recording already uses; it renders nothing,
// so page-supplied recording names never reach the DOM through here.
(function () {
  function create(api) {
    const send = (message, callback) => {
      try {
        api.runtime.sendMessage(message, (result) => {
          const failed = Boolean(api.runtime.lastError);
          callback?.(failed ? undefined : result, failed);
        });
      } catch { callback?.(undefined, true); }
    };
    // Every call reports { ok, result, error } with the popup's wording on failure.
    const done = (callback, fallback) => (result, failed) => {
      const ok = !failed && result?.success !== false;
      callback?.({ ok, result, error: ok ? '' : (result?.error || fallback) });
    };
    return {
      status: (callback) => send({ type: 'BROWSERCTRL_REC_STATUS' }, (result, failed) => { if (!failed) callback?.(result); }),
      start: (name, callback) => send({ type: 'BROWSERCTRL_REC_START', name }, done(callback, 'Could not reserve the open tab for recording.')),
      stop: (callback) => send({ type: 'BROWSERCTRL_REC_STOP' }, done(callback, 'Could not stop the recording.')),
      // windowId is optional: the side panel passes its own window so "this tab"
      // is that window's active tab; the popup omits it (last focused window).
      includeActive: (windowId, callback) => send({ type: 'BROWSERCTRL_REC_INCLUDE_ACTIVE', ...(Number.isInteger(windowId) ? { windowId } : {}) }, done(callback, 'Could not include this tab.')),
      excludeActive: (windowId, callback) => send({ type: 'BROWSERCTRL_REC_EXCLUDE_ACTIVE', ...(Number.isInteger(windowId) ? { windowId } : {}) }, done(callback, 'Could not leave this tab out.')),
      setShots: (enabled) => send({ type: 'BROWSERCTRL_REC_SHOTS_PREF', enabled: enabled === true }),
      setKeys: (enabled) => send({ type: 'BROWSERCTRL_REC_KEYS_PREF', enabled: enabled === true }),
      readPrefs: (callback) => {
        try {
          api.storage?.local?.get(['browserctrlRecShots', 'browserctrlRecKeys'], (got) => {
            void api.runtime.lastError;
            callback?.({ shots: got?.browserctrlRecShots === true, keys: got?.browserctrlRecKeys === true });
          });
        } catch { /* storage unavailable */ }
      },
      // Same wording as the popup's status line.
      statusText: (status, archiveWarning) => {
        const active = status?.active;
        if (active) {
          return active.isolation?.paused
            ? `recording paused: ${active.isolation.pausedReason || 'ownership unavailable'}`
            : `recording "${active.name}"`;
        }
        const last = status?.recordings?.[0];
        let text = last ? `last: "${last.name}" · ${last.eventCount} events` : 'not recording';
        if (archiveWarning) text += ` · ${archiveWarning}`;
        return text;
      }
    };
  }
  globalThis.BCTeach = { create };
})();
