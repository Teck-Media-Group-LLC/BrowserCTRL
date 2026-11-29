import assert from 'node:assert/strict';
import fs from 'node:fs';
const source = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
function section(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
}
const { secretGuardsAllowed, maskSecretResult } = new Function('securityConfig', section('  function contextFromUrl(', '  function isSensitiveText(') + '\nreturn { secretGuardsAllowed, maskSecretResult };')({ allowedOriginPatterns: [] });
const guard = origins => [{ name: 'login', origins }];
for (const [patterns, url, ok] of [
  [['https://github.com'], 'https://github.com/login', true],
  [['https://github.com'], 'https://github.com.evil.test', false],
  [['https://github.com'], 'http://github.com', false],
  [['*.bank.com'], 'https://login.bank.com', true],
  [['*.bank.com'], 'https://bank.com.evil.test', false],
  [['localhost:3000'], 'http://localhost:3000', true],
  [['localhost:3000'], 'http://localhost:3001', false],
  [['*'], 'https://any.test', true],
  [['*'], 'about:blank', false],
  [[], 'https://github.com', false]
]) assert.equal(secretGuardsAllowed(guard(patterns), url).ok, ok, `${patterns} on ${url}`);
assert.equal(secretGuardsAllowed(undefined, '').ok, true);
assert.equal(secretGuardsAllowed([], 'https://github.com').ok, false);
assert.equal(secretGuardsAllowed([...guard(['*']), ...guard(['https://other.test'])], 'https://github.com').ok, false);
assert.equal(secretGuardsAllowed(guard(['https://github.com']), 'https://frame.evil.test').ok, false);
const value = 'p@ss"word\\secret';
const masked = maskSecretResult({ nested: [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)] }, [{ name: 'login', value }]);
assert.deepEqual(masked, { nested: Array(3).fill('«secret:login»') });
// Integration ordering: resolved frame, ordinary origin gate, secret gate, typing.
const handle = section('  async function handleCommand(', '      case \'SCAN\':');
assert.ok(handle.indexOf('if (!allow.ok)') < handle.indexOf('const secretGuard ='));
// Enforcement reads the raw frame URL (non-enumerable href) because frame.url is redacted for refused sites.
assert.ok(handle.includes('frameTarget.isTop ? tab.url : (frameTarget.frame?.href || frameTarget.frame?.url)'));
const send = section('  function sendResult(', '  function jsonByteLength(');
assert.ok(send.indexOf('maskSecretResult') < send.indexOf('entry.result = payload'));
assert.ok(send.indexOf('maskSecretResult') < send.indexOf('recordDevUsage'));
console.log('secret-guard-logic: PASS');
