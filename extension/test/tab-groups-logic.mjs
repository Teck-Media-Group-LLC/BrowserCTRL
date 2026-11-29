// Deterministic tab-group reconciliation coverage extracted from the MV3
// worker. This uses an in-memory Chrome API: no browser profile is required.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const start = source.indexOf('  // Tab grouping is deliberately a presentation layer over broker leases.');
const end = source.indexOf('  function noteLocalAgentCommand', start);
assert.ok(start >= 0 && end > start, 'tab-group implementation section is present');
const definitions = source.slice(start, end);

function makeChrome(initialTabs) {
  const tabs = new Map(initialTabs.map((tab) => [tab.id, { groupId: -1, pinned: false, ...tab }]));
  const groupUpdates = [];
  const groupCalls = [];
  const storage = {};
  let nextGroupId = 100;
  let queryFailures = 0;
  const clone = (tab) => tab && { ...tab };

  const chrome = {
    storage: {
      session: {
        async get(keys) {
          const out = {};
          for (const key of keys || []) out[key] = storage[key];
          return out;
        },
        async set(values) { Object.assign(storage, values); }
      }
    },
    tabs: {
      async query() {
        if (queryFailures > 0) {
          queryFailures -= 1;
          throw new Error('transient tabs.query failure');
        }
        return [...tabs.values()].map(clone);
      },
      async get(tabId) { return clone(tabs.get(tabId)); },
      async group({ tabIds, groupId, createProperties }) {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        const members = ids.map((id) => tabs.get(id));
        assert.ok(members.every(Boolean), 'only existing tabs are grouped');
        const windowId = members[0].windowId;
        assert.ok(members.every((tab) => tab.windowId === windowId), 'Chrome groups never span windows');
        if (createProperties) assert.equal(createProperties.windowId, windowId, 'new groups explicitly use the tab window');
        const id = Number.isInteger(groupId) ? groupId : nextGroupId++;
        for (const tab of members) tab.groupId = id;
        groupCalls.push({ ids, groupId: id, createProperties });
        return id;
      },
      async ungroup(tabIds) {
        for (const id of (Array.isArray(tabIds) ? tabIds : [tabIds])) {
          const tab = tabs.get(id);
          if (tab) tab.groupId = -1;
        }
      }
    },
    tabGroups: {
      async update(groupId, changes) { groupUpdates.push({ groupId, ...changes }); }
    }
  };
  return { chrome, tabs, groupCalls, groupUpdates, storage, failNextQuery: () => { queryFailures += 1; } };
}

function makeHarness(chrome, { permission = 'granted', snapshot, recordingTabs = [] } = {}) {
  let latestSnapshot = snapshot;
  const recorded = new Set(recordingTabs);
  const run = new Function('chrome', 'api', 'recordingIsolationFresh', 'recIncludesTab', 'activeRecording', 'publishUiState', 'refreshOwnershipPresentation', 'loadRecState', `
    let latestRecordingIsolation = latestSnapshot;
    let tabGroupsPermission = initialPermission;
    ${definitions}
    return {
      reconcileTabGroupsNow,
      clearManagedTabGroupsNow,
      tabGroupPresentationStatus,
      owned: () => serializableTabGroupOwnership(),
      setSnapshot(value) { latestRecordingIsolation = value; },
      setPermission(value) { tabGroupsPermission = value; }
    };
  `);
  // These identifiers are captured by the extracted worker section.
  globalThis.latestSnapshot = latestSnapshot;
  globalThis.initialPermission = permission;
  const harness = run(
    chrome,
    chrome,
    () => latestSnapshot?.ownershipKnown === true,
    (_rec, tabId) => recorded.has(tabId),
    () => ({ id: 'human-recording' }),
    () => {},
    () => {},
    async () => {}
  );
  // The Function body cannot close over its caller. Feed later snapshots
  // through a small wrapper that keeps its own worker-local variable current.
  const setSnapshot = harness.setSnapshot;
  harness.setSnapshot = (value) => {
    latestSnapshot = value;
    setSnapshot(value);
  };
  return harness;
}

const snapshot = (leasedTabs) => ({
  epoch: 'groups-test', revision: 1, issuedAt: Date.now(), receivedAt: Date.now(), ownershipKnown: true, leasedTabs
});
const lease = (tabId, sessionId, label, tabGroups = true) => ({ tabId, sessionId, label, tabGroups });

// Two opt-in agents get separate groups in the same window, and one agent
// gets a second group in another window. Human groups and recording tabs stay
// untouched even when the broker claims the same tab.
{
  const env = makeChrome([
    { id: 1, windowId: 10 }, { id: 2, windowId: 20 }, { id: 3, windowId: 10 },
    { id: 4, windowId: 10, groupId: 44 }, { id: 5, windowId: 10 }, { id: 6, windowId: 10 }
  ]);
  const h = makeHarness(env.chrome, {
    recordingTabs: [5],
    snapshot: snapshot([lease(1, 'agent-a', 'Research'), lease(2, 'agent-a', 'Research'), lease(3, 'agent-b', 'Writer'), lease(4, 'agent-a', 'Research'), lease(5, 'agent-b', 'Writer')])
  });
  await h.reconcileTabGroupsNow();
  assert.equal(env.groupCalls.length, 3, 'one BrowserCTRL group per session/window');
  assert.equal(env.tabs.get(4).groupId, 44, 'pre-existing human group is never adopted');
  assert.equal(env.tabs.get(5).groupId, -1, 'recording-scope tab is never grouped');
  assert.equal(env.tabs.get(6).groupId, -1, 'unleased human tab is never grouped');
  assert.equal(new Set([env.tabs.get(1).groupId, env.tabs.get(2).groupId, env.tabs.get(3).groupId]).size, 3);
  assert.ok(env.groupUpdates.every((update) => update.title.startsWith('BrowserCTRL · ')), 'new groups receive deterministic session labels');

  // A release cleans only BrowserCTRL's exact member. Human tab 6 joined to
  // the group after creation and must remain there.
  const aWindowOne = env.tabs.get(1).groupId;
  env.tabs.get(6).groupId = aWindowOne;
  h.setSnapshot(snapshot([lease(3, 'agent-b', 'Writer')]));
  await h.reconcileTabGroupsNow();
  assert.equal(env.tabs.get(1).groupId, -1, 'released session tab is ungrouped');
  assert.equal(env.tabs.get(2).groupId, -1, 'released tab in another window is ungrouped');
  assert.equal(env.tabs.get(6).groupId, aWindowOne, 'unrelated human group member is preserved');
  assert.notEqual(env.tabs.get(3).groupId, -1, 'remaining session stays grouped');

  // Disconnect cleanup removes only the last recorded BrowserCTRL addition.
  await h.clearManagedTabGroupsNow('test disconnect');
  assert.equal(env.tabs.get(3).groupId, -1, 'disconnect cleanup releases BrowserCTRL tab');
  assert.equal(env.tabs.get(4).groupId, 44, 'disconnect cleanup leaves human group alone');
  assert.equal(env.tabs.get(6).groupId, aWindowOne, 'disconnect cleanup leaves human-added member alone');
}

// A denied optional permission is a badge-only fallback: reconciliation must
// retain ownership metadata for later cleanup but must not call tabs.group.
{
  const env = makeChrome([{ id: 11, windowId: 30 }]);
  const h = makeHarness(env.chrome, { permission: 'denied', snapshot: snapshot([lease(11, 'agent-c', 'Denied')]) });
  await h.reconcileTabGroupsNow();
  assert.equal(env.groupCalls.length, 0, 'denied permission never groups tabs');
  assert.equal(h.tabGroupPresentationStatus().state, 'permission_denied');
}

// A transient query failure must retain durable ownership metadata. Otherwise
// a later release could leave a BrowserCTRL-created group stranded.
{
  const env = makeChrome([{ id: 21, windowId: 40 }]);
  const h = makeHarness(env.chrome, { snapshot: snapshot([lease(21, 'agent-d', 'Transient')]) });
  await h.reconcileTabGroupsNow();
  assert.equal(h.owned().records.length, 1);
  h.setPermission('denied');
  env.failNextQuery();
  await h.reconcileTabGroupsNow();
  assert.equal(h.owned().records.length, 1, 'query failure retains exact cleanup ownership');
  assert.equal(h.tabGroupPresentationStatus().lastError, 'Could not read tabs; retained BrowserCTRL group ownership.');
}

const COLORS = ['blue', 'cyan', 'green', 'grey', 'orange', 'pink', 'purple', 'red', 'yellow'];

// One group per session + lane + window. A missing lane keeps the session label.
// Released tabs leave; an empty group is removed; the lane color does not change.
{
  const env = makeChrome([
    { id: 1, windowId: 10 }, { id: 2, windowId: 10 }, { id: 3, windowId: 10 },
    { id: 4, windowId: 20 }, { id: 8, windowId: 10 }, { id: 9, windowId: 10 }
  ]);
  const row = (tabId, lane) => ({ tabId, sessionId: 'agent-a', label: 'Research', tabGroups: true, ...(lane ? { lane } : {}) });
  const withLanes = snapshot([row(1, 'sonnet'), row(2, 'sonnet'), row(3, 'haiku'), row(4, 'sonnet'), row(8)]);
  const h = makeHarness(env.chrome, { snapshot: withLanes });
  await h.reconcileTabGroupsNow();
  assert.equal(env.tabs.get(1).groupId, env.tabs.get(2).groupId, 'tabs in one lane and window share a group');
  assert.notEqual(env.tabs.get(1).groupId, env.tabs.get(3).groupId, 'another lane gets its own group');
  assert.notEqual(env.tabs.get(1).groupId, env.tabs.get(4).groupId, 'the same lane in another window gets its own group');
  assert.notEqual(env.tabs.get(8).groupId, -1, 'the default lane still groups');
  assert.equal(env.tabs.get(9).groupId, -1, 'a tab with no lease is never grouped');
  assert.ok(env.groupUpdates.some(u => u.title === 'BrowserCTRL · sonnet'));
  assert.ok(env.groupUpdates.some(u => u.title === 'BrowserCTRL · haiku'));
  assert.ok(env.groupUpdates.some(u => u.title === 'BrowserCTRL · Research'), 'no lane still uses the session label');
  const sonnetColors = env.groupUpdates.filter(u => u.title === 'BrowserCTRL · sonnet').map(u => u.color);
  assert.equal(sonnetColors.length, 2);
  assert.equal(sonnetColors[0], sonnetColors[1], 'one lane keeps one color across windows');
  assert.ok(COLORS.includes(sonnetColors[0]));
  assert.equal(new Set([env.tabs.get(1).groupId, env.tabs.get(3).groupId, env.tabs.get(4).groupId, env.tabs.get(8).groupId]).size, 4);

  h.setSnapshot(snapshot([row(1, 'sonnet'), row(3, 'haiku'), row(4, 'sonnet'), row(8)]));
  await h.reconcileTabGroupsNow();
  assert.equal(env.tabs.get(2).groupId, -1, 'a released lane tab leaves the group');
  assert.notEqual(env.tabs.get(1).groupId, -1, 'the lane group stays while a member remains');

  h.setSnapshot(snapshot([row(3, 'haiku'), row(4, 'sonnet'), row(8)]));
  await h.reconcileTabGroupsNow();
  assert.equal(env.tabs.get(1).groupId, -1, 'the last member leaving removes the group');
  assert.equal(h.owned().records.some(r => r.lane === 'sonnet' && r.windowId === 10), false);

  h.setSnapshot(withLanes);
  await h.reconcileTabGroupsNow();
  const recreated = env.groupUpdates.filter(u => u.title === 'BrowserCTRL · sonnet').at(-1).color;
  assert.equal(recreated, sonnetColors[0], 'recreating the lane group keeps its color');
  assert.equal(env.tabs.get(1).groupId, env.tabs.get(2).groupId);
}

// Dragging a tab out is the user taking it back: tell the broker once, and do not regroup.
{
  const env = makeChrome([{ id: 31, windowId: 70 }]);
  const h = makeHarness(env.chrome, {
    snapshot: snapshot([{ tabId: 31, sessionId: 'agent-e', label: 'Drag', tabGroups: true, lane: 'haiku' }])
  });
  await h.reconcileTabGroupsNow();
  assert.notEqual(env.tabs.get(31).groupId, -1);
  env.tabs.get(31).groupId = -1;
  const notices = [];
  globalThis.send = (msg) => notices.push(msg);
  try {
    await h.reconcileTabGroupsNow();
    assert.deepEqual(notices, [{
      type: 'TAB_RETURNED', tabId: 31, sessionId: 'agent-e', lane: 'haiku',
      reason: 'user moved tab out of the agent group'
    }]);
    assert.equal(JSON.stringify(notices).includes('http'), false);
    const calls = env.groupCalls.length;
    await h.reconcileTabGroupsNow();
    assert.equal(notices.length, 1, 'a second reconcile does not notify again');
    assert.equal(env.groupCalls.length, calls, 'a tab the user removed is not put back');
    assert.equal(env.tabs.get(31).groupId, -1);
  } finally {
    delete globalThis.send;
  }
}

// Dropping a lease ungroups the tab without pretending the user dragged it out.
{
  const env = makeChrome([{ id: 32, windowId: 71 }]);
  const h = makeHarness(env.chrome, {
    snapshot: snapshot([{ tabId: 32, sessionId: 'agent-f', label: 'Drop', tabGroups: true, lane: 'sonnet' }])
  });
  await h.reconcileTabGroupsNow();
  const notices = [];
  globalThis.send = (msg) => notices.push(msg);
  try {
    h.setSnapshot(snapshot([]));
    await h.reconcileTabGroupsNow();
    assert.equal(notices.length, 0, 'our own ungroup is not a user take-back');
    assert.equal(env.tabs.get(32).groupId, -1);
    assert.equal(h.owned().records.length, 0);
  } finally {
    delete globalThis.send;
  }
}

// No tab-group API: leave every tab where it is.
{
  const env = makeChrome([{ id: 33, windowId: 72 }]);
  delete env.chrome.tabs.group;
  delete env.chrome.tabGroups;
  const h = makeHarness(env.chrome, {
    snapshot: snapshot([{ tabId: 33, sessionId: 'agent-g', label: 'NoApi', tabGroups: true, lane: 'sonnet' }])
  });
  await h.reconcileTabGroupsNow();
  assert.equal(env.tabs.get(33).groupId, -1);
  assert.equal(h.tabGroupPresentationStatus().state, 'unavailable');
}

console.log('tab-groups-logic: multi-agent windows, lanes, drag-out, recording isolation, ownership cleanup, permission denial, and transient query failures passed');
