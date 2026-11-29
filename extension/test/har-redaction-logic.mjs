// Offline: extracts the HAR header/query helpers from background.js and checks that
// credentials never land in a recording (CSRF tokens, bearer/API keys, cookies).
import assert from 'node:assert/strict';
import fs from 'node:fs';
const source = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const start = source.indexOf('  const HAR_SECRET_NAME = ');
const end = source.indexOf('\n  }', source.indexOf('  function harQuery(url)')) + 4;
assert.ok(start > 0 && end > start, 'helpers present');
const { harHeaders, harQuery } = new Function(source.slice(start, end) + '\nreturn { harHeaders, harQuery };')();
const headers = Object.fromEntries(harHeaders({
  'X-CSRF-Token': 'abc123', Authorization: 'Bearer secret', Cookie: 'sid=1', 'x-api-key': 'k',
  'X-Intercom-Session': 's', 'Content-Type': 'application/json', Accept: 'application/json'
}).map(h => [h.name, h.value]));
for (const name of ['X-CSRF-Token', 'Authorization', 'Cookie', 'x-api-key', 'X-Intercom-Session']) assert.equal(headers[name], '[REDACTED]', name);
assert.equal(headers['Content-Type'], 'application/json');
assert.equal(headers.Accept, 'application/json');
const query = Object.fromEntries(harQuery('https://app.example.com/ember/x?app_id=n4&access_token=t&page=2').map(q => [q.name, q.value]));
assert.equal(query.access_token, '[REDACTED]');
assert.equal(query.app_id, 'n4');
assert.equal(query.page, '2');
console.log('har-redaction-logic: PASS');
