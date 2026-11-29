// Offline: recording control messages must be refused when they come from a page tab
// (content script) and accepted from extension pages (no sender.tab).
import assert from 'node:assert/strict';
import fs from 'node:fs';
const source = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const guard = source.indexOf("/^BROWSERCTRL_REC_(START|STOP|SHOTS_PREF|KEYS_PREF|INCLUDE_ACTIVE|EXCLUDE_ACTIVE)$/.test(message.type) && sender?.tab");
const start = source.indexOf("if (message.type === 'BROWSERCTRL_REC_START')");
assert.ok(guard > 0 && guard < start, 'sender guard precedes the recording control handlers');
const pattern = /^BROWSERCTRL_REC_(START|STOP|SHOTS_PREF|KEYS_PREF|INCLUDE_ACTIVE|EXCLUDE_ACTIVE)$/;
for (const type of ['BROWSERCTRL_REC_START', 'BROWSERCTRL_REC_STOP', 'BROWSERCTRL_REC_INCLUDE_ACTIVE', 'BROWSERCTRL_REC_EXCLUDE_ACTIVE', 'BROWSERCTRL_REC_SHOTS_PREF', 'BROWSERCTRL_REC_KEYS_PREF']) assert.ok(pattern.test(type), type);
for (const type of ['BROWSERCTRL_REC_EVENT', 'BROWSERCTRL_REC_QUERY', 'BROWSERCTRL_REC_STATUS']) assert.equal(pattern.test(type), false, type + ' stays available');
const content = fs.readFileSync(new URL('../content.js', import.meta.url), 'utf8') + (fs.existsSync(new URL('../recorder.js', import.meta.url)) ? fs.readFileSync(new URL('../recorder.js', import.meta.url), 'utf8') : '');
assert.equal(/BROWSERCTRL_REC_(START|STOP|INCLUDE_ACTIVE|EXCLUDE_ACTIVE|SHOTS_PREF|KEYS_PREF)/.test(content), false, 'content scripts never send recording control');
console.log('recording-control-sender-logic: PASS');
