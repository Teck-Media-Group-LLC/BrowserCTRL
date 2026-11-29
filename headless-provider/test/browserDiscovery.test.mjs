import assert from 'node:assert/strict';
import test from 'node:test';

import { browserCandidates, discoverBrowserExecutable } from '../src/browserDiscovery.js';

test('browser candidates cover macOS, Linux, and Windows without shell assumptions', () => {
  assert.ok(browserCandidates('darwin', {}, '/Users/test').some((value) => value.includes('Google Chrome.app')));
  assert.ok(browserCandidates('linux').includes('/usr/bin/google-chrome'));
  assert.ok(browserCandidates('win32', { PROGRAMFILES: 'C:\\Program Files' })
    .some((value) => value.endsWith('chrome.exe')));
});

test('explicit executable wins and missing overrides fail clearly', () => {
  assert.equal(discoverBrowserExecutable({
    override: '/custom/chrome', exists: (value) => value === '/custom/chrome', platform: 'linux',
  }), '/custom/chrome');
  assert.throws(() => discoverBrowserExecutable({
    override: '/missing/chrome', exists: () => false, platform: 'linux',
  }), /does not exist/);
});

test('PATH fallback is used after fixed candidates', () => {
  assert.equal(discoverBrowserExecutable({
    platform: 'linux', exists: (value) => value === '/custom/bin/chromium',
    which: (command) => command === 'chromium' ? '/custom/bin/chromium' : null,
  }), '/custom/bin/chromium');
});
