#!/usr/bin/env node
// Opt-in live test: creates a local fixture tab and retains one test recording.
// Refuses to replace an active recording. Requires the paired extension.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('./browserctrl.mjs', import.meta.url));
const fixture = fs.readFileSync(new URL('./fixtures/selftest.html', import.meta.url));
async function call(name, args = {}) {
  const { stdout } = await exec(process.execPath, [cli, name, JSON.stringify(args)], { timeout: 40000, maxBuffer: 1024 * 1024 });
  const result = JSON.parse(stdout);
  assert.equal(result.success, true, `${name}: ${result.code || result.error || 'failed'}`);
  return result;
}
let fireFixtureEvent = false;
const server = http.createServer((req, res) => {
  if (req.url === '/trigger-recording-event') {
    fireFixtureEvent = true;
    res.writeHead(204);
    return res.end();
  }
  if (req.url === '/recording-event') {
    const fire = fireFixtureEvent;
    fireFixtureEvent = false;
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ fire, crossOrigin: fire }));
  }
  if (req.url === '/agent-work.html') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end('<!doctype html><title>Agent work fixture</title><p>Separate agent tab; no recording-event poller.</p>');
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(fixture);
});
// Listen on the default dual-stack interface: the fixture intentionally
// crosses from 127.0.0.1 to localhost in the same tab.
await new Promise((resolve) => server.listen(0, resolve));
const port = server.address().port;
async function rawCall(name, args = {}) {
  try {
    const { stdout } = await exec(process.execPath, [cli, name, JSON.stringify(args)], { timeout: 40000, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    // BrowserCTRL intentionally exits non-zero for a structured tool failure.
    // The denial is the assertion subject here, so retain its JSON payload.
    if (typeof error?.stdout === 'string' && error.stdout.trim()) return JSON.parse(error.stdout);
    throw error;
  }
}
async function triggerFixtureEvent() {
  await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/trigger-recording-event', method: 'POST' }, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', reject);
    req.end();
  });
}
let tabId;
let agentTabId;
let recordingId;
let recordingActive = false;
try {
  // The fixture is created by an agent, then deliberately released before it
  // enters human scope. This proves quiescent setup tabs are adoptable without
  // offering a recording-automation bypass.
  const tab = await call('create_tab_and_wait', { url: `http://127.0.0.1:${port}/selftest.html` });
  tabId = tab.tabId;
  // The one-shot CLI owner exits after create_tab_and_wait, releasing this
  // setup tab through normal broker disconnect cleanup. Give that lifecycle a
  // tick before the next command-time snapshot reserves it for teaching.
  await new Promise((resolve) => setTimeout(resolve, 180));
  const started = await call('start_recording', {
    name: `recording-isolation-smoke-${Date.now()}`, captureScreenshots: false, captureKeystrokes: false, tabIds: [tabId]
  });
  recordingId = started.recordingId;
  recordingActive = true;
  const denied = await rawCall('type_text', { tabId, query: '^Fixture demonstration value$', text: 'agent-must-not-write' });
  assert.equal(denied.success, false, 'agent mutation of recorded tab must be denied');
  assert.equal(denied.code, 'RECORDING_TAB_PROTECTED', 'recorded tab must surface protection code');
  const agentTab = await call('create_tab', { url: `http://127.0.0.1:${port}/agent-work.html`, active: false });
  agentTabId = agentTab.tabId;
  assert.notEqual(agentTab.tabId, tabId, 'agent work must remain on a separate tab');
  await triggerFixtureEvent();
  await new Promise((resolve) => setTimeout(resolve, 1200));
  await call('stop_recording');
  recordingActive = false;
  const recorded = await call('read_recording', { recordingId });
  const events = (recorded.events || []).filter((event) => event.tabId === tabId);
  assert(events.some((e) => ['change', 'input'].includes(e.kind)
    && e.target?.ariaLabel === 'Fixture demonstration value' && e.value === 'fixture-demonstration-value'),
  'scoped fixture application event must be recorded');
  assert(events.some((e) => e.kind === 'navigate' && String(e.url || '').includes('localhost')),
    'same-tab cross-origin navigation must stay within the recording scope');
  assert(!JSON.stringify(recorded).includes('agent-must-not-write'), 'denied agent mutation must never enter the recording');
  assert((recorded.includedTabIds || []).includes(tabId), 'recording summary retains explicit tab provenance');
  console.log(`recording-self-test: 4 checks passed; retained recording ${recordingId}`);
} finally {
  if (recordingActive) await call('stop_recording').catch((error) => console.error(`stop cleanup: ${error.message}`));
  if (agentTabId) await call('close_tab', { tabId: agentTabId, confirmSensitive: true }).catch((error) => console.error(`agent tab cleanup: ${error.message}`));
  if (tabId) await call('close_tab', { tabId }).catch((error) => console.error(`tab cleanup: ${error.message}`));
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}
