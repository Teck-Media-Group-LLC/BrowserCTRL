import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-secrets-'));
process.env.BROWSERCTRL_HOME = home;
const { setSecret, deleteSecret, listSecrets, totp, substituteSecrets, maskResult, checkFlowPlaceholders } = await import('../src/secrets.js');
const { sendCommandToExtension, attachExtensionServer } = await import('../src/extensionLink.js');
const { attachClientServer } = await import('../src/clientLink.js');
const { BrokerState } = await import('../src/state.js');
const { AutomationRunner } = await import('../src/automation.js');
const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const value = 'p@ss"word\\test';
const origins = ['https://github.com'];
const rejects = (fn, code) => assert.throws(fn, error => error.code === code);
try {
  assert.deepEqual(listSecrets(), []);
  for (const [name, input, sites] of [['bad name', 'abcdef', origins], ['x', 'short', origins], ['x', 'abcdef', undefined], ['x', 'abcdef', []], ['x', 'abcdef', ['']]]) {
    rejects(() => setSecret(name, 'password', input, sites), 'SECRET_INVALID');
  }
  setSecret('login', 'password', value, origins);
  assert.equal(fs.statSync(path.join(home, 'secrets.json')).mode & 0o777, 0o600);
  setSecret('other', 'password', 'different-password', ['*']);
  setSecret('otp', 'totp', `otpauth://totp/Fixture?secret=${seed}`, origins);
  assert.equal(totp(seed, 59), '287082');
  assert.equal(totp(seed, 1111111109), '081804');
  assert.equal(totp(seed, 1111111111), '050471');
  rejects(() => setSecret('bad-otp', 'totp', 'otpauth://totp/x?secret=AAAA&digits=8', origins), 'SECRET_INVALID');
  assert.deepEqual(listSecrets()[0], { name: 'login', kind: 'password', origins });
  setSecret('normalized-origin', 'password', 'another-password', [
    ' HTTPS://GITHUB.COM/login?from=test#fragment ', '*.LINEAR.APP/', 'LOCALHOST:3000/'
  ]);
  assert.deepEqual(listSecrets().find((entry) => entry.name === 'normalized-origin')?.origins, [
    'https://github.com', '*.linear.app', 'localhost:3000'
  ]);
  for (const site of ['/home/user/Downloads', '~/Downloads', './site', '\\\\server\\share', 'C:\\Downloads']) {
    rejects(() => setSecret('path-origin', 'password', 'another-password', [site]), 'SECRET_INVALID');
  }
  const template = { text: 'prefix {{secret:login}} {{totp:otp}}', query: 'Password' };
  const typed = substituteSecrets('TYPE', template, 59);
  assert.equal(typed.args.text, `prefix ${value} 287082`);
  assert.equal(template.text, 'prefix {{secret:login}} {{totp:otp}}');
  assert.deepEqual(typed.args._secretGuards, [{ name: 'login', origins }, { name: 'otp', origins }]);
  assert.equal(typed.args._textTemplate, template.text);
  const filled = substituteSecrets('FILL_FORM', { fields: [{ id: 'a', value: '{{secret:login}}' }, { id: 'b', value: '{{totp:otp}}' }, { id: 'c', checked: true }] }, 59);
  assert.equal(filled.args.fields[0].value, value);
  assert.equal(filled.args.fields[1].value, '287082');
  for (const [action, payload] of [
    ['NAVIGATE', { url: 'https://site/{{secret:login}}' }], ['CREATE_TAB', { url: '{{secret:login}}' }],
    ['EVALUATE_SCRIPT', { source: '{{secret:login}}' }], ['EVALUATE_SCRIPT', { script: '{{secret:login}}' }],
    ['TYPE', { text: '{{secret:login}}', selector: '{{secret:login}}' }],
    ['TYPE', { text: 'x', query: '{{totp:otp}}' }], ['TYPE', { nested: [{ text: '{{secret:login}}' }] }],
    ['FILL_FORM', { fields: [{ id: '{{secret:login}}', value: 'x' }] }],
    ['TYPE', { '{{secret:login}}': 'key' }]
  ]) rejects(() => substituteSecrets(action, payload), 'SECRET_NOT_ALLOWED_HERE');
  rejects(() => substituteSecrets('TYPE', { text: '{{secret:missing}}' }), 'SECRET_NOT_FOUND');
  rejects(() => substituteSecrets('TYPE', { text: '{{totp:login}}' }), 'SECRET_KIND_MISMATCH');
  rejects(() => substituteSecrets('TYPE', { text: '{{secret:otp}}' }), 'SECRET_KIND_MISMATCH');
  rejects(() => checkFlowPlaceholders({ name: '{{secret:login}}' }), 'SECRET_NOT_ALLOWED_HERE');
  rejects(() => checkFlowPlaceholders({ metadata: { tool: 'type_text', args: { text: '{{secret:login}}' } } }), 'SECRET_NOT_ALLOWED_HERE');
  checkFlowPlaceholders({ flow: { name: 'login-flow', steps: [{ tool: 'type_text', args: { text: '{{secret:login}}' } }] } });
  const masked = maskResult({ nested: [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1), 'different-password', '287082'], [value]: value }, typed.used);
  assert.deepEqual(masked.nested, ['«secret:login»', '«secret:login»', '«secret:login»', '«secret:other»', '«secret:otp»']);
  assert.equal(masked['«secret:login»'], '«secret:login»');
  setSecret('other', 'password', 'updated-password', ['*']);
  assert.equal(maskResult('updated-password'), '«secret:other»');

  // Exercise the real send and RESULT handlers without a socket or broker.
  const state = new BrokerState({ version: 'test', startedAt: Date.now(), host: 'fixture', extensionPort: 0, clientPort: 0 });
  const wss = new EventEmitter(), ws = new EventEmitter(), sent = [];
  ws.readyState = 1; ws.send = raw => sent.push(JSON.parse(raw)); ws.close = () => {};
  attachExtensionServer(wss, state, { extensionToken: 'fixture-token' });
  wss.emit('connection', ws, { headers: {}, socket: { remoteAddress: 'fixture', remotePort: 0 } });
  const receive = msg => ws.emit('message', Buffer.from(JSON.stringify(msg)));
  receive({ type: 'CLIENT_HELLO', pairingToken: 'fixture-token' });
  let result;
  const requestId = state.registerPending({ sessionId: 'fixture', tool: 'TYPE', timeoutMs: 1000, resolve: v => { result = v; }, reject: () => {} });
  const command = { type: 'COMMAND', action: 'TYPE', requestId, ...template, args: template };
  sendCommandToExtension(state, command);
  assert.equal(sent.at(-1).args.text.includes(value), true);
  assert.equal(command.args.text, template.text);
  assert.equal(state.pendingRequests.get(requestId).secretValues.length, 2);
  const otp = sent.at(-1).args._secretRedactions[1].value;
  receive({ type: 'RESULT', requestId, payload: { success: true, nested: [value, otp, 'updated-password'] } });
  assert.deepEqual(result.nested, ['«secret:login»', '«secret:otp»', '«secret:other»']);
  assert.equal(state.pendingRequests.has(requestId), false);
  for (const mode of ['timeout', 'disconnect', 'session']) {
    const id = state.registerPending({ sessionId: 'fixture', tool: 'TYPE', timeoutMs: 10, resolve: () => {}, reject: () => {} });
    sendCommandToExtension(state, { type: 'COMMAND', action: 'TYPE', requestId: id, args: { text: '{{secret:login}}' } });
    if (mode === 'timeout') await new Promise(r => setTimeout(r, 20));
    else if (mode === 'disconnect') state.failAllPending('fixture disconnected');
    else state.failPendingForSession('fixture', 'fixture session ended');
    assert.equal(state.pendingRequests.has(id), false);
  }
  const before = sent.length;
  rejects(() => sendCommandToExtension(state, { type: 'COMMAND', action: 'NAVIGATE', args: { url: '{{secret:login}}' } }), 'SECRET_NOT_ALLOWED_HERE');
  assert.equal(sent.length, before);

  // Broker-only metadata never emits a COMMAND, even without a flow store.
  const clients = new EventEmitter(), client = new EventEmitter(), replies = [];
  client.readyState = 1; client.send = raw => replies.push(JSON.parse(raw)); client.close = () => {};
  attachClientServer(clients, state, { token: 'client-fixture' });
  clients.emit('connection', client, {});
  const clientReceive = msg => client.emit('message', Buffer.from(JSON.stringify(msg)));
  clientReceive({ type: 'HELLO', token: 'client-fixture' });
  clientReceive({ type: 'FLOW_OP', op: 'list-secrets', requestId: 'list' });
  await Promise.resolve();
  assert.equal(replies.at(-1).payload.success, true);
  assert.deepEqual(replies.at(-1).payload.secrets, listSecrets());
  assert.ok(!JSON.stringify(replies.at(-1)).includes(value));
  assert.ok(!JSON.stringify(replies.at(-1)).includes(seed));
  assert.equal(sent.length, before);
  state.flowStore = { get() { throw new Error('Must refuse before reading flow'); } };
  clientReceive({ type: 'FLOW_OP', op: 'get', name: '{{secret:login}}', requestId: 'bad-flow' });
  await Promise.resolve();
  assert.equal(replies.at(-1).payload.code, 'SECRET_NOT_ALLOWED_HERE');

  // Automation previews must preserve valid secret templates for execution.
  const check = { tool: 'get_page_text', target: 'entry', args: { selector: '#identity' }, path: 'text', op: 'equals', value: 'account' };
  const flow = { flowFormat: 1, executionMode: 'automation-v1', name: 'secret-flow', bindings: { entry: { url: 'https://github.com' } }, guards: [check], steps: [{ key: 'type-login', label: 'Login', tool: 'type_text', target: 'entry', args: { query: 'Password', text: '{{secret:login}}' }, after: [check] }] };
  const runner = new AutomationRunner({ dir: path.join(home, 'runs'), store: { get: async () => ({ flow }) }, execute: async () => {}, openSession: () => ({}), closeSession: () => {} });
  const preview = await runner.op('preview', { name: 'secret-flow', tabs: { entry: 1 } });
  assert.equal(preview.run.steps[0].args.text, '{{secret:login}}');

  const cli = (args, input = value) => {
    const inputPath = path.join(home, 'cli-input');
    const outputPath = path.join(home, 'cli-output');
    const errorPath = path.join(home, 'cli-error');
    fs.writeFileSync(inputPath, input + '\n', { mode: 0o600 });
    const out = fs.openSync(outputPath, 'w', 0o600), err = fs.openSync(errorPath, 'w', 0o600);
    // Shell pipe exercises stdin while regular output files also work in
    // sandboxes that prohibit Node's socketpair-based child stdio pipes.
    const r = spawnSync('bash', ['-c', 'cat "$1" | "$2" "$3" secrets "\${@:4}"', 'secrets-test', inputPath, process.execPath, fileURLToPath(new URL('../../tools/browserctrl.mjs', import.meta.url)), ...args], {
      stdio: ['ignore', out, err], env: { ...process.env, BROWSERCTRL_MCP_SERVER: '/must-not-start-mcp' }
    });
    fs.closeSync(out); fs.closeSync(err);
    assert.ifError(r.error);
    return { status: r.status, stdout: fs.readFileSync(outputPath, 'utf8'), stderr: fs.readFileSync(errorPath, 'utf8') };
  };
  for (const args of [['set', 'cli-login', '--origins', 'https://github.com,*.bank.com'], ['list'], ['delete', 'cli-login']]) {
    const r = cli(args);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!(r.stdout + r.stderr).includes(value));
    assert.ok(!(r.stdout + r.stderr).includes(seed));
    if (args[0] === 'list') assert.ok(JSON.parse(r.stdout).some(e => e.name === 'cli-login'));
  }
  const otpSet = cli(['set-totp', 'cli-otp', '--origins', 'https://github.com'], seed);
  assert.equal(otpSet.status, 0, otpSet.stderr);
  assert.ok(!(otpSet.stdout + otpSet.stderr).includes(seed));
  assert.ok(listSecrets().some(e => e.name === 'cli-otp' && e.kind === 'totp'));
  const argvRefused = cli(['set', 'argv-value', '--origins', '*', value]);
  assert.equal(argvRefused.status, 1);
  assert.ok(!(argvRefused.stdout + argvRefused.stderr).includes(value));
  assert.ok(!listSecrets().some(e => e.name === 'cli-login'));
  deleteSecret('login');
  assert.ok(!listSecrets().some(e => e.name === 'login'));
  fs.writeFileSync(path.join(home, 'secrets.json'), '{invalid');
  rejects(() => maskResult('must fail closed'), 'SECRETS_UNAVAILABLE');
  console.log('secrets: PASS (storage, RFC TOTP, substitution, masking, lifecycle, automation, CLI)');
} finally { fs.rmSync(home, { recursive: true, force: true }); }
