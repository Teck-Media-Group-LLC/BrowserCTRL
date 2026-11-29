#!/usr/bin/env node
// Deterministic regression checks for the reference flow runner. The same file
// doubles as a tiny MCP fixture when FLOW_RUNNER_FAKE_MCP is set, so no browser,
// extension, or broker is required.

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

if (process.env.FLOW_RUNNER_FAKE_MCP) {
  const scenario = process.env.FLOW_RUNNER_FAKE_MCP;
  let input = '';
  let snapshotCalls = 0;
  const reply = (message) => process.stdout.write(JSON.stringify(message) + '\n');
  const result = (id, payload, isError = false) => reply({
    jsonrpc: '2.0', id,
    result: { content: [{ type: 'text', text: JSON.stringify(payload) }], ...(isError ? { isError: true } : {}) }
  });
  const frameOk = (args) => args.tabId === 101 && args.frameId === 7;
  const tool = (id, name, args) => {
    if (scenario === 'save-malformed' && name === 'save_flow') return result(id, {});
    if (scenario === 'text-rpc-error' && name === 'wait_for_text') {
      reply({ jsonrpc: '2.0', id, error: { code: -32001, message: 'fixture wait transport error' } });
      return;
    }
    if (name === 'create_tab_and_wait') return result(id, { success: true, tabId: 101, finalUrl: 'https://example.test/created' });
    if (name === 'click_element') return result(id, { success: true });
    if (name === 'close_tab') return result(id, { success: true, tabId: args.tabId });
    if (name === 'capture_marked') {
      return result(id, { success: true, marks: [
        { mark: 1, id: 'safe-1', label: 'Save' },
        { mark: 2, id: 'safe-2', label: 'Save draft' }
      ] });
    }
    if (name === 'wait_for_idle') {
      return result(id, frameOk(args) || scenario !== 'url-change-observed'
        ? { success: true, quietAfterMs: 400 }
        : { success: false, code: 'FRAME_CONTEXT_LOST' }, !frameOk(args) && scenario === 'url-change-observed');
    }
    if (name === 'get_page_snapshot') {
      if (scenario === 'url-change-observed' && !frameOk(args)) return result(id, { success: false, code: 'FRAME_CONTEXT_LOST' }, true);
      if (scenario === 'url-malformed') return result(id, []);
      const url = scenario === 'url-change-observed'
        ? (snapshotCalls++ === 0 ? 'https://example.test/before' : 'https://example.test/after')
        : 'https://example.test/created';
      return result(id, { success: true, url });
    }
    if (name === 'wait_for_text') {
      if (scenario === 'text-success-false') return result(id, { success: false, code: 'WAIT_TIMEOUT' });
      return result(id, frameOk(args)
        ? { success: true, text: args.text }
        : { success: false, code: 'FRAME_CONTEXT_LOST' }, !frameOk(args));
    }
    return result(id, { success: true });
  };
  process.stdin.on('data', (chunk) => {
    input += chunk.toString();
    let end;
    while ((end = input.indexOf('\n')) >= 0) {
      const line = input.slice(0, end).trim();
      input = input.slice(end + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.method === 'initialize') reply({ jsonrpc: '2.0', id: message.id, result: { capabilities: {} } });
      else if (message.method === 'tools/call') tool(message.id, message.params.name, message.params.arguments || {});
    }
  });
} else {
  const RUNNER = path.join(HERE, 'run-flow.mjs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-flow-runner-'));
  let passed = 0;
  let failed = 0;

  const ok = (condition, label) => {
    if (condition) { passed += 1; console.log(`  ok   ${label}`); }
    else { failed += 1; console.log(`  FAIL ${label}`); }
  };
  const run = (scenario, flow) => {
    const flowPath = path.join(tempDir, `${scenario}.flow.json`);
    fs.writeFileSync(flowPath, JSON.stringify(flow));
    return spawnSync(process.execPath, [RUNNER, flowPath], {
      encoding: 'utf8', timeout: 5000,
      env: { ...process.env, BROWSERCTRL_MCP_SERVER: path.join(HERE, 'flow-runner-self-test.mjs'), FLOW_RUNNER_FAKE_MCP: scenario }
    });
  };
  const flow = (steps) => ({ flowFormat: 1, name: 'fixture-flow', steps });

  try {
    const malformedSave = run('save-malformed', flow([
      { tool: 'save_flow', args: { flow: { flowFormat: 1, name: 'saved', steps: [] } } }
    ]));
    ok(malformedSave.status === 1 && /MALFORMED_RESPONSE/.test(malformedSave.stdout), 'save_flow cannot pass without explicit persistence success');

    const nonemptyUrl = run('url-change-bad', flow([
      { tool: 'create_tab_and_wait', args: { url: 'https://example.test/' }, saveAs: 'tab', expect: { urlChanged: true } }
    ]));
    ok(nonemptyUrl.status === 1 && /expected navigation/.test(nonemptyUrl.stdout), 'urlChanged rejects a merely nonempty current URL');

    const observedUrl = run('url-change-observed', flow([
      { tool: 'create_tab_and_wait', args: { url: 'https://example.test/' }, saveAs: 'tab' },
      { tool: 'click_element', target: 'tab', args: { query: 'Next', frameId: 7 }, expect: { urlChanged: true } }
    ]));
    ok(observedUrl.status === 0 && /FLOW OK/.test(observedUrl.stdout), 'urlChanged accepts a verified before/after URL change and keeps frameId on checkpoints');

    const textError = run('text-rpc-error', flow([
      { tool: 'create_tab_and_wait', args: { url: 'https://example.test/' }, saveAs: 'tab' },
      { tool: 'click_element', target: 'tab', args: { query: 'Save', frameId: 7 }, expect: { textVisible: 'Saved' } }
    ]));
    ok(textError.status === 1 && /expected text not visible/.test(textError.stdout), 'textVisible fails on a JSON-RPC error instead of treating it as success');

    const textFalse = run('text-success-false', flow([
      { tool: 'create_tab_and_wait', args: { url: 'https://example.test/' }, saveAs: 'tab' },
      { tool: 'click_element', target: 'tab', args: { query: 'Save', frameId: 7 }, expect: { textVisible: 'Saved' } }
    ]));
    ok(textFalse.status === 1 && /expected text not visible/.test(textFalse.stdout), 'textVisible requires explicit success: true');

    const malformedUrl = run('url-malformed', flow([
      { tool: 'create_tab_and_wait', args: { url: 'https://example.test/' }, saveAs: 'tab', expect: { urlChanged: true } }
    ]));
    ok(malformedUrl.status === 1 && /URL checkpoint returned no valid URL/.test(malformedUrl.stdout), 'urlChanged rejects malformed snapshot evidence');

    const ambiguousMark = run('mark-ambiguous', flow([
      { tool: 'create_tab_and_wait', args: { url: 'https://example.test/' }, saveAs: 'tab' },
      { tool: 'click_element', target: 'tab', args: {}, markMatch: 'save' }
    ]));
    ok(ambiguousMark.status === 1 && /2 marks matched/.test(ambiguousMark.stdout), 'markMatch fails closed when more than one mark matches');

    const iframeMark = run('mark-frame', flow([
      { tool: 'create_tab_and_wait', args: { url: 'https://example.test/' }, saveAs: 'tab' },
      { tool: 'click_element', target: 'tab', args: { frameId: 7 }, markMatch: 'save' }
    ]));
    ok(iframeMark.status === 1 && /cannot target an iframe/.test(iframeMark.stdout), 'markMatch rejects unsupported iframe grounding');

    const unresolved = run('unresolved-param', flow([
      { tool: 'create_tab_and_wait', args: { url: 'https://{{missing}}/' }, saveAs: 'tab' }
    ]));
    ok(unresolved.status === 1 && /unresolved substitution/.test(unresolved.stdout), 'unresolved substitutions stop before an action is dispatched');

    const invalidExpectation = run('invalid-expect', flow([
      { tool: 'create_tab_and_wait', args: { url: 'https://example.test/' }, saveAs: 'tab', expect: { urlChanged: false } }
    ]));
    ok(invalidExpectation.status === 2 && /Invalid step 1/.test(invalidExpectation.stderr), 'unsupported expectation values fail preflight');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  console.log(`\nflow-runner-self-test: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
