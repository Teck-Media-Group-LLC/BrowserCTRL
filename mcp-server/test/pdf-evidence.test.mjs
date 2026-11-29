import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const start = source.indexOf("  if (name === 'capture_at_viewport' ||");
const end = source.indexOf('  // Screenshot fetches return real MCP image', start);
assert.ok(start > 0 && end > start);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const execute = new AsyncFunction('name', 'args', 'runDomCommand', 'fs', 'path', 'createHash', 'readEnv', 'browserctrlHome', 'wrapPageSourced', source.slice(start, end));

test('PDF evidence persists exact bytes and never emits base64 or image content', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-pdf-test-'));
  try {
    const bytes = Buffer.from('%PDF-1.7\nmock offline PDF');
    const data = bytes.toString('base64');
    const run = payload => execute('save_pdf', { returnImage: true }, async () => payload, fs, path, createHash, () => dir, () => { throw Error('Must use isolated captures directory'); }, (_name, value) => JSON.stringify(value));
    const result = await run({ success: true, data });
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, 'text');
    const evidence = JSON.parse(result.content[0].text);
    assert.equal(evidence.data, undefined);
    assert.equal(evidence.contentType, 'application/pdf');
    assert.equal(evidence.bytes, bytes.length);
    assert.equal(evidence.contentHash, createHash('sha256').update(bytes).digest('hex'));
    assert.match(evidence.storageRef, /\.pdf$/);
    assert.deepEqual(fs.readFileSync(evidence.storageRef), bytes);
    assert.ok(evidence.capturedAt);
    assert.equal(JSON.parse((await run({ success: false, data, error: 'failed' })).content[0].text).data, undefined);
    const oversized = await run({ success: true, data: 'A'.repeat(70 * 1024 * 1024) });
    assert.equal(oversized.isError, true);
    assert.equal(JSON.parse(oversized.content[0].text).code, 'PDF_TOO_LARGE');
    assert.equal(JSON.parse(oversized.content[0].text).data, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
