import assert from 'node:assert/strict';
import fs from 'node:fs';
const source = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const helpers = source.slice(source.indexOf('  function networkGlobMatches('), source.indexOf('  function resolveViewportSpec('));
const { networkGlobMatches: glob, validateNetworkRules: validate, selectNetworkRule: select, networkFulfillAllowed: allowed, resolveEnvironmentSpec: env } = new Function(helpers + '\nreturn { networkGlobMatches, validateNetworkRules, selectNetworkRule, networkFulfillAllowed, resolveEnvironmentSpec };')();
for (const [pattern, url, result] of [['*', 'https://x/a', true], ['https://x/?.js', 'https://x/a.js', true], ['https://x/?.js', 'https://x/ab.js', false], ['https://x/*', 'https://evil/https://x/a', false], ['*a\\?b', 'https://x/a?b', true], ['*a\\*b', 'https://x/aZZb', false], ['https://x/a.b', 'https://x/aXb', false]]) assert.equal(glob(pattern, url), result);
const block = { urlPattern: '*', action: 'block' };
const fulfill = { urlPattern: '*', action: 'fulfill', body: 'é', contentType: 'text/plain' };
const rules = validate([{ ...block, resourceType: 'Script' }, fulfill]);
assert.equal(select(rules, 'https://x', 'Script'), rules[0]);
assert.equal(select(rules, 'https://x', 'XHR'), rules[1]);
assert.equal(select(validate([{ ...block, urlPattern: 'https://x/*' }]), 'https://y/', 'XHR'), null);
for (const value of [[], Array(51).fill(block), [{ ...block, status: 99 }], [{ ...block, status: 600 }], [{ ...block, status: 200.5 }], [{ ...block, headers: { 'bad name': 'x' } }], [{ ...block, headers: { Good: 'x\r\ninjected' } }], [{ ...fulfill, body: 'é'.repeat(524289) }], [{ ...block, resourceType: 'nope' }]]) assert.throws(() => validate(value), { code: 'INVALID_ARGS' });
assert.equal(validate([{ ...fulfill, body: 'é'.repeat(524288), status: 599 }])[0].status, 599);
assert.equal(validate([block])[0].status, 200);
for (const scripts of [false, true]) for (const origin of [false, true]) {
  assert.equal(allowed([block], scripts, origin), true);
  assert.equal(allowed([block, fulfill], scripts, origin), scripts && origin);
}
assert.throws(() => env({}), { code: 'INVALID_ARGS' });
assert.throws(() => env({ geolocation: { latitude: 91, longitude: 0 } }), { code: 'INVALID_ARGS' });
assert.throws(() => env({ cpuThrottlingRate: 21 }), { code: 'INVALID_ARGS' });
assert.throws(() => env({ network: { latencyMs: 0, downloadKbps: -1, uploadKbps: 0 } }), { code: 'INVALID_ARGS' });
assert.equal(env({ geolocation: { latitude: 0, longitude: 0 } }).geolocation.accuracy, 50);
assert.equal(env({ network: 'none' }).network.downloadKbps, -1);

// Exercise resets and paused-request recovery without a browser.
const calls = [];
const held = new Map([[1, { network: validate([fulfill]) }]]);
const runtime = new Function('tabEmulations', 'cdpSend', 'chrome', 'securityConfig', 'destinationAllowed', 'scriptOriginAllowed', helpers + '\nreturn { applyEnvironment, handleNetworkPaused };')(held, async (id, method, args) => { calls.push({ method, args }); if (method === 'Fetch.fulfillRequest') throw Error('CDP failed'); }, { tabs: { get: async () => ({ url: 'https://x' }) } }, { allowScripts: true }, () => ({ ok: true }), () => ({ ok: true }));
await runtime.handleNetworkPaused(1, { requestId: 'r', request: { url: 'https://x' }, resourceType: 'XHR' });
assert.deepEqual(calls.map(c => c.method), ['Fetch.fulfillRequest', 'Fetch.continueRequest']);
assert.equal(calls[0].args.body, 'w6k=');
calls.length = 0;
await runtime.applyEnvironment(1, env({ geolocation: { latitude: 1, longitude: 2 }, timezoneId: 'UTC', locale: 'fr-FR', cpuThrottlingRate: 4, network: 'fast-3g' }), true);
assert.equal(calls.find(c => c.method === 'Emulation.setTimezoneOverride').args.timezoneId, '');
assert.deepEqual(calls.find(c => c.method === 'Network.setExtraHTTPHeaders').args.headers, {});
assert.equal(calls.at(-1).args.downloadThroughput, -1);
assert.ok(!calls.some(c => c.method.includes('UserAgent')));
console.log('env-network logic: PASS');

const lifecycle = source.slice(source.indexOf('  function emulationRecord('), source.indexOf('  /* -------------------------------------------------------------------------\n   * Network recording (CDP Network domain'));
const holds = new Map();
const sent = [];
const deadlines = [];
const api = new Function('tabEmulations', 'cdpAttached', 'cdpSend', 'setTimeout', 'clearTimeout', `
  function sendExtensionStatus() {}
  async function cdpDetach(id) { tabEmulations.delete(id); }
  ${helpers}
  ${lifecycle}
  return { emulationHold, emulationHeld, clearTabEmulation, extraEmulationSummaries };
`)(holds, new Map([[1, {}]]), async (id, method, args) => sent.push({ method, args }), callback => { deadlines.push(callback); return deadlines.length; }, () => {});
api.emulationHold(1, 'environment', env({ locale: 'fr-FR', cpuThrottlingRate: 3 }), 120000);
api.emulationHold(1, 'network', validate([fulfill]), 120000);
assert.equal(api.emulationHeld(1), true);
assert.ok(!JSON.stringify(api.extraEmulationSummaries('network')).includes('body'));
const cleared = await api.clearTabEmulation(1, 'lease released');
assert.deepEqual(cleared.cleared, ['environment', 'network']);
assert.equal(cleared.previous.network[0].hits, 0);
assert.ok(sent.some(c => c.method === 'Fetch.disable'));
assert.equal(api.emulationHeld(1), false);
api.emulationHold(1, 'environment', env({ cpuThrottlingRate: 3 }), 120000);
api.emulationHold(1, 'network', validate([block]), 120000);
await api.clearTabEmulation(1, 'explicit', ['network']);
assert.equal(api.emulationHeld(1), true);
assert.ok(holds.get(1).environment);
deadlines.at(-1)();
await new Promise(resolve => setImmediate(resolve));
assert.equal(api.emulationHeld(1), false);
console.log('env-network lifecycle: PASS');
