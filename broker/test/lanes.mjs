// In-memory lane coverage: no ports, browser processes, or user data.
// The orchestrator runs this file. It must not be imported by a live broker.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrokerState } from '../src/state.js';
import { attachExtensionServer } from '../src/extensionLink.js';
import { attachClientServer, executeAutomationCommand } from '../src/clientLink.js';
import { openAutomationSession } from '../index.js';
import { SitePluginRunner } from '../src/sitePluginRunner.js';
import { AutomationRunner } from '../src/automation.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-lanes-'));
const previousHome = process.env.BROWSERCTRL_HOME;
process.env.BROWSERCTRL_HOME = home;
const state = new BrokerState({ version: 'test', startedAt: Date.now(), host: 'fixture', extensionPort: 0, clientPort: 0 });
class Socket extends EventEmitter {
  readyState = 1;
  sent = [];
  send(raw) { this.sent.push(JSON.parse(raw)); }
  receive(message) { this.emit('message', Buffer.from(JSON.stringify(message))); }
  close(code = 1000, reason = 'test') { this.readyState = 3; this.emit('close', code, reason); }
  commands() { return this.sent.filter(m => m.type === 'COMMAND'); }
}
const providers = new EventEmitter();
const clients = new EventEmitter();
attachExtensionServer(providers, state, { extensionToken: 'fixture' });
attachClientServer(clients, state, { token: 'fixture' });
const connect = (id, profile = {}) => {
  const ws = new Socket();
  providers.emit('connection', ws, { headers: {}, socket: { remoteAddress: 'fixture', remotePort: 0 } });
  ws.receive({ type: 'CLIENT_HELLO', pairingToken: 'fixture', clientId: id, ...(id === 'real' ? {} : { provider: { providerType: 'playwright', executionMode: 'headless', protocolVersion: 2, providerId: id, ...profile } }) });
  return ws;
};
const attachClient = () => {
  const client = new Socket();
  clients.emit('connection', client, {});
  client.receive({ type: 'HELLO', token: 'fixture' });
  const welcome = client.sent.find(m => m.type === 'WELCOME');
  return { client, session: state.getSession(welcome.sessionId) };
};
const reply = (ws, id, payload = { success: true }) => ws.receive({ type: 'RESULT', requestId: id, payload });
// A healthy provider sends before executeAutomationCommand yields, matching multi-provider.mjs.
async function run(session, ws, action, args, payload = { success: true }) {
  const before = ws.commands().length;
  const pending = executeAutomationCommand(state, session, action, args);
  const forwarded = ws.commands().length > before;
  const command = forwarded ? ws.commands().at(-1) : null;
  if (forwarded) reply(ws, command.requestId, payload);
  return { outcome: await pending, command };
}
const page = (tabId, title, origin) => ({
  success: true,
  tabId,
  _pageContext: { tabId, title, url: `${origin}/page`, lane: 'page-supplied' }
});
const SECRET = 'HaikuSecretTitleZZZ';
const flow = {
  flowFormat: 1, executionMode: 'automation-v1', name: 'lane-workflow',
  bindings: { entry: { url: 'https://example.com/record/{{record}}' } },
  guards: [{ tool: 'get_page_text', target: 'entry', args: { selector: '#identity' }, path: 'text', op: 'equals', value: 'account-7' }],
  steps: [{ key: 'save-state', label: 'Save state', tool: 'click_element', target: 'entry', args: { query: 'Save' }, after: [{ tool: 'get_page_text', target: 'entry', args: { selector: '#status' }, path: 'text', op: 'equals', value: 'saved' }] }]
};

try {
  const real = connect('real');
  const { client, session } = attachClient();
  assert.equal([...state.sessions.values()].filter(s => s.providerId === 'real').length, 1);

  // Field repro: create B, then A. A stays the default. Explicit B routes to B.
  const createdB = await run(session, real, 'create_tab_and_wait', {}, { success: true, tabId: 20, boundTabId: 20 });
  assert.equal(createdB.command.action, 'CREATE_TAB');
  assert.equal(createdB.command.brokerSession.lane, undefined);
  assert.equal(createdB.command.args.lane, undefined);
  assert.equal(createdB.outcome._pageContext.tabId, 20);
  assert.equal(createdB.outcome._pageContext.lane, '');
  assert.equal(session.boundTabId, 20);
  const createdA = await run(session, real, 'create_tab_and_wait', {}, { success: true, tabId: 42, boundTabId: 42 });
  assert.equal(session.boundTabId, 42);
  assert.equal(session.boundReason, 'created tab');
  assert.equal(state.leasesFor('real').get(20).sessionId, session.sessionId);
  assert.equal(state.leasesFor('real').get(42).sessionId, session.sessionId);

  const readB = await run(session, real, 'evaluate_script', { tabId: 20, expression: '1' }, page(20, 'DefaultTwentyTitle', 'https://twenty.example'));
  assert.equal(readB.outcome.success, true);
  assert.equal(readB.command.action, 'EVALUATE_SCRIPT');
  assert.equal(readB.command.args.tabId, 20);
  assert.equal(readB.outcome._pageContext.tabId, 20);
  assert.equal(readB.outcome._pageContext.lane, '');
  assert.equal(readB.outcome._pageContext.lane === 'page-supplied', false);
  assert.equal(session.boundTabId, 42, 'explicit tabId must not retarget the default');
  assert.equal(session.boundReason, 'created tab');
  await run(session, real, 'evaluate_script', { tabId: 42, expression: '1' }, page(42, 'DefaultFortyTwoTitle', 'https://forty.example'));

  // Bug 1.2: a numeric string of the bound real tab is that tab, for every tool.
  const keyed = await run(session, real, 'press_key', { tabId: '42', key: 'Enter' }, { success: true, _pageContext: { title: 'DefaultFortyTwoTitle', url: 'https://forty.example/page' } });
  assert.equal(keyed.outcome.code, undefined);
  assert.equal(keyed.command.action, 'KEY');
  assert.equal(keyed.command.tabId, 42);
  assert.equal(keyed.command.args.tabId, 42);
  assert.equal(keyed.outcome._pageContext.tabId, 42);
  assert.equal(keyed.outcome._pageContext.lane, '');
  const captured = await run(session, real, 'capture_at_viewport', { tabId: '42', viewport: 'desktop' }, { success: true });
  assert.equal(captured.command.action, 'CAPTURE_AT_VIEWPORT');
  assert.equal(captured.command.args.tabId, 42);
  assert.equal(captured.outcome._pageContext.lane, '');
  assert.equal(session.boundTabId, 42);

  const unleased = await run(session, real, 'evaluate_script', { tabId: 701, expression: '1' });
  assert.equal(unleased.command, null);
  assert.equal(unleased.outcome.code, 'SESSION_TAB_MISMATCH');
  assert.equal(unleased.outcome.error, 'session is bound to tab 42; requested tab 701 is not leased to this session');
  const unleasedString = await run(session, real, 'press_key', { tabId: '701', key: 'Enter' });
  assert.equal(unleasedString.command, null);
  assert.equal(unleasedString.outcome.code, 'SESSION_TAB_MISMATCH');

  // Two tabs in one lane with a default are not a guess: untargeted uses the default.
  const untargeted = await run(session, real, 'evaluate_script', { expression: '1' }, { success: true });
  assert.equal(untargeted.command.args.tabId, 42);

  client.receive({ type: 'USE_TAB', requestId: 'use-20', tabId: 20 });
  assert.equal(client.sent.find(m => m.requestId === 'use-20').payload.success, true);
  assert.equal(session.boundTabId, 20);
  assert.equal(session.boundReason, 'use_tab');
  const afterUse = await run(session, real, 'evaluate_script', { expression: '1' }, { success: true });
  assert.equal(afterUse.command.args.tabId, 20);
  const explicitOld = await run(session, real, 'evaluate_script', { tabId: 42, expression: '1' }, { success: true });
  assert.equal(explicitOld.command.args.tabId, 42);
  assert.equal(session.boundTabId, 20, 'explicit use of the other owned tab leaves the default');
  client.receive({ type: 'USE_TAB', requestId: 'use-42', tabId: 42 });
  assert.equal(session.boundTabId, 42);

  const badLane = await run(session, real, 'press_key', { lane: `${'a'.repeat(65)}`, key: 'Enter' });
  assert.equal(badLane.command, null);
  assert.equal(badLane.outcome.code, 'INVALID_ARGS');
  const namedDefault = await run(session, real, 'create_tab_and_wait', { lane: 'default' }, { success: true, tabId: 90 });
  assert.equal(namedDefault.command.brokerSession.lane, 'default');
  assert.notEqual(session.boundTabId, 90, 'the lane name "default" is not the default lane');
  client.receive({ type: 'RELEASE_TAB', requestId: 'rel-90', tabId: 90, lane: 'default' });
  assert.equal(client.sent.find(m => m.requestId === 'rel-90').payload.success, true);
  assert.equal(state.leasesFor('real').has(90), false);

  // Named lanes. Creating crowns that lane's default and does not move the session default.
  const sonnet = await run(session, real, 'create_tab_and_wait', { lane: 'sonnet' }, { success: true, tabId: 5 });
  assert.equal(sonnet.command.brokerSession.lane, 'sonnet');
  assert.equal(sonnet.command.args.lane, undefined);
  assert.equal(sonnet.outcome._pageContext.lane, 'sonnet');
  assert.equal(sonnet.outcome._pageContext.tabId, 5);
  assert.equal(session.boundTabId, 42);
  await run(session, real, 'evaluate_script', { tabId: 5, lane: 'sonnet', expression: '1' }, page(5, 'SonnetFiveTitle', 'https://sonnet.example'));
  const sonnetSecond = await run(session, real, 'create_tab_and_wait', { lane: 'sonnet' }, { success: true, tabId: 7 });
  assert.equal(state.liveDefault(session, 'sonnet'), 7);
  client.receive({ type: 'RELEASE_TAB', requestId: 'rel-7', tabId: 7, lane: 'sonnet' });
  assert.equal(state.liveDefault(session, 'sonnet'), null, 'releasing the default does not promote the other tab');
  assert.equal(state.leasesFor('real').has(5), true);

  // Exactly one held tab and no default: use it, do not crown it.
  const onlyOne = await run(session, real, 'evaluate_script', { lane: 'sonnet', expression: '1' }, { success: true });
  assert.equal(onlyOne.command.args.tabId, 5);
  assert.equal(state.liveDefault(session, 'sonnet'), null);
  state.leaseTab({ tabId: 8, sessionId: session.sessionId, explicit: true, lane: 'sonnet' });
  state.leasesFor('real').get(8).title = 'SonnetEightTitle';
  state.leasesFor('real').get(8).origin = 'https://sonnet.example';
  const ambiguousLane = await run(session, real, 'evaluate_script', { lane: 'sonnet', expression: '1' });
  assert.equal(ambiguousLane.command, null);
  assert.equal(ambiguousLane.outcome.code, 'TAB_AMBIGUOUS');
  assert.match(ambiguousLane.outcome.error, /no default/);
  assert.deepEqual(ambiguousLane.outcome.tabs.map(t => t.tabId), [5, 8]);
  assert.deepEqual(ambiguousLane.outcome.tabs.map(t => t.title), ['SonnetFiveTitle', 'SonnetEightTitle']);
  assert.equal(ambiguousLane.outcome._pageContext.lane, 'sonnet');
  assert.equal(ambiguousLane.outcome._pageContext.tabId, undefined);
  assert.equal(state.liveDefault(session, 'sonnet'), null);

  const haiku = await run(session, real, 'create_tab_and_wait', { lane: 'haiku' }, { success: true, tabId: 6 });
  assert.equal(haiku.outcome._pageContext.lane, 'haiku');
  await run(session, real, 'evaluate_script', { tabId: 6, lane: 'haiku', expression: '1' }, page(6, SECRET, 'https://haiku.example'));
  assert.equal(state.leasesFor('real').get(6).title, SECRET);

  // Default lane refuses to guess once any other lane of this session holds a tab.
  const crossed = await run(session, real, 'evaluate_script', { expression: '1' });
  assert.equal(crossed.command, null);
  assert.equal(crossed.outcome.code, 'TAB_AMBIGUOUS');
  assert.match(crossed.outcome.error, /more than one lane/);
  assert.deepEqual(crossed.outcome.tabs.map(t => t.tabId), [20, 42]);
  assert.deepEqual(crossed.outcome.tabs.map(t => t.title), ['DefaultTwentyTitle', 'DefaultFortyTwoTitle']);
  const crossedJson = JSON.stringify(crossed.outcome);
  assert.equal(crossedJson.includes(SECRET), false);
  assert.equal(crossedJson.includes('SonnetFiveTitle'), false);
  assert.equal(crossedJson.includes('haiku.example'), false);

  const haikuUntargeted = await run(session, real, 'evaluate_script', { lane: 'haiku', expression: '1' }, { success: true });
  assert.equal(haikuUntargeted.command.args.tabId, 6);
  assert.equal(haikuUntargeted.outcome._pageContext.lane, 'haiku');
  assert.equal(haikuUntargeted.outcome._pageContext.tabId, 6);
  const mismatch = await run(session, real, 'evaluate_script', { lane: 'haiku', tabId: 5, expression: '1' });
  assert.equal(mismatch.command, null);
  assert.equal(mismatch.outcome.code, 'LANE_TAB_MISMATCH');
  assert.match(mismatch.outcome.error, /lane sonnet/);
  assert.equal(mismatch.outcome.leaseConflict.owningLane, 'sonnet');
  assert.equal(mismatch.outcome.leaseConflict.requestedLane, 'haiku');
  const mismatchJson = JSON.stringify(mismatch.outcome);
  assert.equal(mismatchJson.includes(SECRET), false);
  assert.equal(mismatchJson.includes('SonnetFiveTitle'), false);
  assert.equal(mismatchJson.includes('sonnet.example'), false);
  assert.equal(mismatchJson.includes('https://'), false);
  const emptyLane = await run(session, real, 'evaluate_script', { lane: 'other', expression: '1' });
  assert.equal(emptyLane.outcome.code, 'TAB_AMBIGUOUS');
  assert.match(emptyLane.outcome.error, /create_tab/);
  assert.deepEqual(emptyLane.outcome.tabs, []);
  assert.equal(JSON.stringify(emptyLane.outcome).includes(SECRET), false);

  client.receive({ type: 'USE_TAB', requestId: 'use-5', tabId: 5, lane: 'sonnet' });
  assert.equal(client.sent.find(m => m.requestId === 'use-5').payload.success, true);
  assert.equal(state.liveDefault(session, 'sonnet'), 5);
  assert.equal(session.boundTabId, 42);
  const sonnetNow = await run(session, real, 'evaluate_script', { lane: 'sonnet', expression: '1' }, { success: true });
  assert.equal(sonnetNow.command.args.tabId, 5);
  const sonnetExplicit = await run(session, real, 'evaluate_script', { lane: 'sonnet', tabId: 8, expression: '1' }, { success: true });
  assert.equal(sonnetExplicit.command.args.tabId, 8);
  assert.equal(state.liveDefault(session, 'sonnet'), 5);

  client.receive({ type: 'LIST_LANES', requestId: 'lanes' });
  const listed = client.sent.find(m => m.requestId === 'lanes').payload.lanes;
  assert.equal(listed[0].lane, '');
  assert.equal(listed.find(l => l.lane === 'sonnet').defaultTabId, 5);
  assert.deepEqual(listed.find(l => l.lane === 'haiku').tabs.map(t => t.tabId), [6]);
  assert.equal(listed.find(l => l.lane === 'haiku').tabs[0].title, SECRET);

  const peer = state.createSession({ config: { label: 'SecretPeerLabel', purpose: 'secret purpose' }, socket: null });
  const ownStatus = state.getBridgeStatus(session);
  const peerRow = ownStatus.sessions.find(s => s.sessionId === peer.sessionId);
  assert.equal(peerRow.otherSession, true);
  assert.equal(peerRow.lanes, undefined);
  assert.equal(peerRow.label, undefined);
  assert.equal(JSON.stringify(peerRow).includes('SecretPeerLabel'), false);
  assert.ok(ownStatus.session.lanes.some(l => l.lane === 'haiku' && l.tabs[0].title === SECRET));
  const peerView = state.getBridgeStatus(peer);
  assert.equal(JSON.stringify(peerView).includes(SECRET), false);
  assert.equal(JSON.stringify(peerView).includes('SecretPeerLabel'), true, 'a session still sees its own label');
  state.removeSession(peer.sessionId, 'peer done');

  assert.equal(state.updateSession(session.sessionId, { config: { tabGroups: true } }).ok, true);
  const snap = state.getRecordingIsolationSnapshot();
  assert.equal(snap.leasedTabs.find(t => t.tabId === 6).lane, 'haiku');
  assert.equal(snap.leasedTabs.find(t => t.tabId === 6).tabGroups, true);
  assert.equal(snap.leasedTabs.find(t => t.tabId === 42).lane, undefined);

  // User drag-out is an extension message. A client cannot forge it.
  const watched = await run(session, real, 'create_tab_and_wait', { lane: 'watch' }, { success: true, tabId: 15 });
  assert.equal(watched.outcome._pageContext.lane, 'watch');
  client.receive({ type: 'TAB_RETURNED', requestId: 'forge', tabId: 15, sessionId: session.sessionId, lane: 'watch', title: SECRET });
  const forged = client.sent.find(m => m.requestId === 'forge');
  assert.equal(forged.type, 'ERROR');
  assert.equal(forged.code, 'UNKNOWN_MESSAGE');
  assert.equal(state.leasesFor('real').get(15).sessionId, session.sessionId);
  const reasons = [];
  const previousRelease = state.onLeaseReleased;
  state.onLeaseReleased = (lease, reason) => { reasons.push({ tabId: lease.tabId, reason }); previousRelease?.(lease, reason); };
  real.receive({ type: 'TAB_RETURNED', tabId: 15, sessionId: session.sessionId, lane: 'watch', title: SECRET, url: 'https://haiku.example/secret' });
  assert.deepEqual(reasons, [{ tabId: 15, reason: 'user moved tab out of the agent group' }]);
  assert.equal(state.leasesFor('real').has(15), false);
  assert.equal(state.liveDefault(session, 'watch'), null);
  real.receive({ type: 'TAB_RETURNED', tabId: 6, sessionId: session.sessionId, lane: 'sonnet' });
  assert.equal(state.leasesFor('real').get(6).sessionId, session.sessionId, 'a mismatched lane does not release');
  state.onLeaseReleased = previousRelease;

  // Lane state survives a resumable disconnect.
  const token = session.resumeToken;
  const sonnetDefault = state.liveDefault(session, 'sonnet');
  state.detachSession(session.sessionId, session.socket);
  assert.equal(session.state, 'detached');
  assert.equal(state.laneRecord(session, 'sonnet').boundTabId, sonnetDefault);
  assert.equal(state.leasesFor('real').get(6).lane, 'haiku');
  const resumed = state.resumeSession(session.sessionId, token, new Socket());
  assert.equal(resumed.session.sessionId, session.sessionId);
  assert.equal(session.state, 'attached');
  const afterResume = await run(session, real, 'evaluate_script', { lane: 'haiku', expression: '1' }, { success: true });
  assert.equal(afterResume.command.args.tabId, 6);

  // Site plugins inherit the call lane and refuse another lane without its title.
  session.capabilities = { supportedTools: ['resolve_descriptor', 'list_tabs', 'inspect_element', 'read_field_value'] };
  const pluginCalls = [];
  const runner = new SitePluginRunner({
    state,
    store: {
      list: () => ({ plugins: [] }),
      active: () => ({
        revision: 1,
        digest: 'digest',
        definition: {
          id: 'demo',
          siteScope: ['https://example.com'],
          verbs: { ping: { params: {}, steps: [], guards: [], postconditions: [], identityElements: [] } }
        }
      }),
      saveRun: () => {}
    },
    command: async (_session, tool, args) => {
      pluginCalls.push({ tool, lane: args?.lane });
      if (tool === 'list_tabs') {
        return { success: true, tabs: [{ id: 5, url: 'https://example.com/sonnet' }, { id: 6, url: 'https://example.com/haiku' }] };
      }
      return { success: true };
    }
  });
  const catalog = await runner.op('list_site_verbs', { lane: 'sonnet', tabId: 5 }, session);
  assert.equal(catalog.success, true);
  assert.equal(pluginCalls.at(-1).tool, 'list_tabs');
  assert.equal(pluginCalls.at(-1).lane, 'sonnet');
  assert.equal(session.invocationLane, undefined);
  const refused = await runner.op('run_site_verb', { lane: 'sonnet', pluginId: 'demo', verb: 'ping', tabId: 6, params: {} }, session);
  assert.equal(refused.code, 'LANE_TAB_MISMATCH');
  assert.match(refused.error, /lane haiku/);
  assert.equal(JSON.stringify(refused).includes(SECRET), false);
  assert.equal(session.invocationLane, undefined);
  const allowed = await runner.op('run_site_verb', { lane: 'haiku', pluginId: 'demo', verb: 'ping', tabId: 6, params: {} }, session);
  assert.equal(allowed.success, true);
  assert.ok(pluginCalls.filter(c => c.tool === 'list_tabs').every(c => c.lane === 'sonnet' || c.lane === 'haiku'));

  // Automations: a free tab is leased to the new session; a same-lane tab is delegated; another lane is refused.
  const free = openAutomationSession(state, { flow: { name: 'free' }, bindings: { main: { tabId: 110 } }, callerSessionId: session.sessionId, callerLane: 'sonnet' });
  assert.equal(state.leasesFor('real').get(110).sessionId, free.sessionId);
  state.removeSession(free.sessionId, 'free tab done');
  assert.equal(state.leasesFor('real').has(110), false);

  state.leaseTab({ tabId: 80, sessionId: session.sessionId, explicit: true, lane: 'sonnet' });
  state.setLaneDefault(session, 'sonnet', 80, 'created tab');
  state.leaseTab({ tabId: 82, sessionId: session.sessionId, explicit: true, lane: 'haiku' });
  state.leasesFor('real').get(82).title = SECRET;
  const delegated = openAutomationSession(state, { flow: { name: 'keep' }, bindings: { main: { tabId: 80 } }, callerSessionId: session.sessionId, callerLane: 'sonnet' });
  assert.equal(state.leasesFor('real').get(80).sessionId, session.sessionId);
  assert.equal(delegated.delegatedFrom, session.sessionId);
  assert.equal(delegated.delegatedLane, 'sonnet');
  assert.equal(delegated.delegatedTabIds.has(80), true);
  const delegatedCall = await run(delegated, real, 'evaluate_script', { tabId: 80, expression: '1' }, { success: true });
  assert.equal(delegatedCall.command.args.tabId, 80);
  assert.equal(state.leasesFor('real').get(80).sessionId, session.sessionId);
  assert.equal(state.liveDefault(session, 'sonnet'), 80);
  assert.equal(delegated.boundTabId, null);
  const stolen = await run(delegated, real, 'evaluate_script', { tabId: 82, expression: '1' });
  assert.equal(stolen.command, null);
  assert.equal(stolen.outcome.code, 'TAB_LEASED_TO_OTHER_SESSION');
  assert.equal(state.leasesFor('real').get(82).sessionId, session.sessionId);
  assert.equal(JSON.stringify(stolen.outcome).includes(SECRET), false);
  state.removeSession(delegated.sessionId, 'delegated done');
  assert.equal(state.getSession(session.sessionId).sessionId, session.sessionId);

  let thrown;
  try {
    openAutomationSession(state, { flow: { name: 'nope' }, bindings: { main: { tabId: 82 } }, callerSessionId: session.sessionId, callerLane: 'sonnet' });
  } catch (error) { thrown = error; }
  assert.equal(thrown.code, 'LANE_TAB_MISMATCH');
  assert.match(thrown.message, /lane haiku/);
  assert.equal(JSON.stringify(thrown.message).includes(SECRET), false);
  assert.equal(state.getSession(session.sessionId).sessionId, session.sessionId);
  assert.equal([...state.sessions.values()].some(s => s.config?.label === 'Automation: nope'), false);

  const autoDir = fs.mkdtempSync(path.join(home, 'auto-'));
  const calls = [];
  const autos = new AutomationRunner({
    dir: autoDir,
    store: { async get() { return { flow: JSON.parse(JSON.stringify(flow)) }; } },
    openSession: run => openAutomationSession(state, run),
    closeSession: auto => { if (auto) state.removeSession(auto.sessionId, 'automation finished'); },
    execute: async (_auto, tool, args) => {
      calls.push({ tool, tabId: args.tabId });
      if (tool === 'get_page_snapshot') return { success: true, _pageContext: { url: 'https://example.com/record/7' } };
      if (tool === 'get_page_text') return { success: true, text: args.selector === '#identity' ? 'account-7' : 'saved' };
      return { success: true };
    }
  });
  const preview = (await autos.op('preview', { name: flow.name, params: { record: '7' }, tabs: { entry: 80 } })).run;
  await autos.op('start', { runId: preview.runId, digest: preview.digest, authorize: true }, { providerId: 'real', callerSessionId: session.sessionId, callerLane: 'sonnet' });
  for (let i = 0; i < 1000 && autos.active.has(preview.runId); i++) await new Promise(r => setTimeout(r, 10));
  const finished = autos.get(preview.runId);
  assert.equal(finished.state, 'completed');
  assert.equal(finished.callerLane, 'sonnet');
  assert.ok(calls.length > 0);
  assert.ok(calls.every(c => c.tabId === 80));
  assert.equal(state.leasesFor('real').get(80).sessionId, session.sessionId);

  state.leasesFor('real').get(6).title = SECRET;
  const blockedPreview = (await autos.op('preview', { name: flow.name, params: { record: '7' }, tabs: { entry: 6 } })).run;
  await autos.op('start', { runId: blockedPreview.runId, digest: blockedPreview.digest, authorize: true }, { providerId: 'real', callerSessionId: session.sessionId, callerLane: 'sonnet' });
  for (let i = 0; i < 1000 && autos.active.has(blockedPreview.runId); i++) await new Promise(r => setTimeout(r, 10));
  const blocked = autos.get(blockedPreview.runId);
  assert.equal(blocked.state, 'blocked');
  assert.match(blocked.error, /LANE_TAB_MISMATCH/);
  assert.match(blocked.error, /lane haiku/);
  assert.equal(JSON.stringify(blocked).includes(SECRET), false);
  assert.equal(state.getSession(session.sessionId).sessionId, session.sessionId);

  // Headless uses the same lane rules and still rejects raw or numeric-string native ids.
  const head = connect('lanes-headless', { supportedTools: ['create_tab', 'create_tab_and_wait', 'evaluate_script', 'press_key', 'capture_at_viewport', 'list_tabs'] });
  const owner = state.createSession({ config: { browser: 'lanes-headless' }, socket: null });
  const headA = await run(owner, head, 'create_tab_and_wait', { lane: 'sonnet' }, { success: true, tabId: 7, _pageContext: { tabId: 7, title: 'HeadlessSonnet', url: 'https://head-sonnet.example/page' } });
  assert.match(headA.outcome.tabId, /^h:/);
  assert.equal(headA.outcome._pageContext.tabId, headA.outcome.tabId);
  assert.equal(headA.outcome._pageContext.lane, 'sonnet');
  assert.equal(headA.command.args.tabId, undefined);
  assert.equal(state.liveDefault(owner, 'sonnet'), 7);
  const headC = await run(owner, head, 'create_tab_and_wait', { lane: 'sonnet' }, { success: true, tabId: 9 });
  assert.equal(state.liveDefault(owner, 'sonnet'), 9, 'a later create in the same lane becomes its default');
  assert.equal(state.leasesFor(owner.providerId).has(7), true);
  const headB = await run(owner, head, 'create_tab_and_wait', { lane: 'haiku' }, { success: true, tabId: 8, _pageContext: { tabId: 8, title: 'HeadlessHaikuSecret', url: 'https://head-haiku.example/page' } });
  // The create result is noted before the lease exists, so a follow-up stores the title.
  await run(owner, head, 'evaluate_script', { tabId: headB.outcome.tabId, lane: 'haiku', expression: '1' }, { success: true, tabId: 8, _pageContext: { tabId: 8, title: 'HeadlessHaikuSecret', url: 'https://head-haiku.example/page' } });
  const headCount = head.commands().length;
  const headString = await run(owner, head, 'press_key', { tabId: '8', key: 'Enter', lane: 'haiku' });
  const headNative = await run(owner, head, 'capture_at_viewport', { tabId: 8, lane: 'haiku' });
  assert.equal(headString.outcome.code, 'INVALID_TAB_HANDLE');
  assert.equal(headNative.outcome.code, 'INVALID_TAB_HANDLE');
  assert.equal(headString.command, null);
  assert.equal(headNative.command, null);
  assert.equal(head.commands().length, headCount);
  const headRoute = await run(owner, head, 'evaluate_script', { tabId: headA.outcome.tabId, lane: 'sonnet', expression: '1' }, { success: true, tabId: 7 });
  assert.equal(headRoute.command.args.tabId, 7);
  assert.equal(headRoute.outcome._pageContext.tabId, headA.outcome.tabId);
  assert.equal(state.liveDefault(owner, 'sonnet'), 9, 'explicit tabId does not move the lane default');
  const headCross = await run(owner, head, 'evaluate_script', { tabId: headB.outcome.tabId, lane: 'sonnet', expression: '1' });
  assert.equal(headCross.command, null);
  assert.equal(headCross.outcome.code, 'LANE_TAB_MISMATCH');
  assert.equal(JSON.stringify(headCross.outcome).includes('HeadlessHaikuSecret'), false);
  state.setLaneDefault(owner, 'sonnet', null, null);
  const headAmbiguous = await run(owner, head, 'evaluate_script', { lane: 'sonnet', expression: '1' });
  assert.equal(headAmbiguous.outcome.code, 'TAB_AMBIGUOUS');
  assert.deepEqual(headAmbiguous.outcome.tabs.map(t => t.tabId).sort(), [headA.outcome.tabId, headC.outcome.tabId].sort());
  assert.equal(JSON.stringify(headAmbiguous.outcome).includes('HeadlessHaikuSecret'), false);
  head.receive({ type: 'TAB_RETURNED', tabId: 6, sessionId: session.sessionId, lane: 'haiku' });
  assert.equal(state.leasesFor('real').get(6).sessionId, session.sessionId, 'a headless socket cannot return a real tab');

  const released = state.adminReleaseSessionLeases(session.sessionId, 'user release');
  assert.ok(released.length >= 1);
  assert.equal([...state.leasesFor('real').values()].some(l => l.sessionId === session.sessionId), false);
  assert.equal(state.liveDefault(session, 'sonnet'), null);
  assert.equal(state.liveDefault(session, ''), null);
  assert.equal(state.getSession(session.sessionId).sessionId, session.sessionId);
  const ended = state.endSessionByUser(session.sessionId);
  assert.equal(ended.ok, true);
  assert.equal(state.getSession(session.sessionId), null);
  assert.equal([...state.leasesFor('real').values()].some(l => l.sessionId === session.sessionId), false);
  state.removeSession(owner.sessionId, 'headless done');

  console.log('lanes: PASS (multi-tab routing, lane isolation, ambiguity, resume, cleanup, handles, plugins, automation)');
} finally {
  if (previousHome === undefined) delete process.env.BROWSERCTRL_HOME;
  else process.env.BROWSERCTRL_HOME = previousHome;
}
