// Regression for field report 1.2 on the extension side. A numeric string
// tabId is that tab. Falling through used to capture or type into the
// foreground tab. No browser profile is required.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const start = source.indexOf('  function coercePositiveTabId');
const end = source.indexOf('  function isInjectableTab', start);
assert.ok(start >= 0 && end > start, 'tab id coercion is present');
assert.match(source, /const trackedTabId = coercePositiveTabId\(commandPayload\?\.tabId\)/);
const load = new Function(`${source.slice(start, end)}\nreturn { coercePositiveTabId, resolveTargetTab };`);
const { coercePositiveTabId, resolveTargetTab } = load();

assert.equal(coercePositiveTabId(42), 42);
assert.equal(coercePositiveTabId('42'), 42);
assert.equal(coercePositiveTabId('0'), null);
assert.equal(coercePositiveTabId('08'), null);
assert.equal(coercePositiveTabId('h:42'), null);
assert.equal(coercePositiveTabId(1.5), null);
assert.equal(coercePositiveTabId(''), null);
assert.equal(coercePositiveTabId(null), null);

const calls = [];
globalThis.chrome = {
  tabs: {
    async get(id) {
      calls.push(['get', id]);
      if (id === 99) throw new Error('no such tab');
      return { id };
    },
    async query(query) {
      calls.push(['query', query]);
      return [{ id: 1, active: true }];
    }
  }
};
try {
  calls.length = 0;
  const named = await resolveTargetTab({ tabId: '42' });
  assert.equal(named.id, 42);
  assert.deepEqual(calls, [['get', 42]]);

  calls.length = 0;
  const foreground = await resolveTargetTab({});
  assert.equal(foreground.id, 1);
  assert.equal(calls[0][0], 'query');
  assert.equal(calls[0][1].active, true);

  calls.length = 0;
  await assert.rejects(resolveTargetTab({ tabId: '99' }), error => error.code === 'TARGET_TAB_NOT_FOUND');
  assert.deepEqual(calls, [['get', 99]], 'a numeric string does not fall through to the foreground tab');
} finally {
  delete globalThis.chrome;
}

console.log('tab-id-coerce: numeric string tabIds resolve to that tab');
