// Options page for BrowserCTRL settings.
// Reads/writes chrome.storage.local (browserctrlSecurity, browserctrlConnection,
// browserctrlAutomation); the background service worker hot-reloads its config on
// every storage.onChanged event and reconnects when the endpoint changes.
// Storage keys and their meaning are unchanged by the redesign. Anything that
// can come from an agent or a page (flow names, recording names) is set with
// textContent only.

const DEFAULT_SENSITIVE_PATTERNS = [
  '\\bdelete\\b',
  '\\bremove\\b',
  '\\bdrop\\b',
  '\\bdeactivate\\b',
  '\\bclose\\s+(?:account|workspace)\\b',
  '\\bsign[\\s-]?out\\b',
  '\\blog[\\s-]?out\\b',
  '\\btransfer\\b',
  '\\bwire\\b',
  '\\bsend\\s+money\\b',
  '\\bwithdraw\\b',
  '\\bpay\\s+(?:now|\\$|usd|eur|gbp)\\b',
  '\\bplace\\s+order\\b',
  '\\bconfirm\\s+(?:purchase|payment|order)\\b',
  '\\bsubmit\\s+(?:payment|order|transfer)\\b'
];

const DEFAULT_ENDPOINT = 'ws://127.0.0.1:8081';

const api = (typeof browser !== 'undefined' && browser?.storage)
  ? browser
  : (typeof chrome !== 'undefined' && chrome?.storage ? chrome : null);

const $ = (id) => document.getElementById(id);
const { node, icon, pill, button: uiButton, notify, confirmDialog } = BCUI;

const endpointEl = $('endpoint');
const pairingTokenEl = $('pairing-token');
const pausedEl = $('paused');
const showIndicatorEl = $('show-indicator');
const animateIndicatorEl = $('animate-indicator');
const originsEl = $('origins');
const blockedOriginsEl = $('blocked-origins');
const siteAccessSummaryEl = $('site-access-summary');
const siteAccessRejectedEl = $('site-access-rejected');
const siteAccessEmptyEl = $('site-access-empty');
const allowUploadsEl = $('allow-uploads');
const uploadFoldersEl = $('upload-folders');
let savedUploadsAcknowledgedAt = 0;
const allowScriptsEl = $('allow-scripts');
const scriptOriginsEl = $('script-origins');
const patternsEl = $('patterns');
const bypassWarningEl = $('bypass-warning');
const bypassAckEl = $('bypass-ack');
const flowListEl = $('flow-list');
const flowEditionEl = $('flow-edition');
const devTelemetryEnabledEl = $('dev-telemetry-enabled');
const devInputRateEl = $('dev-input-rate');
const devOutputRateEl = $('dev-output-rate');
const devUsageEl = $('dev-usage');

const BYPASS_PHRASE = 'I UNDERSTAND THE RISK';

function selectedGateMode() {
  return document.querySelector('input[name="gate-mode"]:checked')?.value || 'ask';
}

function setGateMode(mode) {
  const el = document.querySelector(`input[name="gate-mode"][value="${mode}"]`)
    || document.querySelector('input[name="gate-mode"][value="ask"]');
  el.checked = true;
  syncBypassWarning();
}

// The typed acknowledgment is required every time bypass is being ENABLED —
// switching back to a safe mode never needs it.
let savedGateMode = 'ask';
let savedAllowScripts = false;
let savedScriptsAcknowledgedAt = 0;
let savedSiteAccessMode = 'all';
let savedAllowedPatterns = [];
let savedBlockedPatterns = [];
let savedSiteAccessAcknowledgedAt = 0;

function syncBypassWarning() {
  const wantsBypass = selectedGateMode() === 'bypass';
  bypassWarningEl.hidden = !(wantsBypass && savedGateMode !== 'bypass');
  if (!wantsBypass) bypassAckEl.value = '';
}

for (const r of document.querySelectorAll('input[name="gate-mode"]')) {
  r.addEventListener('change', syncBypassWarning);
}
for (const r of document.querySelectorAll('input[name="site-access-mode"]')) {
  r.addEventListener('change', syncSiteAccessForm);
}
originsEl?.addEventListener('input', syncSiteAccessForm);
blockedOriginsEl?.addEventListener('input', syncSiteAccessForm);

function fromTextarea(el) {
  return el.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

// Keep options storage in the same canonical form the extension matches:
// pasted http(s) URLs are origin patterns, while bare hosts/wildcards remain
// host patterns. Folder paths are never meaningful site entries.
function isFilesystemSitePattern(value) {
  return typeof value === 'string' && /^(?:\/|~|\.\/|\\\\|[A-Za-z]:[\\/])/.test(value.trim());
}

function normalizeSitePattern(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (!raw || isFilesystemSitePattern(raw)) return null;
  if (/^https?:\/\//.test(raw)) {
    try {
      const url = new URL(raw);
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin.toLowerCase();
    } catch {}
  }
  return raw.replace(/\/+$/, '');
}

function normalizedSiteList(el) {
  const lines = siteLines(el.value);
  if (lines.rejected.length) return null;
  return lines.accepted;
}

// --- site-access-ui ---
// Same rule as the service worker: an absent mode with a stored list stays
// restrictive, and an empty list stays allow-all. Explicit modes are kept.
function resolveSiteAccessMode(stored) {
  if (stored && (stored.siteAccessMode === 'all' || stored.siteAccessMode === 'allowlist')) {
    return stored.siteAccessMode;
  }
  const list = stored && stored.allowedOriginPatterns;
  if (Array.isArray(list) && list.some((value) => typeof value === 'string' && value.trim())) return 'allowlist';
  return 'all';
}

function siteLines(text) {
  const raw = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const accepted = [];
  const rejected = [];
  for (const line of raw) {
    const pattern = normalizeSitePattern(line);
    if (!pattern) rejected.push(line);
    else accepted.push(pattern);
  }
  return { accepted, rejected };
}

function siteAccessSummary(mode, allowedCount, blockedCount) {
  const allowed = Math.max(0, Number(allowedCount) || 0);
  const blocked = Math.max(0, Number(blockedCount) || 0);
  if (mode === 'allowlist') {
    return allowed === 1 ? 'Agents can use only 1 website.' : `Agents can use only ${allowed} websites.`;
  }
  if (blocked === 0) return 'Agents can use every website.';
  if (blocked === 1) return 'Agents can use every website except 1 blocked one.';
  return `Agents can use every website except ${blocked} blocked ones.`;
}

function siteAccessSavePlan(saved, next) {
  const savedAllowed = Array.isArray(saved?.allowed) ? saved.allowed : [];
  const nextAllowed = Array.isArray(next?.allowed) ? next.allowed : [];
  const savedBlocked = Array.isArray(saved?.blocked) ? saved.blocked : [];
  const nextBlocked = Array.isArray(next?.blocked) ? next.blocked : [];
  const savedMode = saved?.siteAccessMode === 'allowlist' ? 'allowlist'
    : saved?.siteAccessMode === 'all' ? 'all'
    : (savedAllowed.length ? 'allowlist' : 'all');
  const nextMode = next?.siteAccessMode === 'allowlist' ? 'allowlist' : 'all';
  const switchToAll = savedMode === 'allowlist' && nextMode === 'all';
  const clearedAllowList = savedAllowed.length > 0 && nextAllowed.length === 0;
  const removedBlock = savedBlocked.some((pattern) => !nextBlocked.includes(pattern));
  const emptyAllowlist = nextMode === 'allowlist' && nextAllowed.length === 0;
  return {
    savedMode,
    nextMode,
    switchToAll,
    clearedAllowList,
    removedBlock,
    emptyAllowlist,
    widen: switchToAll || removedBlock || (clearedAllowList && nextMode === 'all' && savedMode === 'allowlist')
  };
}

function siteAccessWidenText(plan) {
  const parts = [];
  if (plan.switchToAll) parts.push('Allow all websites lets agents use every website except the blocked ones.');
  if (plan.clearedAllowList && plan.nextMode === 'all') parts.push('Clearing the allow list removes that restriction once Allow all websites is selected.');
  if (plan.removedBlock) parts.push('A website removed from the blocked list becomes usable again.');
  return parts.join(' ');
}

function applySiteAccessFields(mode, allowedField, blockedField) {
  if (allowedField) allowedField.disabled = mode !== 'allowlist';
  if (blockedField) blockedField.disabled = false;
}
// --- site-access-ui-end ---

function selectedSiteAccessMode() {
  return document.querySelector('input[name="site-access-mode"]:checked')?.value === 'allowlist' ? 'allowlist' : 'all';
}

function setSiteAccessMode(mode) {
  const value = mode === 'allowlist' ? 'allowlist' : 'all';
  const el = document.querySelector(`input[name="site-access-mode"][value="${value}"]`);
  if (el) el.checked = true;
  syncSiteAccessForm();
}

// ---- Website lists as chips. The hidden textarea stays the source of truth, so
// storage keeps the same newline text that normalizedSiteList() and save() read. ----
function siteListEditor({ textarea, chips, input, addButton, errorEl, label }) {
  const rawLines = () => textarea.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const write = (lines) => { textarea.value = lines.join('\n'); textarea.dispatchEvent(new Event('input', { bubbles: true })); };
  function render() {
    chips.replaceChildren();
    const lines = rawLines();
    if (!lines.length) chips.append(node('span', label.empty, 'muted t-small'));
    lines.forEach((line, index) => {
      const bad = !normalizeSitePattern(line);
      const chip = node('span', '', 'chip' + (bad ? ' bad' : ''));
      chip.setAttribute('role', 'listitem');
      chip.append(document.createTextNode(line));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Remove ' + line);
      remove.append(icon('x', 'sm'));
      remove.addEventListener('click', () => {
        const next = rawLines();
        next.splice(index, 1);
        write(next);
        input.focus();
      });
      chip.append(remove);
      chips.append(chip);
    });
  }
  function add() {
    const value = input.value.trim();
    errorEl.textContent = '';
    if (!value) { errorEl.textContent = "Type a website first. For example: github.com"; input.focus(); return; }
    if (isFilesystemSitePattern(value)) { errorEl.textContent = "That looks like a folder, not a website. Try github.com"; input.focus(); return; }
    const pattern = normalizeSitePattern(value);
    if (!pattern || /\s/.test(pattern) || !/^(?:https?:\/\/)?(?:\*\.)?[a-z0-9._:\[\]-]+$/i.test(pattern)) { errorEl.textContent = "That doesn't look like a website. Try github.com"; input.focus(); return; }
    const lines = rawLines();
    if (!lines.includes(pattern)) write([...lines, pattern]);
    input.value = '';
    input.focus();
  }
  addButton.addEventListener('click', add);
  input.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); add(); } });
  input.addEventListener('input', () => { errorEl.textContent = ''; });
  textarea.addEventListener('input', render);
  return { render, setDisabled(disabled) { input.disabled = disabled; addButton.disabled = disabled; } };
}
const allowedEditor = siteListEditor({ textarea: originsEl, chips: $('origins-chips'), input: $('origins-add'), addButton: $('origins-add-btn'), errorEl: $('origins-error'), label: { empty: 'No websites yet.' } });
const blockedEditor = siteListEditor({ textarea: blockedOriginsEl, chips: $('blocked-chips'), input: $('blocked-add'), addButton: $('blocked-add-btn'), errorEl: $('blocked-error'), label: { empty: 'Nothing blocked.' } });

function syncSiteAccessForm() {
  if (!originsEl || !blockedOriginsEl) return;
  const mode = selectedSiteAccessMode();
  applySiteAccessFields(mode, originsEl, blockedOriginsEl);
  allowedEditor.setDisabled(mode !== 'allowlist');
  allowedEditor.render();
  blockedEditor.render();
  const allowed = siteLines(originsEl.value);
  const blocked = siteLines(blockedOriginsEl.value);
  if (siteAccessSummaryEl) siteAccessSummaryEl.textContent = siteAccessSummary(mode, allowed.accepted.length, blocked.accepted.length);
  const rejected = [...allowed.rejected, ...blocked.rejected];
  if (siteAccessRejectedEl) siteAccessRejectedEl.textContent = rejected.length ? `These lines are not websites and will not be saved: ${rejected.join(', ')}. Remove them.` : '';
  if (siteAccessEmptyEl) siteAccessEmptyEl.hidden = !(mode === 'allowlist' && allowed.accepted.length === 0);
  syncDirty();
}

// Results go to the status region at the top of the page, which stays until dismissed
// when it is an error. (The old fading "Saved" flash was easy to miss and not announced.)
function flash(message, isError = false) {
  notify(message, isError ? 'error' : 'ok');
}

// ask(): the confirmation dialog for settings. Resolves true only on the confirm button.
function ask(options) { return confirmDialog(options); }

function renderDevUsage(usage = {}, enabled = false) {
  if (!enabled) { devUsageEl.textContent = 'Estimates are off'; return; }
  const tokens = Number(usage.estimatedInputTokens || 0) + Number(usage.estimatedOutputTokens || 0);
  const spend = Number(usage.estimatedSpendUsd || 0);
  devUsageEl.textContent = `${Number(usage.calls || 0).toLocaleString()} calls · about ${tokens.toLocaleString()} tokens · $${spend.toFixed(4)} estimated`;
}

// ---- Unsaved-changes tracking: one snapshot of every field in the main form. ----
let baseline = '';
function formState() {
  return JSON.stringify({
    endpoint: endpointEl.value, pairing: pairingTokenEl.value, paused: pausedEl.checked,
    indicator: showIndicatorEl.checked, animate: animateIndicatorEl.checked,
    siteMode: selectedSiteAccessMode(), allowed: originsEl.value, blocked: blockedOriginsEl.value,
    uploads: allowUploadsEl.checked, folders: uploadFoldersEl.value,
    scripts: allowScriptsEl.checked, scriptSites: scriptOriginsEl.value,
    gate: selectedGateMode(), patterns: patternsEl.value,
    telemetry: devTelemetryEnabledEl.checked, inRate: devInputRateEl.value, outRate: devOutputRateEl.value
  });
}
function syncDirty() {
  const bar = $('unsaved-bar');
  if (!bar) return;
  bar.hidden = formState() === baseline;
}
function markClean() { baseline = formState(); syncDirty(); }
function syncPermissionFields() {
  scriptOriginsEl.disabled = !allowScriptsEl.checked;
  $('script-empty').hidden = !(allowScriptsEl.checked && !scriptOriginsEl.value.trim());
}

function loadInto({ security = {}, connection = {}, automation = {}, ux = {}, developer = {}, usage = {} }, { clean = true } = {}) {
  endpointEl.value = connection.endpoint || DEFAULT_ENDPOINT;
  pairingTokenEl.value = connection.pairingToken || '';
  pausedEl.checked = automation.paused === true;
  showIndicatorEl.checked = ux.showIndicator !== false;
  animateIndicatorEl.checked = ux.animateIndicator === true;
  originsEl.value = (security.allowedOriginPatterns || []).join('\n');
  blockedOriginsEl.value = (security.blockedOriginPatterns || []).join('\n');
  savedAllowedPatterns = siteLines((security.allowedOriginPatterns || []).join('\n')).accepted;
  savedBlockedPatterns = siteLines((security.blockedOriginPatterns || []).join('\n')).accepted;
  savedSiteAccessMode = resolveSiteAccessMode(security);
  savedSiteAccessAcknowledgedAt = Number(security.siteAccessAcknowledgedAt) || 0;
  setSiteAccessMode(savedSiteAccessMode);
  savedAllowScripts = security.allowScripts === true && (Number(security.scriptsAcknowledgedAt) || 0) > 0;
  savedScriptsAcknowledgedAt = savedAllowScripts ? Number(security.scriptsAcknowledgedAt) : 0;
  savedUploadsAcknowledgedAt = security.allowUploads === true ? Number(security.uploadsAcknowledgedAt) || 0 : 0;
  allowUploadsEl.checked = savedUploadsAcknowledgedAt > 0;
  uploadFoldersEl.value = (security.uploadFolders || []).join('\n');
  allowScriptsEl.checked = savedAllowScripts;
  scriptOriginsEl.value = (security.scriptOriginPatterns || []).join('\n');
  syncPermissionFields();
  const mode = ['ask', 'ask-once', 'bypass'].includes(security.gateMode)
    ? security.gateMode
    : (security.blockSensitiveActions === false ? 'bypass' : 'ask');
  savedGateMode = mode;
  setGateMode(mode);
  patternsEl.value = (security.sensitivePatterns?.length ? security.sensitivePatterns : DEFAULT_SENSITIVE_PATTERNS).join('\n');
  devTelemetryEnabledEl.checked = developer.enabled === true;
  devInputRateEl.value = String(Math.max(0, Number(developer.inputUsdPerMillion) || 0));
  devOutputRateEl.value = String(Math.max(0, Number(developer.outputUsdPerMillion) || 0));
  renderDevUsage(usage, developer.enabled === true);
  if (clean) markClean(); else syncDirty();
}

// The service worker migrates the pre-rename webctrl* storage keys to their
// browserctrl* names on startup. Ask it to finish before we read, otherwise a
// freshly-upgraded options page can render empty fields and a subsequent Save
// would write those blanks over the user's real settings.
function storageReady() {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    // The SW may be asleep or mid-install; never block the UI on it.
    setTimeout(done, 1500);
    try {
      api.runtime.sendMessage({ type: 'BROWSERCTRL_STORAGE_READY' }, () => {
        void api.runtime.lastError;
        done();
      });
    } catch { done(); }
  });
}

async function load() {
  await storageReady();
  api.storage.local.get(
    ['browserctrlSecurity', 'browserctrlConnection', 'browserctrlAutomation', 'browserctrlUx', 'browserctrlDevTelemetry', 'browserctrlDevUsage'],
    ({ browserctrlSecurity, browserctrlConnection, browserctrlAutomation, browserctrlUx, browserctrlDevTelemetry, browserctrlDevUsage }) => {
      loadInto({
        security: browserctrlSecurity || {},
        connection: browserctrlConnection || {},
        automation: browserctrlAutomation || {},
        ux: browserctrlUx || {},
        developer: browserctrlDevTelemetry || {},
        usage: browserctrlDevUsage || {}
      });
    }
  );
}

function fieldError(id, message) {
  const el = $(id);
  if (el) el.textContent = message;
}

async function save() {
  for (const id of ['endpoint-error', 'upload-error', 'patterns-error']) fieldError(id, '');
  const endpoint = endpointEl.value.trim() || DEFAULT_ENDPOINT;
  if (!/^wss?:\/\/.+/i.test(endpoint)) {
    endpointEl.closest('details').open = true;
    fieldError('endpoint-error', 'The address must start with ws:// or wss://');
    endpointEl.focus();
    flash('The agent app address must start with ws:// or wss://', true);
    return;
  }

  const allowedOriginPatterns = normalizedSiteList(originsEl);
  const blockedOriginPatterns = normalizedSiteList(blockedOriginsEl);
  const scriptOriginPatterns = normalizedSiteList(scriptOriginsEl);
  if (!allowedOriginPatterns || !blockedOriginPatterns || !scriptOriginPatterns) {
    const rejected = [
      ...siteLines(originsEl.value).rejected.map((line) => `allowed: ${line}`),
      ...siteLines(blockedOriginsEl.value).rejected.map((line) => `never allow: ${line}`),
      ...siteLines(scriptOriginsEl.value).rejected.map((line) => `run code: ${line}`)
    ];
    if (siteAccessRejectedEl) siteAccessRejectedEl.textContent = rejected.length ? `These lines are not websites and will not be saved: ${rejected.join(', ')}. Remove them.` : '';
    flash(`These lines are not websites: ${rejected.join(', ')}`, true);
    return;
  }
  // Reflect the durable canonical form immediately rather than waiting for a
  // reload after Save.
  originsEl.value = allowedOriginPatterns.join('\n');
  blockedOriginsEl.value = blockedOriginPatterns.join('\n');
  scriptOriginsEl.value = scriptOriginPatterns.join('\n');
  const siteAccessMode = selectedSiteAccessMode();
  const accessPlan = siteAccessSavePlan(
    { siteAccessMode: savedSiteAccessMode, allowed: savedAllowedPatterns, blocked: savedBlockedPatterns },
    { siteAccessMode, allowed: allowedOriginPatterns, blocked: blockedOriginPatterns }
  );
  syncSiteAccessForm();
  let sensitivePatterns = fromTextarea(patternsEl);

  for (const raw of sensitivePatterns) {
    try { new RegExp(raw); }
    catch {
      patternsEl.closest('details').open = true;
      fieldError('patterns-error', `This is not a valid pattern: ${raw}`);
      patternsEl.focus();
      flash(`Invalid pattern: ${raw}`, true);
      return;
    }
  }

  if (!sensitivePatterns.length) sensitivePatterns = DEFAULT_SENSITIVE_PATTERNS;

  const gateMode = selectedGateMode();
  if (gateMode === 'bypass' && savedGateMode !== 'bypass') {
    if (bypassAckEl.value.trim() !== BYPASS_PHRASE) {
      flash(`To turn the risky-button check off, type exactly: ${BYPASS_PHRASE}`, true);
      bypassAckEl.focus();
      return;
    }
  }

  const allowScripts = allowScriptsEl.checked;
  if (allowScripts && !savedAllowScripts
    && !(await ask({
      title: 'Allow agents to run code on pages?',
      body: ['With this on, an agent can read and change anything on the selected websites, including private account data, without the risky-button questions. Name the websites so it stays limited. You can turn this off at any time.',
        scriptOriginPatterns.length ? 'Websites chosen: ' + scriptOriginPatterns.join(', ') : 'No websites are chosen, so this applies to every website that Website access allows.'],
      confirmLabel: 'Turn on running code', safeLabel: 'Leave it off', tone: 'caution'
    }))) {
    allowScriptsEl.checked = false;
    syncPermissionFields();
    syncDirty();
    return;
  }
  const allowUploads = allowUploadsEl.checked;
  const uploadFolders = uploadFoldersEl.value.split('\n').map(s => s.trim()).filter(Boolean);
  if (uploadFolders.some(p => !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(p))) {
    fieldError('upload-error', 'Use full folder paths, like /home/you/agent-uploads');
    uploadFoldersEl.focus();
    flash('Upload folders must be full paths.', true);
    return;
  }
  if (allowUploads && !savedUploadsAcknowledgedAt && !(await ask({
    title: 'Let agents upload files from your computer?',
    body: ['Any file inside these folders can be uploaded to any website that Website access allows.', uploadFolders.length ? 'Folders: ' + uploadFolders.join(', ') : 'No folders are set, so nothing can be uploaded yet.'],
    confirmLabel: 'Turn on uploads', safeLabel: 'Leave it off', tone: 'caution'
  }))) { allowUploadsEl.checked = false; syncDirty(); return; }
  if (accessPlan.widen && !(await ask({
    title: 'Allow agents to reach more websites?',
    body: [siteAccessWidenText(accessPlan), 'Only continue if you mean to widen website access.' + (blockedOriginPatterns.length ? ' Websites under Never allow stay blocked (' + blockedOriginPatterns.length + ').' : '')],
    confirmLabel: 'Allow more websites', safeLabel: 'Keep access as it is', tone: 'caution'
  }))) {
    flash('Save cancelled. Website access was not widened.', true);
    return;
  }
  if (accessPlan.emptyAllowlist && !(await ask({
    title: 'Block every website?',
    body: ['The list of allowed websites is empty. Agents will be blocked from every website until you add some.'],
    confirmLabel: 'Save anyway', safeLabel: 'Go back and add websites', tone: 'caution'
  }))) {
    flash('Save cancelled. Add at least one allowed website, or choose Allow all websites.', true);
    return;
  }
  const now = Date.now();
  api.storage.local.set({
    browserctrlSecurity: {
      siteAccessMode,
      allowedOriginPatterns,
      blockedOriginPatterns,
      ...(accessPlan.widen ? { siteAccessAcknowledgedAt: now } : (savedSiteAccessAcknowledgedAt ? { siteAccessAcknowledgedAt: savedSiteAccessAcknowledgedAt } : {})),
      gateMode,
      ...(gateMode === 'bypass' ? { bypassAcknowledgedAt: now } : {}),
      sensitivePatterns,
      allowUploads, uploadFolders,
      ...(allowUploads ? { uploadsAcknowledgedAt: savedUploadsAcknowledgedAt || now } : {}),
      allowScripts,
      ...(allowScripts ? { scriptsAcknowledgedAt: savedAllowScripts ? savedScriptsAcknowledgedAt : now } : {}),
      scriptOriginPatterns,
      updatedAt: now
    },
    browserctrlConnection: {
      endpoint,
      pairingToken: pairingTokenEl.value.trim(),
      updatedAt: now
    },
    browserctrlAutomation: {
      paused: pausedEl.checked,
      updatedAt: now
    },
    browserctrlUx: {
      showIndicator: showIndicatorEl.checked,
      animateIndicator: animateIndicatorEl.checked,
      updatedAt: now
    },
    browserctrlDevTelemetry: {
      enabled: devTelemetryEnabledEl.checked,
      inputUsdPerMillion: Math.max(0, Number(devInputRateEl.value) || 0),
      outputUsdPerMillion: Math.max(0, Number(devOutputRateEl.value) || 0),
      updatedAt: now
    }
  }, () => {
    savedGateMode = gateMode;
    savedSiteAccessMode = siteAccessMode;
    savedAllowedPatterns = allowedOriginPatterns;
    savedBlockedPatterns = blockedOriginPatterns;
    if (accessPlan.widen) savedSiteAccessAcknowledgedAt = now;
    if (allowScripts && !savedAllowScripts) savedScriptsAcknowledgedAt = now;
    savedUploadsAcknowledgedAt = allowUploads ? savedUploadsAcknowledgedAt || now : 0;
    savedAllowScripts = allowScripts;
    syncBypassWarning();
    markClean();
    flash('Saved. Changes apply right away.');
  });
}

function resetDefaults() {
  loadInto({
    security: {
      siteAccessMode: 'all',
      allowedOriginPatterns: [],
      blockedOriginPatterns: [],
      gateMode: 'ask',
      sensitivePatterns: DEFAULT_SENSITIVE_PATTERNS,
      allowUploads: false, uploadFolders: [],
      allowScripts: false,
      scriptOriginPatterns: []
    },
    connection: { endpoint: DEFAULT_ENDPOINT },
    automation: { paused: false },
    ux: { showIndicator: true },
    developer: { enabled: false, inputUsdPerMillion: 0, outputUsdPerMillion: 0 }
  }, { clean: false });
}

function flowAdmin(op, args = {}) {
  return new Promise((resolve) => {
    api.runtime.sendMessage({ type: 'BROWSERCTRL_FLOW_ADMIN', op, ...args }, (response) => {
      if (api.runtime.lastError) resolve({ success: false, error: api.runtime.lastError.message });
      else resolve(response || { success: false, error: 'Your agent app did not answer.' });
    });
  });
}

function emptyLine(text) { return node('p', text, 'muted'); }
function plainButton(text, className, onClick) {
  const button = node('button', text, 'btn sm' + (className ? ' ' + className : ''));
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

async function loadFlowRevisions(name, host) {
  const result = await flowAdmin('revisions', { name });
  if (!result.success) { flash(result.error || 'Could not load older versions', true); return; }
  host.replaceChildren();
  for (const revision of result.revisions || []) {
    const row = node('div', '', 'revision-row');
    row.append(node('span', `${revision.current ? 'Current' : revision.reason} · ${new Date(revision.savedAt).toLocaleString()}`));
    if (!revision.current) {
      row.append(plainButton('Restore', '', async () => {
        const confirmed = await ask({ title: `Restore this version of ${name}?`, iconName: 'info', tone: 'primary', body: ['The current version is archived first, so nothing is lost.'], confirmLabel: 'Restore', safeLabel: 'Keep the current version' });
        if (!confirmed) return;
        const restored = await flowAdmin('restore', { name, revisionId: revision.revisionId, confirmSensitive: true });
        flash(restored.success ? 'Version restored' : (restored.error || 'Restore failed'), !restored.success);
        if (restored.success) loadFlows();
      }));
    }
    host.append(row);
  }
  if (!host.childNodes.length) host.append(emptyLine('No older versions yet.'));
}

async function loadFlows() {
  flowListEl.replaceChildren(emptyLine('Loading saved workflows...'));
  const result = await flowAdmin('list');
  if (!result.success) {
    flowEditionEl.textContent = 'Your agent app is not reachable';
    flowListEl.replaceChildren(emptyLine(result.error || 'Could not read saved workflows.'));
    return;
  }
  flowEditionEl.textContent = `${result.edition || 'unknown'} · ${result.count || 0} active · ${result.archivedCount || 0} archived`;
  const flows = [...(result.flows || []), ...(result.archivedFlows || [])];
  flowListEl.replaceChildren();
  for (const flow of flows) {
    const row = node('div', '', 'flow-row');
    const head = node('div', '', 'row top wrap');
    const label = node('div', '', 'grow');
    label.append(node('div', flow.name, 'flow-name'), node('div', `${flow.archivedOnly ? 'Archived · ' : ''}${flow.description || 'No description'} · ${flow.steps || 0} steps`, 'flow-meta'));
    const actions = node('div', '', 'row wrap');
    const revisions = node('div', '', 'revision-list');
    revisions.hidden = true;
    actions.append(plainButton('History', '', () => {
      revisions.hidden = !revisions.hidden;
      if (!revisions.hidden) loadFlowRevisions(flow.name, revisions);
    }));
    if (flow.archivedOnly) {
      actions.append(plainButton('Trash history', 'danger-quiet', async () => {
        const confirmed = await ask({ title: `Move the history of ${flow.name} to trash?`, body: ['All archived history for this workflow moves to recoverable trash and disappears from the workflow library.'], confirmLabel: 'Move to trash', safeLabel: 'Keep it' });
        if (!confirmed) return;
        const trashed = await flowAdmin('trash-history', { name: flow.name, confirmSensitive: true });
        flash(trashed.success ? 'Archived history moved to recoverable trash' : trashed.error, !trashed.success);
        if (trashed.success) loadFlows();
      }));
    } else {
      actions.append(plainButton('Delete', 'danger-quiet', async () => {
        const confirmed = await ask({ title: `Delete ${flow.name}?`, body: ['It is removed from your saved workflows. A recoverable older version is kept.'], confirmLabel: 'Delete', safeLabel: 'Keep it' });
        if (!confirmed) return;
        const deleted = await flowAdmin('delete', { name: flow.name, confirmSensitive: true });
        flash(deleted.success ? 'Workflow deleted; an older version is kept' : (deleted.error || 'Delete failed'), !deleted.success);
        if (deleted.success) loadFlows();
      }));
    }
    head.append(label, actions);
    row.append(head, revisions);
    flowListEl.append(row);
  }
  if (!flows.length) flowListEl.append(emptyLine('No saved workflows yet.'));
}

async function loadStorage() {
  const result = await flowAdmin('storage', { operation: 'status' });
  if (!result.success) { $('storage-state').textContent = result.error; return; }
  for (const key of ['recordings', 'flows', 'automations', 'plugins']) $(`storage-${key}`).value = result.configured?.[key] || '';
  $('storage-state').textContent = result.restartRequired
    ? `Restart your agent app to apply. Currently using: ${JSON.stringify(result.effective)}`
    : 'These folders are in use. Existing files are not moved when folders change.';
  const archives = await flowAdmin('storage', { operation: 'list-recordings' });
  $('recording-archives').replaceChildren();
  if (!archives.success) { $('recording-archives').append(emptyLine(archives.error || 'Could not list recordings.')); return; }
  for (const record of archives.recordings || []) {
    const row = node('div', '', 'flow-row');
    row.append(node('div', `${record.name || record.id} · ${record.events} events`));
    const actions = node('div', '', 'row wrap');
    actions.append(plainButton('Export', '', async () => {
      const value = await flowAdmin('storage', { operation: 'get-recording', recordingId: record.id });
      if (!value.success) { flash(value.error, true); return; }
      const url = URL.createObjectURL(new Blob([JSON.stringify(value.recording, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a'); a.href = url; a.download = `${record.id}.recording.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    }));
    actions.append(plainButton('Trash archive', 'danger-quiet', async () => {
      const confirmed = await ask({ title: `Move the archive ${record.name || record.id} to trash?`, body: ['It moves to recoverable trash. Copies kept in this browser stay.'], confirmLabel: 'Move to trash', safeLabel: 'Keep it' });
      if (!confirmed) return;
      const value = await flowAdmin('storage', { operation: 'trash-recording', recordingId: record.id, confirmSensitive: true });
      flash(value.success ? `Moved to ${value.recoverablePath}` : value.error, !value.success);
      if (value.success) loadStorage();
    }));
    row.append(actions);
    $('recording-archives').append(row);
  }
  if (!archives.recordings?.length) $('recording-archives').append(emptyLine('No archived recordings.'));
  api.runtime.sendMessage({ type: 'BROWSERCTRL_REC_STATUS' }, (status) => {
    $('local-recordings').replaceChildren();
    for (const record of status?.recordings || []) if (record.stoppedAt) {
      const row = node('div', '', 'flow-row');
      row.append(node('div', record.name || record.recordingId));
      const actions = node('div', '', 'row wrap');
      const archive = plainButton('Archive to folder', '', async () => {
        archive.disabled = true;
        const value = await flowAdmin('archive-local-recording', { recordingId: record.recordingId });
        flash(value.success ? 'Recording archived' : value.error, !value.success);
        archive.disabled = false;
        if (value.success) loadStorage();
      });
      const remove = plainButton('Remove cached copy', 'danger-quiet', async () => {
        const confirmed = await ask({ title: `Remove the copy of ${record.name || record.recordingId} from this browser?`, body: ['It is archived to your folder first, and that archive stays.'], confirmLabel: 'Archive, then remove', safeLabel: 'Keep it' });
        if (!confirmed) return;
        const value = await flowAdmin('remove-recording-cache', { recordingId: record.recordingId, confirmSensitive: true });
        flash(value.success ? 'Copy in this browser removed; the folder archive stays' : value.error, !value.success);
        if (value.success) loadStorage();
      });
      actions.append(archive, remove);
      row.append(actions);
      $('local-recordings').append(row);
    }
    if (!$('local-recordings').childNodes.length) $('local-recordings').append(emptyLine('No completed recordings in this browser.'));
  });
}

// ---- Tab groups (moved here from the popup; the permission prompt needs this click) ----
function tabGroupsText(group = {}) {
  return group.permission === 'granted'
    ? (group.state === 'active'
      ? `${group.groupedTabs || 0} agent tab${group.groupedTabs === 1 ? '' : 's'} in ${group.groupCount || 0} BrowserCTRL group${group.groupCount === 1 ? '' : 's'}.`
      : group.state === 'waiting_for_ownership' ? 'Permission is on. Waiting for the next tab an agent takes.'
        : group.state === 'cleanup_pending' ? 'Tidying up groups. Badges and labels stay on.'
          : 'Permission is on. Newly used, unpinned agent tabs can be grouped.')
    : group.permission === 'unavailable' ? 'This browser does not offer tab groups; badges and labels stay on.'
      : group.permission === 'denied' ? 'Permission was not granted; badges and labels stay on.'
        : 'Badges and labels are on; grouping tabs needs an optional browser permission.';
}
function refreshTabGroups() {
  try {
    api.runtime.sendMessage({ type: 'BROWSERCTRL_GET_STATE' }, (state) => {
      void api.runtime.lastError;
      if (state && typeof state === 'object') $('tab-groups-status').textContent = tabGroupsText(state.tabGroups || {});
    });
  } catch { /* the default text stays */ }
}

// ---- Wire-up ----
function wire() {
  load();
  loadFlows();
  loadStorage();
  refreshTabGroups();
  $('refresh-storage').addEventListener('click', loadStorage);
  $('save-storage').addEventListener('click', async () => {
    const paths = Object.fromEntries(['recordings', 'flows', 'automations', 'plugins'].map((key) => [key, $(`storage-${key}`).value.trim()]));
    const list = node('ul', '', 'stack-s');
    for (const [key, value] of Object.entries(paths)) list.append(node('li', `${{ recordings: 'Recordings', flows: 'Saved workflows', automations: 'Automations', plugins: 'Site plugins' }[key]}: ${value || '(not set)'}`, 'mono'));
    const confirmed = await ask({ title: 'Use these folders?', iconName: 'info', tone: 'primary', body: ['They apply after you restart your agent app. Existing files stay in their original folders.'], extra: list, confirmLabel: 'Use these folders', safeLabel: 'Not yet' });
    if (!confirmed) return;
    const value = await flowAdmin('storage', { operation: 'configure', paths, confirmSensitive: true });
    flash(value.success ? 'Folders saved. Restart your agent app to apply them.' : value.error, !value.success);
    if (value.success) loadStorage();
  });
  $('save').addEventListener('click', () => { save().catch((error) => flash(error?.message || 'Could not save.', true)); });
  $('discard').addEventListener('click', () => { load(); notify('Changes discarded.', 'info'); });
  $('reset').addEventListener('click', async () => {
    const confirmed = await ask({ title: 'Reset all settings to the defaults?', body: ['This fills the form with the defaults. Nothing is saved until you press Save changes.'], confirmLabel: 'Reset the form', safeLabel: 'Keep my settings' });
    if (confirmed) { resetDefaults(); notify('The form now shows the defaults. Press Save changes to keep them.', 'info'); }
  });
  $('patterns-defaults').addEventListener('click', () => { patternsEl.value = DEFAULT_SENSITIVE_PATTERNS.join('\n'); syncDirty(); });
  $('refresh-flows').addEventListener('click', loadFlows);
  $('reset-dev-usage').addEventListener('click', () => {
    api.runtime.sendMessage({ type: 'BROWSERCTRL_RESET_DEV_USAGE' }, (response) => {
      if (api.runtime.lastError || !response?.ok) { flash('Could not reset the counts', true); return; }
      renderDevUsage(response.usage, devTelemetryEnabledEl.checked);
      flash('Counts reset');
    });
  });
  $('enable-tab-groups').addEventListener('click', () => {
    if (!api.permissions?.request) { $('tab-groups-status').textContent = tabGroupsText({ permission: 'unavailable' }); return; }
    // Browser permission prompts must come from this click. Agent commands only
    // express a preference in session metadata and cannot cause a prompt.
    api.permissions.request({ permissions: ['tabGroups'] }, (granted) => {
      void api.runtime.lastError;
      api.runtime.sendMessage({ type: 'BROWSERCTRL_TAB_GROUPS_PERMISSION_CHANGED', granted: granted === true }, () => void api.runtime.lastError);
      $('tab-groups-status').textContent = tabGroupsText({ permission: granted ? 'granted' : 'denied' });
    });
  });
  // Turning the extra permissions on never saves by itself.
  allowScriptsEl.addEventListener('change', () => {
    syncPermissionFields();
    if (allowScriptsEl.checked) scriptOriginsEl.focus();
  });
  scriptOriginsEl.addEventListener('input', syncPermissionFields);
  allowUploadsEl.addEventListener('change', () => {
    fieldError('upload-error', '');
    if (allowUploadsEl.checked && !uploadFoldersEl.value.trim()) {
      allowUploadsEl.checked = false;
      fieldError('upload-error', 'Add a folder first. Uploads stay off until at least one folder is set.');
      uploadFoldersEl.focus();
    }
  });
  // Dirty tracking for every field in the form.
  for (const event of ['input', 'change']) document.addEventListener(event, (e) => { if (e.target?.closest?.('main')) syncDirty(); });
}

if (api) {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();
} else {
  document.addEventListener('DOMContentLoaded', () => {
    resetDefaults();
    flowEditionEl.textContent = 'standalone · 1 active flow';
    flowListEl.replaceChildren(node('div', 'close-viewer-refund · Preview flow · 6 steps', 'flow-row'));
    markClean();
  });
}
