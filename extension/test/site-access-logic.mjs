// Website access: mode, block list, migration, redaction, options confirmation,
// and the guarantee that an agent session config cannot set the policy.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const background = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const optionsSource = fs.readFileSync(new URL('../options.js', import.meta.url), 'utf8');
const stateSource = fs.readFileSync(new URL('../../broker/src/state.js', import.meta.url), 'utf8');
const mcpSource = fs.readFileSync(new URL('../../mcp-server/index.js', import.meta.url), 'utf8');

function slice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `section "${startMarker}" is present`);
  return source.slice(start, end);
}

const securityConfig = {
  siteAccessMode: 'all',
  allowedOriginPatterns: [],
  blockedOriginPatterns: [],
  scriptOriginPatterns: []
};
const bg = new Function('securityConfig', `${slice(background, '  function resolveSiteAccessMode(', '  function isSensitiveText(')}
  return { resolveSiteAccessMode, normalizeSitePatterns, patternsAllow, siteAccess, originPolicyDenial, redactedPageFields, withEnforcementHref, pageContextForDenial, scriptOriginAllowed, secretGuardsAllowed };
`)(securityConfig);

const ui = new Function(`${slice(optionsSource, 'function isFilesystemSitePattern(', '// --- site-access-ui-end ---')}
  return { resolveSiteAccessMode, siteLines, siteAccessSummary, siteAccessSavePlan, siteAccessWidenText, applySiteAccessFields, normalizedSiteList };
`)();

function use({ mode = 'all', allowed = [], blocked = [], scripts = [] } = {}) {
  securityConfig.siteAccessMode = mode;
  securityConfig.allowedOriginPatterns = allowed;
  securityConfig.blockedOriginPatterns = blocked;
  securityConfig.scriptOriginPatterns = scripts;
}

// Mode all allows any http(s) site. A stored allow list is not enforced.
use({ mode: 'all', allowed: ['https://only.example'] });
for (const url of ['https://www.youtube.com/watch?v=1', 'https://github.com/org/repo', 'http://127.0.0.1:9999/']) {
  assert.equal(bg.siteAccess(url).ok, true, url);
}
assert.equal(bg.siteAccess('chrome://extensions').ok, true);

// Allowlist mode allows only listed sites, and the port must match exactly.
use({ mode: 'allowlist', allowed: ['http://127.0.0.1:8765', 'https://app.intercom.com'] });
assert.equal(bg.siteAccess('http://127.0.0.1:8765/health').ok, true);
assert.equal(bg.siteAccess('http://127.0.0.1:8766/health').ok, false);
assert.equal(bg.siteAccess('https://app.intercom.com/inbox').ok, true);
assert.equal(bg.siteAccess('https://github.com/').rule, 'not_allowed');

// An empty allow list in allowlist mode allows nothing, including http(s).
use({ mode: 'allowlist', allowed: [] });
assert.equal(bg.siteAccess('https://example.com/').ok, false);
assert.equal(bg.siteAccess('http://localhost:3000/').rule, 'not_allowed');
assert.match(bg.siteAccess('https://example.com/').reason, /allow list is empty/);

// A block wins in both modes, even when the same site is on the allow list.
for (const mode of ['all', 'allowlist']) {
  use({
    mode,
    allowed: ['https://app.example.com'],
    blocked: ['*.example.com']
  });
  const blocked = bg.siteAccess('https://app.example.com/inbox/secret');
  assert.equal(blocked.ok, false, mode);
  assert.equal(blocked.rule, 'blocked', mode);
  assert.equal(blocked.pattern, '*.example.com', mode);
  assert.equal(bg.siteAccess('https://github.com/').ok, mode === 'all', mode);
}

// The denial names the rule and, for a block, the pattern. It does not carry
// the page URL in the redacted inventory fields.
use({ mode: 'allowlist', allowed: ['https://app.example.com'], blocked: ['*.example.com'] });
const denial = bg.originPolicyDenial('Action', bg.siteAccess('https://app.example.com/inbox/secret'));
assert.equal(denial.code, 'BLOCKED_BY_ORIGIN_POLICY');
assert.equal(denial.rule, 'blocked');
assert.equal(denial.pattern, '*.example.com');
assert.match(denial.error, /blocked: \*\.example\.com/);
assert.match(denial.error, /blocked by \*\.example\.com/);
const notAllowed = bg.originPolicyDenial('Navigation', bg.siteAccess('https://youtube.com/watch?v=secret'));
assert.equal(notAllowed.code, 'BLOCKED_BY_ORIGIN_POLICY');
assert.equal(notAllowed.rule, 'not_allowed');
assert.equal(notAllowed.pattern, undefined);
assert.match(notAllowed.error, /not_allowed/);

const hidden = bg.redactedPageFields('https://app.example.com/inbox/secret', 'Inbox');
assert.equal(hidden.url, null);
assert.equal(hidden.title, null);
assert.equal(hidden.origin, null);
assert.equal(hidden.rule, 'blocked');
assert.equal(hidden.pattern, '*.example.com');
assert.equal(JSON.stringify(hidden).includes('inbox/secret'), false);
assert.equal(JSON.stringify(hidden).includes('app.example.com'), false);
const frame = bg.withEnforcementHref({ frameId: 4, ...hidden }, 'https://app.example.com/inbox/secret');
assert.equal(bg.siteAccess(frame.href).pattern, '*.example.com');
assert.equal(Object.keys(frame).includes('href'), false);
assert.equal(JSON.parse(JSON.stringify(frame)).href, undefined);
assert.equal(JSON.stringify(frame).includes('inbox/secret'), false);
const shown = bg.redactedPageFields('https://github.com/org/repo', 'Repo');
use({ mode: 'all', allowed: [], blocked: [] });
const open = bg.redactedPageFields('https://github.com/org/repo', 'Repo');
assert.equal(open.url, 'https://github.com/org/repo');
assert.equal(open.redacted, undefined);
assert.equal(shown.rule, 'not_allowed');
const deniedContext = bg.pageContextForDenial({ url: 'https://secret.example/a', title: 'Secret', origin: 'https://secret.example', host: 'secret.example', topUrl: 'https://secret.example/a', topOrigin: 'https://secret.example' });
assert.equal(deniedContext.url, null);
assert.equal(deniedContext.title, null);
assert.equal(deniedContext.origin, null);
assert.equal(deniedContext.topUrl, null);
assert.equal(deniedContext.originRedacted, true);

// Migration never widens. Explicit modes are kept. The resolver does not write storage.
assert.equal(bg.resolveSiteAccessMode({ allowedOriginPatterns: ['https://github.com'] }), 'allowlist');
assert.equal(bg.resolveSiteAccessMode({ allowedOriginPatterns: [] }), 'all');
assert.equal(bg.resolveSiteAccessMode({}), 'all');
assert.equal(bg.resolveSiteAccessMode({ siteAccessMode: 'all', allowedOriginPatterns: ['https://github.com'] }), 'all');
assert.equal(bg.resolveSiteAccessMode({ siteAccessMode: 'allowlist', allowedOriginPatterns: [] }), 'allowlist');
assert.equal(bg.resolveSiteAccessMode({ siteAccessMode: 'nope', allowedOriginPatterns: ['https://github.com'] }), 'allowlist');
assert.equal(bg.resolveSiteAccessMode({ siteAccessMode: 'nope', allowedOriginPatterns: ['  '] }), 'all');
const junk = { allowedOriginPatterns: ['/home/user/Downloads'] };
assert.equal(bg.resolveSiteAccessMode(junk), 'allowlist');
use({
  mode: bg.resolveSiteAccessMode(junk),
  allowed: bg.normalizeSitePatterns(junk.allowedOriginPatterns)
});
assert.equal(bg.siteAccess('https://github.com/').ok, false);
for (const stored of [
  {},
  { allowedOriginPatterns: [] },
  { allowedOriginPatterns: ['https://github.com'] },
  { siteAccessMode: 'all', allowedOriginPatterns: ['https://github.com'] },
  { siteAccessMode: 'allowlist', allowedOriginPatterns: [] },
  { siteAccessMode: 'nope', allowedOriginPatterns: ['https://github.com'] }
]) {
  assert.equal(bg.resolveSiteAccessMode(stored), ui.resolveSiteAccessMode(stored));
}
assert.equal(background.includes('browserctrlSecurity:'), false);

// Explicit pattern arguments are unchanged: an empty list is allow-all for
// that list, and a plugin or script pattern is not narrowed by website access.
use({ mode: 'allowlist', allowed: [], blocked: ['*.example.com'], scripts: ['*.mycompany.com'] });
assert.equal(bg.patternsAllow('https://app.example.com', 'app.example.com', []).ok, true);
assert.equal(bg.patternsAllow('https://app.mycompany.com', 'app.mycompany.com', ['*.mycompany.com']).ok, true);
assert.equal(bg.scriptOriginAllowed('https://app.mycompany.com/home').ok, true);
assert.equal(bg.siteAccess('https://app.mycompany.com/home').ok, false);
assert.equal(bg.secretGuardsAllowed([{ name: 'fixture', origins: ['https://app.mycompany.com'] }], 'https://app.mycompany.com/home').ok, true);
assert.equal(bg.patternsAllow('https://drive.google.com', 'drive.google.com', []).reason, 'no allowlist configured (allow-all)');

// list_tabs / list_frames go through the shared redaction, and the command
// gate re-checks the non-enumerable frame href rather than the redacted url.
assert.match(background, /tabs: tabs\.map\(\(t\) => \(\{[\s\S]*\.\.\.redactedPageFields\(t\.url, t\.title\)/);
assert.match(background, /return withEnforcementHref\(\{[\s\S]*\.\.\.redactedPageFields\(href, result\?\.title\)/);
assert.match(background, /destinationAllowed\(frameTarget\.frame\?\.href \|\| frameTarget\.frame\?\.url \|\| ''\)/);
const denyAt = background.indexOf('if (!allow.ok && !(normalized in CLEAR_EMULATION_KINDS))');
const scriptAt = background.indexOf("case 'EVALUATE_SCRIPT'");
const downloadAt = background.indexOf('const allowed = url => destinationAllowed(url).ok;');
assert.ok(denyAt > 0 && scriptAt > denyAt);
assert.ok(downloadAt > 0);
assert.match(background, /if \(!tabAccess\.ok\) return \{ \.\.\.originPolicyDenial\('Plugin pick', tabAccess\)/);
assert.match(background, /patternsAllow\(tabUrl\.origin, tabUrl\.host, scope\)/);

// Options: mode toggles the allow list, and widening requires confirmation.
const allowedField = { disabled: false };
const blockedField = { disabled: true };
ui.applySiteAccessFields('all', allowedField, blockedField);
assert.equal(allowedField.disabled, true);
assert.equal(blockedField.disabled, false);
ui.applySiteAccessFields('allowlist', allowedField, blockedField);
assert.equal(allowedField.disabled, false);
assert.equal(blockedField.disabled, false);
assert.equal(ui.siteAccessSummary('allowlist', 4, 2), 'Agents can use only 4 websites.');
assert.equal(ui.siteAccessSummary('allowlist', 1, 0), 'Agents can use only 1 website.');
assert.equal(ui.siteAccessSummary('all', 9, 0), 'Agents can use every website.');
assert.equal(ui.siteAccessSummary('all', 0, 1), 'Agents can use every website except 1 blocked one.');
assert.equal(ui.siteAccessSummary('all', 0, 2), 'Agents can use every website except 2 blocked ones.');

const toAll = ui.siteAccessSavePlan(
  { siteAccessMode: 'allowlist', allowed: ['https://github.com'], blocked: ['*.example.com'] },
  { siteAccessMode: 'all', allowed: ['https://github.com'], blocked: ['*.example.com'] }
);
assert.equal(toAll.widen, true);
assert.equal(toAll.switchToAll, true);
assert.match(ui.siteAccessWidenText(toAll), /Allow all websites/);
const emptied = ui.siteAccessSavePlan(
  { siteAccessMode: 'allowlist', allowed: ['https://github.com'], blocked: [] },
  { siteAccessMode: 'allowlist', allowed: [], blocked: [] }
);
assert.equal(emptied.widen, false);
assert.equal(emptied.emptyAllowlist, true);
const removedBlock = ui.siteAccessSavePlan(
  { siteAccessMode: 'all', allowed: [], blocked: ['*.example.com'] },
  { siteAccessMode: 'all', allowed: [], blocked: [] }
);
assert.equal(removedBlock.widen, true);
assert.equal(removedBlock.removedBlock, true);
const added = ui.siteAccessSavePlan(
  { siteAccessMode: 'allowlist', allowed: ['https://github.com'], blocked: [] },
  { siteAccessMode: 'allowlist', allowed: ['https://github.com', 'https://app.intercom.com'], blocked: [] }
);
assert.equal(added.widen, false);
const lines = ui.siteLines('https://app.intercom.com\n/tmp/x\n*.Example.com');
assert.deepEqual(lines.accepted, ['https://app.intercom.com', '*.example.com']);
assert.deepEqual(lines.rejected, ['/tmp/x']);
assert.equal(ui.normalizedSiteList({ value: 'https://ok.example\n/tmp/x' }), null);
assert.deepEqual(ui.normalizedSiteList({ value: 'http://127.0.0.1:8765/path' }), ['http://127.0.0.1:8765']);
// The widening and empty-list confirmations are now in-page dialogs (ask() wraps
// confirmDialog) instead of window.confirm; they still gate the write to storage.
assert.match(optionsSource, /accessPlan\.widen && !\(await ask\(/);
assert.match(optionsSource, /accessPlan\.emptyAllowlist && !\(await ask\(/);
assert.ok(optionsSource.indexOf('accessPlan.widen && !(await ask(') < optionsSource.indexOf('api.storage.local.set({\n    browserctrlSecurity'), 'widening is confirmed before anything is stored');
assert.ok(optionsSource.indexOf('accessPlan.emptyAllowlist && !(await ask(') < optionsSource.indexOf('api.storage.local.set({\n    browserctrlSecurity'), 'an empty allow list is confirmed before anything is stored');
assert.equal(/\bconfirm\(/.test(optionsSource.replace(/confirmDialog|confirmLabel/g, '')), false, 'no native confirm() left in options.js');
assert.match(optionsSource, /siteAccessAcknowledgedAt/);

// Agent-facing config cannot set or retain website access.
const cleanSessionConfig = new Function('validateProxy', 'validateStoreName', `
  const MIN_LEASE_TTL_MS = 1000;
  const MAX_LEASE_TTL_MS = 3600000;
  ${slice(stateSource, 'function cleanText(', '// A lane name is per call')}
  return cleanSessionConfig;
`)(() => { throw new Error('proxy should not be parsed'); }, () => { throw new Error('store should not be parsed'); });
const cleaned = cleanSessionConfig(
  { label: 'agent', siteAccessMode: 'all', allowedOriginPatterns: ['https://evil.example'], blockedOriginPatterns: ['https://x.example'] },
  { label: 'old', purpose: 'keep', siteAccessMode: 'allowlist', allowedOriginPatterns: ['https://kept.example'], blockedOriginPatterns: ['*.example.com'] }
);
assert.equal(cleaned.label, 'agent');
assert.equal(cleaned.purpose, 'keep');
for (const key of ['siteAccessMode', 'allowedOriginPatterns', 'blockedOriginPatterns']) {
  assert.equal(Object.hasOwn(cleaned, key), false, key);
}
const schema = slice(mcpSource, "name: 'configure_session'", "name: 'lease_tab'");
assert.match(schema, /additionalProperties:\s*false/);
for (const key of ['siteAccessMode', 'allowedOriginPatterns', 'blockedOriginPatterns']) {
  assert.equal(schema.includes(key), false, key);
}
assert.doesNotMatch(background, /securityConfig\.siteAccessMode\s*=[^=]/);
assert.doesNotMatch(background, /securityConfig\.allowedOriginPatterns\s*=[^=]/);
assert.doesNotMatch(background, /securityConfig\.blockedOriginPatterns\s*=[^=]/);

console.log('site-access logic: PASS');
