// Event retargeting regressions: a window listener sees the host as target,
// while composedPath exposes the field inside an open shadow root.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../recorder.js', import.meta.url), 'utf8');
function section(start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert(a >= 0 && b > a, `missing extraction marker: ${start}`);
  return source.slice(a, b);
}
const definitions = section('  const MAX_VALUE', '  const labelledBy')
  + section('  const secretReason', '  const send')
  + section('  const valueOf', '  const onClick')
  + section('  const onSubmit', "  window.addEventListener('click'");
const events = [];
const describe = (el) => ({ tag: el.tagName.toLowerCase(), type: el.type, ariaLabel: el.label });
const makeHandlers = new Function('armed', 'captureKeystrokes', 'describe', 'send',
  `${definitions}\nreturn { onKeydown, onSubmit };`);
const handlers = makeHandlers(true, true, describe, (event) => events.push(event));
const host = { nodeType: 1, tagName: 'DIV', getAttribute: () => null };
const field = { nodeType: 1, tagName: 'INPUT', type: 'text', value: 'toy train', label: 'Search', getAttribute: () => null };
const event = (key, original = field, extra = {}) => ({
  key, target: host, composedPath: () => [original, host], isTrusted: true, ...extra
});

handlers.onKeydown(event('x'));
assert.equal(events.length, 0, 'ordinary shadow-field typing must not become shortcut events');
handlers.onKeydown(event('Enter'));
assert.equal(events[0].target.tag, 'input');
assert.equal(events[0].target.ariaLabel, 'Search');
assert.equal(events[0].value, 'toy train');

handlers.onKeydown(event('Enter', { ...field, type: 'password', value: 'never-record-this' }));
assert.equal(events[1].value, '«redacted:password-field»');
assert(!JSON.stringify(events).includes('never-record-this'));
handlers.onKeydown(event('Enter', { ...field, getAttribute: (name) => name === 'autocomplete' ? 'one-time-code' : null }));
assert.equal(events[2].value, '«redacted:sensitive-autocomplete»');

handlers.onKeydown(event('k', field, { ctrlKey: true }));
assert.equal(events[3].combo, 'Ctrl+k', 'explicit shortcuts remain recorded');
assert.equal(events[3].target.tag, 'input');
handlers.onKeydown(event('x', { ...field, tagName: 'DIV', isContentEditable: true }));
assert.equal(events.length, 4, 'ordinary shadow contenteditable typing stays coalesced');

handlers.onKeydown({ key: 'Enter', target: field });
assert.equal(events[4].value, 'toy train', 'light-DOM fallback still works');
handlers.onSubmit(event(undefined, { ...host, tagName: 'FORM' }));
assert.equal(events[5].target.tag, 'form', 'submit descriptor uses the originating element');
const dormant = makeHandlers(false, true, describe, (e) => events.push(e));
dormant.onKeydown(event('Enter'));
assert.equal(events.length, 6, 'dormant recorder captures nothing');
console.log('recorder-logic: shadow retargeting, typing exclusion, redaction, shortcuts, and fallback passed');
