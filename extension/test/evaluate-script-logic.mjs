// evaluate_script coverage extracted from the MV3 worker: result
// serialization, both execution paths, failure codes and the optional site
// list. Uses in-memory stand-ins for chrome.scripting and CDP.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
function section(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `section starting "${startMarker}" is present`);
  return source.slice(start, end);
}
const scriptSection = section('  const SCRIPT_MAX_SOURCE_CHARS', '  // JS dialogs (alert/confirm/prompt/beforeunload)');
const originSection = section('  function contextFromUrl(', '  function isSensitiveText(');

function load({ debuggerAvailable = true, runInPage, cdpSend } = {}) {
  const calls = { attached: [], cdp: [], page: [] };
  const chrome = { debugger: debuggerAvailable ? { attach() {} } : undefined };
  const securityConfig = { allowedOriginPatterns: [], scriptOriginPatterns: [] };
  const factory = new Function('chrome', 'securityConfig', 'calls', 'runInPageImpl', 'cdpSendImpl', `
    const frameIdOf = (tab) => (Number.isInteger(tab.__browserctrlFrameId) && tab.__browserctrlFrameId > 0 ? tab.__browserctrlFrameId : 0);
    async function cdpEnsureAttached(tabId) { calls.attached.push(tabId); }
    function cdpTouch() {}
    async function cdpSend(tabId, method, params) { calls.cdp.push(method); return cdpSendImpl(tabId, method, params); }
    async function runInPage(tab, func, args) { calls.page.push(func.name); return runInPageImpl(tab, func, args); }
    ${scriptSection}
    ${originSection}
    return { buildScriptExpression, evaluateScriptInTab, scriptOriginAllowed, pageRunScriptExpression };
  `);
  const api = factory(
    chrome,
    securityConfig,
    calls,
    runInPage || ((tab, func, args) => func(...args)),
    cdpSend || (async (tabId, method, params) => ({ result: { value: await (0, eval)(params.expression) } }))
  );
  return { ...api, calls, securityConfig };
}

const top = { id: 7, url: 'https://example.com/page' };
const framed = { id: 7, url: 'https://example.com/page', __browserctrlFrameId: 3 };
const opts = (source, extra = {}) => ({ source, via: 'auto', timeoutMs: 2000, ...extra });

// Serialization through the real expression, evaluated by Node.
{
  const { buildScriptExpression } = load();
  const run = (src) => (0, eval)(buildScriptExpression(src));
  assert.deepEqual(await run('1 + 2'), { ok: true, type: 'number', value: 3 });
  assert.deepEqual(await run('() => ({ a: [1, "x"] })'), { ok: true, type: 'object', value: { a: [1, 'x'] } });
  assert.deepEqual(await run('async () => { await null; return "done"; }'), { ok: true, type: 'string', value: 'done' });
  assert.deepEqual(await run('undefined'), { ok: true, type: 'undefined', value: null });
  assert.deepEqual((await run('new Map([["k", new Set([1, 2])]])')).value, { k: [1, 2] });
  assert.deepEqual((await run('() => { const o = { n: 1 }; o.self = o; return o; }')).value, { n: 1, self: '[Circular]' });
  assert.equal((await run('10n')).value, '10n');
  // A trailing line comment must not swallow the wrapper's closing paren.
  assert.equal((await run('42 // answer')).value, 42);
  const thrown = await run('() => { throw new Error("boom"); }');
  assert.equal(thrown.ok, false);
  assert.match(thrown.error, /boom/);
  const big = await run('"x".repeat(70000)');
  assert.equal(big.truncated, true);
  assert.equal(big.preview.length, 64 * 1024);
}

// auto uses the debugger for the top document and the page path in frames.
{
  const env = load();
  const viaDebugger = await env.evaluateScriptInTab(top, opts('() => 5'));
  assert.equal(viaDebugger.success, true);
  assert.equal(viaDebugger.via, 'debugger');
  assert.equal(viaDebugger.value, 5);
  assert.deepEqual(env.calls.attached, [7]);
  assert.deepEqual(env.calls.cdp, ['Runtime.evaluate']);

  const inFrame = await env.evaluateScriptInTab(framed, opts('"frame"'));
  assert.equal(inFrame.via, 'page');
  assert.equal(inFrame.value, 'frame');
  assert.deepEqual(env.calls.page, ['pageRunScriptExpression']);

  await assert.rejects(env.evaluateScriptInTab(framed, opts('1', { via: 'debugger' })), { code: 'SCRIPT_PATH_UNAVAILABLE' });
}

// Without the debugger API, auto falls back to the page path.
{
  const env = load({ debuggerAvailable: false });
  const result = await env.evaluateScriptInTab(top, opts('"no debugger"'));
  assert.equal(result.via, 'page');
  assert.equal(env.calls.cdp.length, 0);
}

// Failure codes: script error, CSP-blocked eval, CDP exception, timeout.
{
  const env = load();
  await assert.rejects(env.evaluateScriptInTab(top, opts('() => { throw new Error("nope"); }', { via: 'page' })), { code: 'SCRIPT_ERROR', message: /nope/ });

  const csp = load({ runInPage: () => ({ ok: false, csp: true, error: "Refused to evaluate a string as JavaScript because 'unsafe-eval' is not allowed" }) });
  await assert.rejects(csp.evaluateScriptInTab(top, opts('1', { via: 'page' })), (err) => {
    assert.equal(err.code, 'SCRIPT_BLOCKED_BY_CSP');
    assert.match(err.detail.recoveryHint, /via "debugger"/);
    return true;
  });

  const syntax = load({ cdpSend: async () => ({ exceptionDetails: { exception: { description: 'SyntaxError: Unexpected token' } } }) });
  await assert.rejects(syntax.evaluateScriptInTab(top, opts('const x =')), { code: 'SCRIPT_ERROR', message: /SyntaxError/ });

  const slow = load({ runInPage: () => new Promise(() => {}) });
  await assert.rejects(slow.evaluateScriptInTab(top, opts('1', { via: 'page', timeoutMs: 50 })), { code: 'SCRIPT_TIMEOUT' });
}

// The page-path runner reports eval being blocked as a CSP failure.
{
  const { pageRunScriptExpression } = load();
  const realEval = globalThis.eval;
  globalThis.eval = () => { throw new EvalError("Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source"); };
  try {
    const blocked = pageRunScriptExpression('1');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.csp, true);
  } finally {
    globalThis.eval = realEval;
  }
}

// Optional site list narrows execution; empty means every allowed origin.
{
  const env = load();
  assert.equal(env.scriptOriginAllowed('https://anything.test/x').ok, true);
  env.securityConfig.scriptOriginPatterns.push('*.mycompany.com', 'localhost:3000');
  assert.equal(env.scriptOriginAllowed('https://app.mycompany.com/a').ok, true);
  assert.equal(env.scriptOriginAllowed('http://localhost:3000/').ok, true);
  const denied = env.scriptOriginAllowed('https://bank.example/');
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /JavaScript site list/);
}

console.log('evaluate-script logic: PASS');
