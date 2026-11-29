import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildPrompt,
  copyTraceScreenshot,
  lastTraceTabId,
  parseArgs,
  parseCodexEvents,
  parseToolPayload,
  summarizeToolCalls,
  summarizeRun,
  validateBridgeStatus,
} from '../run.mjs';

test('benchmark prompt requires verification of requested page state', () => {
  const prompt = buildPrompt({
    query: 'Compare monthly prices', target_website: 'example.com', starting_url: 'https://example.com',
  });
  assert.match(prompt, /billing frequency/);
  assert.match(prompt, /Verify the resulting state/);
  assert.match(prompt, /label it unverified instead of inferring it/);
  assert.match(prompt, /final BrowserCTRL tool call/);
  assert.match(prompt, /capture_at_viewport/);
});

test('parseArgs accepts a non-consecutive task set', () => {
  const options = parseArgs(['--task-id', '29', '--task-id', '43']);
  assert.deepEqual(options.taskIds, ['29', '43']);
  assert.throws(() => parseArgs(['--task-id', '29', '--task-id', '43', '--count', '2']));
});

test('parseArgs accepts named task sets without mixing selection modes', () => {
  const options = parseArgs(['--task-set', 'stable-readonly']);
  assert.equal(options.taskSet, 'stable-readonly');
  assert.deepEqual(options.taskIds, []);
  assert.throws(() => parseArgs(['--task-set', 'stable-readonly', '--task-id', '29']));
  assert.throws(() => parseArgs(['--task-set', 'stable-readonly', '--scenario', 'scenario.json']));
});

test('bridge validation rejects mixed versions unless explicitly diagnostic', () => {
  const status = {
    success: true,
    state: 'RUNNING',
    executionProvider: { browserFamily: 'chrome' },
    server: { version: '2.0.0' },
    extension: { connected: true, status: { extensionVersion: '1.9.0' } },
  };
  assert.throws(() => validateBridgeStatus(status), /version mismatch/);
  assert.equal(validateBridgeStatus(status, { allowMixedVersions: true }), status);
});

test('lastTraceTabId selects the last explicit page tab for screenshot evidence', () => {
  assert.equal(lastTraceTabId([
    { arguments: { tabId: 10 }, page_context: { tabId: 10 } },
    { arguments: {}, page_context: null },
    { arguments: { tabId: 20 }, page_context: { tabId: 21 } },
  ]), 21);
  assert.equal(lastTraceTabId([]), null);
});

test('parseToolPayload extracts BrowserCTRL safety-wrapped JSON', () => {
  const payload = parseToolPayload([
    'warning',
    '==== BEGIN UNTRUSTED PAGE CONTENT ====',
    '{"success":true,"_pageContext":{"url":"https://example.com/a"}}',
    '==== END UNTRUSTED PAGE CONTENT ====',
  ].join('\n'));
  assert.equal(payload.success, true);
  assert.equal(payload._pageContext.url, 'https://example.com/a');
});

test('parseCodexEvents retains compact action history and evidence-rich trace', () => {
  const resultText = [
    '==== BEGIN UNTRUSTED PAGE CONTENT ====',
    JSON.stringify({
      action: 'CLICK',
      success: true,
      storageRef: '/tmp/evidence.png',
      contentHash: 'abc123',
      _pageContext: { url: 'https://example.com/start', origin: 'https://example.com' },
      after: { finalUrl: 'https://example.com/end' },
    }),
    '==== END UNTRUSTED PAGE CONTENT ====',
  ].join('\n');
  const lines = [JSON.stringify({
    type: 'item.completed',
    item: {
      type: 'mcp_tool_call', tool: 'click_element', arguments: { query: 'Next' },
      status: 'completed', result: { content: [{ type: 'text', text: resultText }] },
    },
  })];
  const parsed = parseCodexEvents(lines);
  assert.deepEqual(parsed.actions, ['click_element {"query":"Next"}']);
  assert.equal(parsed.toolCalls[0].success, true);
  assert.equal(parsed.toolCalls[0].final_url, 'https://example.com/end');
  assert.equal(parsed.toolCalls[0].storage_ref, '/tmp/evidence.png');
  assert.equal(parsed.toolCalls[0].content_hash, 'abc123');
  assert.ok(parsed.toolCalls[0].response_bytes > 0);
});

test('copyTraceScreenshot prefers evidence captured inside the benchmark session', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-bench-evidence-'));
  const source = path.join(workspace, 'capture-source.png');
  fs.writeFileSync(source, Buffer.from('png fixture'));
  try {
    const relative = copyTraceScreenshot(workspace, [
      { tool: 'capture_at_viewport', success: true, storage_ref: source },
    ]);
    assert.equal(relative, path.join('trajectory', '0.png'));
    assert.deepEqual(fs.readFileSync(path.join(workspace, relative)), Buffer.from('png fixture'));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('summarizeToolCalls counts failures, bytes, tools, URLs, and origins', () => {
  const summary = summarizeToolCalls([
    {
      tool: 'get_page_text', success: true, response_bytes: 120,
      page_context: { url: 'https://example.com/a' }, final_url: 'https://example.com/a',
    },
    {
      tool: 'click_element', success: false, response_bytes: 30,
      page_context: { url: 'https://example.com/a' }, final_url: 'https://other.test/b',
    },
  ]);
  assert.deepEqual(summary.tool_counts, { get_page_text: 1, click_element: 1 });
  assert.equal(summary.tool_response_bytes, 150);
  assert.equal(summary.failed_tool_calls, 1);
  assert.deepEqual(summary.visited_origins, ['https://example.com', 'https://other.test']);
  assert.deepEqual(summary.visited_urls, ['https://example.com/a', 'https://other.test/b']);
});

test('summarizeRun separates environment success from unevaluated accuracy', () => {
  const summary = summarizeRun([
    {
      env_status: 'success',
      metrics: { end_to_end_ms: 100, steps: 4, usage: { total_tokens: 1000 }, browserctrl: { tool_response_bytes: 500, failed_tool_calls: 0 } },
    },
    {
      env_status: 'failed',
      metrics: { end_to_end_ms: 300, steps: 8, usage: { total_tokens: 3000 }, browserctrl: { tool_response_bytes: 1500, failed_tool_calls: 2 } },
    },
  ]);
  assert.equal(summary.environment_success_rate, 0.5);
  assert.equal(summary.accuracy_status, 'not_evaluated');
  assert.equal(summary.end_to_end_ms.median, 200);
  assert.equal(summary.end_to_end_ms.standard_deviation, 100);
  assert.equal(summary.end_to_end_ms.p95, 300);
  assert.equal(summary.total_tokens.mean, 2000);
  assert.equal(summary.failed_tool_calls, 2);
});
