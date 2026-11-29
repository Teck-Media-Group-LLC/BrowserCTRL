// BrowserCTRL popup: "Is it on, and can I stop it?" Reads live state from the
// background service worker. Everything shown from agents, pages or sites is set
// with textContent only; technical detail sits behind "Connection details".

const api = (typeof browser !== 'undefined' && browser?.runtime) ? browser : chrome;
const $ = (id) => document.getElementById(id);
const { node, icon, pill, agoText, siteName, notify } = BCUI;
const teach = BCTeach.create(api);

$('open-workflows').addEventListener('click', async () => {
  try {
    if (api.sidePanel?.open) {
      const current = await api.windows.getCurrent();
      await api.sidePanel.open({ windowId: current.id });
    } else if (api.sidebarAction?.open) await api.sidebarAction.open();
    else await api.tabs.create({ url: api.runtime.getURL('sidepanel.html') });
  } catch { await api.tabs.create({ url: api.runtime.getURL('sidepanel.html') }); }
  window.close();
});

let latest = null;
let activeTab = null;
let reviewHint = null;
let lastMode = 'checking';

function fmtCompact(value) {
  const n = Number(value || 0);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtAgo(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 3) return 'just now';
  if (s < 60) return `${s} seconds ago`;
  return agoText(ts) || 'a while ago';
}

// One sentence for the whole popup. Pure so it is easy to reason about.
function popupHeadline(state, agentCount) {
  if (!state) return { title: 'Checking...', sub: '', mode: 'checking' };
  if (state.connectionState === 'CONNECTING') return { title: 'Connecting...', sub: 'Looking for your agent app.', mode: 'connecting' };
  if (state.connectionState !== 'ONLINE') return { title: "BrowserCTRL can't reach your agent app", sub: "Agents can't use your browser until this is fixed. Nothing is being controlled right now.", mode: 'offline' };
  if (state.paused) return { title: 'Agents are paused', sub: 'They can still look at pages, but they cannot click, type or navigate.', mode: 'paused' };
  return {
    title: 'Everything is working',
    sub: agentCount > 0 ? (agentCount === 1 ? '1 agent is using your browser.' : `${agentCount} agents are using your browser.`) : 'No agents are connected yet. Start your agent app and ask it to use the browser.',
    mode: 'online'
  };
}

function renderStatePill(mode) {
  const target = $('state');
  const next = mode === 'online' ? pill('ok', 'check', 'Connected')
    : mode === 'paused' ? pill('warn', 'pause', 'Paused')
    : mode === 'offline' ? pill('danger', 'x', 'Not connected')
    : pill('', 'clock', mode === 'connecting' ? 'Connecting' : 'Checking');
  target.className = next.className;
  target.replaceChildren(...next.childNodes);
}

function renderTabRow(state, mode) {
  const row = $('tab-row');
  row.hidden = mode !== 'online' && mode !== 'paused';
  if (row.hidden) return;
  let host = '';
  try { const url = new URL(activeTab?.url || ''); if (url.protocol === 'http:' || url.protocol === 'https:') host = url.host; } catch { /* internal page */ }
  $('tab-title').textContent = host ? `This tab: ${host}` : 'This tab';
  const lease = (state.broker?.leases || []).find((item) => item.tabId === activeTab?.id);
  const session = lease ? (state.broker?.sessions || []).find((item) => item.sessionId === lease.sessionId) : null;
  const who = session ? String(session.label || session.clientInfo?.name || session.clientInfo?.host || 'An agent') : '';
  $('tab-sub').textContent = who
    ? (mode === 'paused' ? `Held by ${who} (paused)` : `${who} is working here`)
    : 'No agent is using this tab';
}

function renderReviewRow() {
  const row = $('review-row');
  const count = Number(reviewHint?.count) || 0;
  const fresh = reviewHint && Number.isFinite(reviewHint.at) && Date.now() - reviewHint.at < 24 * 3600 * 1000;
  row.hidden = !(count > 0 && fresh);
  if (row.hidden) return;
  $('review-title').textContent = count === 1 ? '1 site plugin is waiting for your review' : `${count} site plugins are waiting for your review`;
  $('review-names').textContent = Array.isArray(reviewHint.ids) ? reviewHint.ids.map(String).join(', ') : '';
}

function render(state) {
  latest = state;
  if (!state) return;
  const sessions = state.broker?.sessions || [];
  const connected = sessions.filter((item) => !item.state || item.state === 'attached').length;
  const head = popupHeadline(state, connected);
  $('headline').textContent = head.title;
  $('subline').textContent = head.sub;
  lastMode = head.mode;
  renderStatePill(head.mode);
  $('offline-help').hidden = head.mode !== 'offline';
  $('version').textContent = state.extensionVersion ? `Version ${state.extensionVersion}` : 'Popup';

  const pauseBtn = $('pause');
  pauseBtn.hidden = head.mode !== 'online' && head.mode !== 'paused';
  pauseBtn.classList.toggle('primary', head.mode === 'paused');
  pauseBtn.classList.toggle('caution', head.mode !== 'paused');
  $('pause-label').textContent = head.mode === 'paused' ? 'Let agents continue' : 'Pause all agents';
  $('reconnect').hidden = head.mode !== 'offline';
  renderTabRow(state, head.mode);
  renderReviewRow();

  const security = state.security || {};
  const allowedCount = Number(security.allowlistCount) || 0;
  const blockedCount = Number(security.blockedCount) || 0;
  $('site-access').textContent = security.summary || (security.siteAccessMode === 'allowlist'
    ? (allowedCount === 1 ? 'Agents can use only 1 website.' : `Agents can use only ${allowedCount} websites.`)
    : blockedCount === 0 ? 'Agents can use every website.'
    : blockedCount === 1 ? 'Agents can use every website except 1 blocked one.'
    : `Agents can use every website except ${blockedCount} blocked ones.`);

  $('endpoint').textContent = (state.endpoint || '-').replace(/^ws:\/\//, '');
  $('broker').textContent = state.serverPid ? `v${state.serverVersion || '?'} · pid ${state.serverPid}` : 'not connected';
  $('ext-version').textContent = state.extensionVersion ? `v${state.extensionVersion}` : '-';
  $('ping').textContent = fmtAgo(state.lastServerPing);
  $('commands').textContent = String(state.commandsHandled ?? 0);
  const telemetry = state.telemetry || {};
  $('telemetry').hidden = telemetry.enabled !== true;
  if (telemetry.enabled === true) {
    $('telemetry').textContent = `Usage estimate: ${fmtCompact(telemetry.calls)} calls, about ${fmtCompact(telemetry.estimatedTokens)} tokens, $${Number(telemetry.estimatedSpendUsd || 0).toFixed(4)}.`;
  }
}

let recActive = null;
let recArchiveWarning = '';

function renderRec(status) {
  recActive = status?.active || null;
  const btn = $('record');
  const label = $('record-label');
  const statusEl = $('rec-status');
  if (recActive) {
    statusEl.textContent = teach.statusText(status);
    statusEl.classList.add('recording');
    $('rec-count-row').hidden = false;
    $('rec-count').textContent = String(recActive.eventCount);
    $('rec-scope-row').hidden = false;
    $('rec-scope').textContent = String(recActive.includedTabIds?.length || 0);
    $('rec-scope-actions').hidden = false;
    label.textContent = 'Stop recording';
    btn.classList.add('danger-quiet');
    $('rec-form').hidden = true;
  } else {
    statusEl.textContent = teach.statusText(status, recArchiveWarning);
    statusEl.classList.remove('recording');
    $('rec-count-row').hidden = true;
    $('rec-scope-row').hidden = true;
    $('rec-scope-actions').hidden = true;
    label.textContent = 'Teach by recording';
    btn.classList.remove('danger-quiet');
  }
}

function refreshRec() {
  teach.status(renderRec); // the worker may be waking; a failed read is ignored
}

// Wait for the service worker's webctrl* -> browserctrl* storage-key migration
// before reading the toggles, so an upgraded popup doesn't show them as off.
function storageReady() {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    setTimeout(done, 1500);
    try {
      api.runtime.sendMessage({ type: 'BROWSERCTRL_STORAGE_READY' }, () => {
        void api.runtime.lastError;
        done();
      });
    } catch { done(); }
  });
}

function readReviewHint() {
  api.storage?.local?.get(['browserctrlReviewHint'], (result) => {
    void api.runtime.lastError;
    reviewHint = result?.browserctrlReviewHint || null;
    renderReviewRow();
  });
}

storageReady().then(() => {
  teach.readPrefs(({ shots, keys }) => {
    $('rec-shots').checked = shots;
    $('rec-keys').checked = keys;
  });
  readReviewHint();
});
$('rec-shots').addEventListener('change', (e) => teach.setShots(e.target.checked));
$('rec-keys').addEventListener('change', (e) => teach.setKeys(e.target.checked));

$('record').addEventListener('click', () => {
  if (recActive) {
    teach.stop(({ ok, result, error }) => {
      recArchiveWarning = result?.warning || '';
      if (!ok) { notify(error, 'error'); return; }
      refreshRec();
    });
  } else {
    $('rec-form').hidden = false;
    $('rec-name').focus();
  }
});
$('rec-cancel').addEventListener('click', () => { $('rec-form').hidden = true; $('record').focus(); });
$('rec-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const name = $('rec-name').value.trim();
  teach.start(name, ({ ok, error }) => {
    if (!ok) { notify(error, 'error'); return; }
    $('rec-form').hidden = true;
    $('rec-name').value = '';
    refreshRec();
  });
});

$('rec-include-active').addEventListener('click', () => {
  teach.includeActive(undefined, ({ ok, error }) => {
    if (!ok) { notify(error, 'error'); return; }
    refreshRec();
  });
});
$('rec-exclude-active').addEventListener('click', () => {
  teach.excludeActive(undefined, ({ ok, error }) => {
    if (!ok) { notify(error, 'error'); return; }
    refreshRec();
  });
});

function refresh() {
  try {
    api.runtime.sendMessage({ type: 'BROWSERCTRL_GET_STATE' }, (state) => {
      if (api.runtime.lastError) {
        // Service worker may be waking; fall back to cached storage state.
        api.storage?.local?.get(['browserctrlUi'], ({ browserctrlUi } = {}) => render(browserctrlUi));
        return;
      }
      render(state);
    });
  } catch {
    api.storage?.local?.get(['browserctrlUi'], ({ browserctrlUi } = {}) => render(browserctrlUi));
  }
}

function refreshActiveTab() {
  try {
    api.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      void api.runtime.lastError;
      activeTab = Array.isArray(tabs) ? tabs[0] || null : null;
      if (latest) renderTabRow(latest, lastMode);
    });
  } catch { activeTab = null; }
}

$('pause').addEventListener('click', () => {
  const next = !(latest?.paused === true);
  api.runtime.sendMessage({ type: 'BROWSERCTRL_SET_PAUSED', paused: next }, (state) => {
    if (!api.runtime.lastError) { render(state); $('headline').focus(); }
  });
});

$('reconnect').addEventListener('click', () => {
  $('headline').textContent = 'Connecting...';
  api.runtime.sendMessage({ type: 'BROWSERCTRL_RECONNECT' }, () => {
    void api.runtime.lastError;
    setTimeout(refresh, 400);
  });
});

$('review-row').addEventListener('click', (e) => {
  e.preventDefault();
  $('open-workflows').click();
});

$('open-options').addEventListener('click', (e) => {
  e.preventDefault();
  api.runtime.openOptionsPage();
});

// Keep one paced polling loop while the popup is open. This avoids two
// independent timers waking the MV3 worker at the same cadence.
function refreshAll() {
  refresh();
  refreshRec();
  readReviewHint();
}

refreshActiveTab();
refreshAll();
setInterval(refreshAll, 2000);
