// Deterministic isolation regressions extracted from the service worker. They
// exercise the pure admission path without a browser profile or live bridge.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
function section(start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert(a >= 0 && b > a, `missing extraction marker: ${start}`);
  return source.slice(a, b);
}

const isolationDefinitions = section('  function validRecordingIsolation', '  function recordingReservationForStatus');
const makeAdmission = new Function('connectionState', 'latestRecordingIsolation', 'now', 'saveRecState', `
  const REC_ISOLATION_MAX_AGE_MS = 35_000;
  const localAgentCommands = new Map();
  const localAgentCreatedTabs = new Map();
  const Date = { now: () => now };
  ${isolationDefinitions}
  return { recordingIsolationFresh, recCanCapture };
`);

const now = 1_000_000;
const snapshot = (overrides = {}) => ({
  epoch: 'test-epoch', revision: 7, issuedAt: now - 100, receivedAt: now - 50,
  ownershipKnown: true, leasedTabs: [], inFlightTabs: [], ...overrides
});

assert.equal(makeAdmission('ONLINE', snapshot({ issuedAt: now - 35_001 }), now, () => {}).recordingIsolationFresh(), false,
  'a queued old broker snapshot must be stale even when received just now');
assert.equal(makeAdmission('ONLINE', snapshot({ receivedAt: now - 35_001 }), now, () => {}).recordingIsolationFresh(), false,
  'a stale received snapshot must fail closed');
assert.equal(makeAdmission('ONLINE', snapshot({ issuedAt: now + 5_001 }), now, () => {}).recordingIsolationFresh(), false,
  'an implausibly future broker clock must fail closed');

const restartRecording = {
  scope: { tabs: { 101: { tabId: 101 } } },
  isolation: { needsTabRevalidation: true }
};
const restartAdmission = makeAdmission('ONLINE', snapshot(), now, () => {});
assert.equal(restartAdmission.recCanCapture(restartRecording, 101), false,
  'persisted numeric tab ids cannot resume capture after a browser restart');
assert.equal(restartRecording.isolation.pausedReason, 'browser_session_revalidation_required');

const leasedRecording = { scope: { tabs: { 202: { tabId: 202 } } }, isolation: {} };
const leasedAdmission = makeAdmission('ONLINE', snapshot({ leasedTabs: [{ tabId: 202 }] }), now, () => {});
assert.equal(leasedAdmission.recCanCapture(leasedRecording, 202), false,
  'authoritative agent ownership pauses a durable human reservation without removing it');
assert.equal(leasedRecording.scope.tabs[202].tabId, 202,
  'ownership conflicts must never silently delete recording membership');

const appendDefinition = section('  async function recAppend', '  async function startRecording');
let active = { id: 'recording-A', generation: 'generation-A', events: [], screenshots: [] };
const append = new Function('loadRecState', 'activeRecording', 'recCanCapture', 'saveRecState', `
  const REC_MAX_EVENTS = 500;
  ${appendDefinition}
  return recAppend;
`)(async () => {}, () => active, () => true, async () => {});
assert.equal(await append({ kind: 'input', tabId: 3, recordingId: 'recording-A', generation: 'generation-A' }), true);
assert.equal(active.events.length, 1);
active = { id: 'recording-B', generation: 'generation-B', events: [], screenshots: [] };
assert.equal(await append({ kind: 'input', tabId: 3, recordingId: 'recording-A', generation: 'generation-A' }), false,
  'a delayed event from recording A must not enter recording B');
assert.equal(active.events.length, 0);

// Screenshot admission must be checked again after asynchronous browser work.
const shotDefinition = section('  async function recCaptureShot', '  // Single-flight load');
async function screenshotScenario({ expectedId = 'A', duringCapture, duringScale } = {}) {
  let current = { id: 'A', generation: 'gen-A', captureScreenshots: true, events: [], screenshots: [] };
  let allowed = true;
  let captures = 0;
  let writes = 0;
  const original = current;
  const change = {
    replace: () => { current = { ...original, id: 'B', generation: 'gen-B', events: [], screenshots: [] }; },
    claim: () => { allowed = false; }
  };
  const shot = new Function('loadRecState', 'activeRecording', 'recCanCapture', 'chrome',
    'isInjectableTab', 'captureVisibleTab', 'downscaleShot', 'saveRecState', `
    let recLastShotAt = 0;
    const REC_MAX_SHOTS = 40, REC_MAX_EVENTS = 500, REC_SHOT_THROTTLE_MS = 1500;
    ${shotDefinition}
    return recCaptureShot;
  `)(async () => {}, () => current, () => allowed,
    { tabs: { get: async () => ({ id: 3, active: true, windowId: 1, url: 'https://fixture.test/' }) } },
    () => true, async () => { captures++; duringCapture?.(change); return 'data:image/png;base64,fixture'; },
    async () => { duringScale?.(change); return { base64: 'fixture', w: 1, h: 1, bytes: 1 }; },
    async () => { writes++; });
  await shot('action', 3, expectedId, `gen-${expectedId}`);
  return { original, current, captures, writes };
}
const normalShot = await screenshotScenario();
assert.equal(normalShot.current.screenshots.length, 1, 'admitted capture is persisted');
assert.equal(normalShot.writes, 1);
const oldScheduledShot = await screenshotScenario({ expectedId: 'older' });
assert.equal(oldScheduledShot.captures, 0, 'an old delayed screenshot task must not capture the current recording');
const replacedShot = await screenshotScenario({ duringCapture: ({ replace }) => replace() });
assert.equal(replacedShot.original.screenshots.length + replacedShot.current.screenshots.length, 0,
  'recording replacement during browser capture cannot append to either recording');
const claimedShot = await screenshotScenario({ duringScale: ({ claim }) => claim() });
assert.equal(claimedShot.current.screenshots.length, 0, 'agent ownership arriving during image processing rejects persistence');
assert.equal(claimedShot.writes, 0);

// Two callers can both pass the initial inactive check before storage yields.
// Exactly one must acquire the final recording reservation.
const startDefinition = section('  async function startRecording', '  async function includeRecordingTab');
const sharedState = { activeId: null, recordings: {} };
let finishRuntimeLookup;
const runtimeLookup = new Promise((resolve) => { finishRuntimeLookup = resolve; });
let waitingStarts = 0;
const start = new Function('recState', 'runtimeLookup', 'waiting', `
  const loadRecState = async () => {}, saveRecState = async () => {};
  const recordingIsolationFresh = () => true;
  const latestRecordingIsolation = { epoch: 'test', revision: 1 };
  const recCanReserveTab = () => ({ ok: true });
  const chrome = { tabs: { get: async (id) => ({ id, url: 'https://fixture.test/' }) } };
  const isInjectableTab = () => true;
  const contextFromUrl = () => ({ origin: 'https://fixture.test' });
  const getRecordingRuntimeSessionId = () => { waiting(); return runtimeLookup; };
  const REC_MAX_KEPT = 10;
  const ensureRecordersOnInjectableTabs = async () => {};
  const updateRecBadge = () => {}, broadcastRecState = () => {}, sendExtensionStatus = () => {};
  const recSummary = (rec) => ({ recordingId: rec.id });
  ${startDefinition}
  return startRecording;
`)(sharedState, runtimeLookup, () => { waitingStarts++; });
const options = { tabIds: [101], captureScreenshots: false, captureKeystrokes: false };
const starts = [start('first', options), start('second', options)];
for (let tick = 0; tick < 20 && waitingStarts < 2; tick++) await Promise.resolve();
assert.equal(waitingStarts, 2, 'fixture overlaps both starts at the runtime storage boundary');
finishRuntimeLookup('browser-session');
const startResults = await Promise.all(starts);
assert.equal(startResults.filter((result) => result.success).length, 1, 'only one concurrent start owns the recording');
assert.equal(startResults.filter((result) => result.code === 'RECORDING_ALREADY_ACTIVE').length, 1);
assert.equal(Object.keys(sharedState.recordings).length, 1, 'the winning recording cannot be silently replaced');

console.log('recording-isolation-logic: freshness, reservation, restart, event, screenshot and concurrent-start races passed');
