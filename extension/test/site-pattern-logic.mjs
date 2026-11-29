import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const start = source.indexOf('  function contextFromUrl(');
const end = source.indexOf('  function isSensitiveText(', start);
assert.ok(start >= 0 && end > start);
const { normalizeSitePattern, normalizeSitePatterns, patternsAllow, contextFromUrl, isFilesystemSitePattern } = new Function('securityConfig', `${source.slice(start, end)}\nreturn { normalizeSitePattern, normalizeSitePatterns, patternsAllow, contextFromUrl, isFilesystemSitePattern };`)({ allowedOriginPatterns: [] });

// A restrictive list must never widen to allow-all because its only entry
// was invalid: invalid entries stay as patterns that match nothing.
{
  const onlyInvalid = normalizeSitePatterns(['/home/user/Downloads', '  ']);
  assert.equal(onlyInvalid.length, 1);
  const { origin, host } = contextFromUrl('https://drive.google.com/');
  assert.equal(patternsAllow(origin, host, onlyInvalid).ok, false);
  assert.deepEqual(normalizeSitePatterns(['https://drive.google.com/', '~/x/*']).slice(0, 1), ['https://drive.google.com']);
  assert.equal(patternsAllow(origin, host, normalizeSitePatterns(['~/x/*'])).ok, false);
}

assert.equal(normalizeSitePattern(' https://DRIVE.google.com/folder/a?x=1#part '), 'https://drive.google.com');
assert.equal(normalizeSitePattern('*.LINEAR.APP/'), '*.linear.app');
assert.equal(normalizeSitePattern('LOCALHOST:3000/'), 'localhost:3000');
assert.equal(normalizeSitePattern('HTTPS://EXAMPLE.COM:8443/path'), 'https://example.com:8443');
for (const value of ['/home/user/Downloads', '~/Downloads', './site', '\\\\server\\share', 'C:\\Downloads']) {
  assert.equal(isFilesystemSitePattern(value), true, value);
  assert.equal(normalizeSitePattern(value), null, value);
}
for (const [url, patterns] of [
  ['https://drive.google.com/folder/a', ['https://drive.google.com/']],
  ['https://app.linear.app/issues', ['*.linear.app']],
  ['http://localhost:3000/a', ['localhost:3000']],
  ['https://example.com:8443/a', ['https://example.com:8443/path']]
]) {
  const { origin, host } = contextFromUrl(url);
  assert.equal(patternsAllow(origin, host, patterns).ok, true, `${url} matches ${patterns}`);
}
console.log('site-pattern logic: PASS');
