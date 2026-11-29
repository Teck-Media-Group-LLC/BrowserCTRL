// Source scan only. Importing mcp-server/index.js starts the broker.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const client = fs.readFileSync(new URL('../src/brokerClient.js', import.meta.url), 'utf8');
const plugins = fs.readFileSync(new URL('../src/sitePluginTools.js', import.meta.url), 'utf8');

function toolBody(name) {
  const start = index.indexOf(`name: '${name}'`);
  assert.ok(start >= 0, name);
  const next = index.indexOf("\n    name: '", start + 10);
  return index.slice(start, next === -1 ? start + 2500 : next);
}

test('shared tab targeting accepts a lane and the server is 2.56.1', () => {
  assert.match(index, /const SERVER_VERSION = '2\.56\.1'/);
  assert.match(index, /const TAB_TARGETING = \{[\s\S]*?lane: \{[\s\S]*?pattern: '\^\[A-Za-z0-9 _\.-]\{1,64\}\$'/);
  assert.match(index, /stable lane/);
  assert.match(toolBody('press_key'), /\.\.\.TAB_TARGETING\.properties/);
  assert.match(toolBody('capture_at_viewport'), /\.\.\.TAB_TARGETING\.properties/);
  assert.match(toolBody('evaluate_script'), /\.\.\.TAB_TARGETING\.properties/);
  assert.match(index, /name: 'use_tab'/);
  assert.match(index, /name: 'list_lanes'/);
  assert.match(index, /broker\.leaseTab\(args\.tabId, args\.ttlMs, args\.lane\)/);
  assert.match(index, /broker\.useTab\(args\.tabId, args\.lane\)/);
  assert.match(index, /broker\.releaseTab\(args\.tabId, args\.lane\)/);
  assert.match(index, /broker\.listLanes\(\)/);
  assert.match(client, /useTab\(tabId, lane\)/);
  assert.match(client, /listLanes\(\)/);
  assert.match(client, /if \(typeof lane === 'string' && lane\) msg\.lane = lane/);
  assert.match(plugins, /const lane = \{ type: 'string', minLength: 1, maxLength: 64/);
  for (const name of ['propose_site_element', 'test_site_verb', 'list_site_verbs', 'run_site_verb', 'run_native_tool']) {
    assert.match(plugins, new RegExp(`tool\\('${name}'[\\s\\S]*?lane`));
  }
});
