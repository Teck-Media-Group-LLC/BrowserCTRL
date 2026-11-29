import assert from 'node:assert/strict';
import fs from 'node:fs';
const source = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const start = source.indexOf('  function normalizeUploadFolders(');
const end = source.indexOf('  const SCRIPT_MAX_SOURCE_CHARS', start);
assert.ok(start > 0 && end > start);
const { uploadPathAllowed, uploadsEnabled, selectDownloads, downloadItem, selectUploadMode, chooserAcceptsFiles, inputConsumedUploadResult, chooserUploadResult } = new Function(source.slice(start, end) + '\nreturn { uploadPathAllowed, uploadsEnabled, selectDownloads, downloadItem, selectUploadMode, chooserAcceptsFiles, inputConsumedUploadResult, chooserUploadResult };')();
for (const [path, folder, expected] of [
  ['/home/a/docs/x', '/home/a/docs/', true], ['/home/a/docs', '/home/a/docs', true],
  ['/home/a/docs-evil/x', '/home/a/docs', false], ['/Home/a/docs/x', '/home/a/docs', false],
  ['C:\\Docs\\x', 'c:/docs/', true], ['C:/docs-evil/x', 'C:/docs', false],
  ['/tmp/file', '/', true], ['relative/file', 'relative', false],
  ['/home/a/docs/../secret', '/home/a/docs', false], ['\\\\server\\share\\x', '\\\\server\\share', true],
  ['\\\\SERVER\\share\\x', '\\\\server\\share', false]
]) assert.equal(uploadPathAllowed(path, folder), expected, `${path} in ${folder}`);
const enabled = { allowUploads: true, uploadsAcknowledgedAt: 1, uploadFolders: ['/tmp'] };
assert.equal(uploadsEnabled(enabled), true);
for (const overrides of [{ allowUploads: false }, { uploadsAcknowledgedAt: 0 }, { uploadFolders: [] }, { uploadFolders: ['relative'] }]) assert.equal(uploadsEnabled({ ...enabled, ...overrides }), false);
const item = (id, url, ts, extra = {}) => ({ id, url, startTime: new Date(ts).toISOString(), filename: '/tmp/report.pdf', ...extra });
const items = [item(3, 'https://allowed.test/x', 300), item(1, 'https://allowed.test/x', 100), item(2, 'https://blocked.test/x', 200), item(4, 'https://allowed.test/x', 400, { finalUrl: 'https://blocked.test/x' })];
const allowed = url => new URL(url).origin === 'https://allowed.test';
assert.deepEqual(selectDownloads(items, { sinceTs: 100 }, allowed).map(i => i.id), [1, 3]);
assert.deepEqual(selectDownloads(items, { sinceTs: 101 }, allowed).map(i => i.id), [3]);
assert.equal(selectDownloads(items, { sinceTs: 0, filenameContains: 'missing' }, allowed).length, 0);
assert.equal(selectDownloads(items, { sinceTs: 0, urlContains: 'missing' }, allowed).length, 0);
assert.equal(downloadItem(items[0]).filename, '/tmp/report.pdf');
assert.equal(downloadItem(items[0]).error, null);
assert.equal(selectUploadMode(undefined, { targetFound: true, hasFileInput: true }).mode, 'input');
assert.equal(selectUploadMode('auto', { targetFound: true, hasFileInput: false }).mode, 'chooser');
assert.equal(selectUploadMode('input', { targetFound: true, hasFileInput: false }).code, 'UPLOAD_TARGET_NOT_FILE_INPUT');
assert.equal(selectUploadMode('invalid', { targetFound: true, hasFileInput: true }).code, 'INVALID_ARGS');
assert.equal(chooserAcceptsFiles('selectSingle', ['/tmp/a', '/tmp/b']).code, 'INVALID_ARGS');
assert.deepEqual(inputConsumedUploadResult(['/tmp/report.pdf']), {
  success: true, fileCount: 1, files: [{ name: 'report.pdf', size: null }], inputConsumed: true,
  note: 'The page removed the input after receiving the files (normal for Drive-style uploaders).'
});
assert.deepEqual(chooserUploadResult(['C:\\Docs\\report.pdf'], 'selectMultiple'), {
  success: true, mode: 'chooser', fileCount: 1, files: [{ name: 'report.pdf' }], chooserMode: 'selectMultiple'
});
console.log('upload-download logic: PASS');

// Exercise the asynchronous executors with in-memory CDP and browser APIs.
const helpers = source.slice(start, source.indexOf('  const SCRIPT_MAX_SOURCE_CHARS', start));
function load({ debuggerAvailable = true, send = async () => ({}), page = async () => ({ success: true }), items = [], chooserEvent = null } = {}) {
  const calls = [];
  const chrome = { runtime: {}, debugger: debuggerAvailable ? { attach() {} } : undefined,
    downloads: { search(query, cb) { cb(items); } } };
  const factory = new Function('chrome', 'securityConfig', 'destinationAllowed', 'cdpSend', 'runInPage', 'chooserEvent', `
    async function cdpEnsureAttached() {} function cdpTouch() {}
    async function trustedClickElement(tab, id) {
      if (chooserEvent) deliverFileChooserOpened(tab.id, chooserEvent);
      return { success: true, id, inputMode: 'trusted' };
    }
    ${helpers}
    return { uploadFileInTab, savePdfInTab, downloadCommand, pageUploadTarget };
  `);
  return { chrome, calls, ...factory(chrome, { allowedOriginPatterns: ['https://allowed.test'] }, url => ({ ok: allowed(url) }), async (id, method, args) => { calls.push({ method, args }); return send(method, args); }, page, chooserEvent) };
}
{
  const env = load({ debuggerAvailable: false });
  assert.equal((await env.uploadFileInTab({ id: 1 }, {})).code, 'UPLOAD_UNAVAILABLE');
  assert.equal((await env.savePdfInTab({ id: 1 }, {})).code, 'PDF_UNAVAILABLE');
  delete env.chrome.downloads;
  assert.equal((await env.downloadCommand('LIST_DOWNLOADS', {})).code, 'DOWNLOADS_UNAVAILABLE');
}
{
  const cleanup = [];
  const env = load({ send: async method => {
    if (method === 'Runtime.evaluate') return { result: { objectId: 'input-1' } };
    if (method === 'DOM.setFileInputFiles') throw new Error('CDP upload failure');
    return {};
  }, page: async (tab, fn, [args]) => {
    cleanup.push(args.cleanup === true);
    if (args.inspectOnly) return { success: true, targetFound: true, hasFileInput: true };
    return { success: true };
  } });
  await assert.rejects(env.uploadFileInTab({ id: 1 }, { id: 'g1', paths: ['/tmp/file'] }), /CDP upload failure/);
  assert.deepEqual(cleanup, [false, false, true]);
  assert.ok(env.calls.some(c => c.method === 'Runtime.releaseObject'));
  assert.deepEqual(env.calls.find(c => c.method === 'DOM.setFileInputFiles').args, { files: ['/tmp/file'], objectId: 'input-1' });
}
{
  let pageCalls = 0;
  const env = load({ send: async method => {
    if (method === 'Runtime.evaluate') return { result: { objectId: 'input-1' } };
    return {};
  }, page: async (tab, fn, [args]) => {
    pageCalls += 1;
    if (args.inspectOnly) return { success: true, targetFound: true, hasFileInput: true };
    if (args.cleanup) return { success: false, code: 'UPLOAD_TARGET_NOT_FILE_INPUT', error: 'Upload input disappeared.' };
    return { success: true };
  } });
  assert.deepEqual(await env.uploadFileInTab({ id: 1 }, { id: 'g1', paths: ['/tmp/report.pdf'] }), {
    success: true, fileCount: 1, files: [{ name: 'report.pdf', size: null }], inputConsumed: true,
    note: 'The page removed the input after receiving the files (normal for Drive-style uploaders).'
  });
  assert.equal(pageCalls, 4);
}
{
  const env = load({
    chooserEvent: { mode: 'selectMultiple', backendNodeId: 42 },
    page: async (tab, fn, [args]) => args.inspectOnly
      ? { success: true, targetFound: true, hasFileInput: false }
      : { success: true }
  });
  assert.deepEqual(await env.uploadFileInTab({ id: 1 }, { id: 'upload-button', paths: ['/tmp/report.pdf'] }), {
    success: true, mode: 'chooser', fileCount: 1, files: [{ name: 'report.pdf' }], chooserMode: 'selectMultiple'
  });
  assert.deepEqual(env.calls.map(call => call.method), [
    'Page.enable', 'Page.setInterceptFileChooserDialog', 'DOM.setFileInputFiles', 'Page.setInterceptFileChooserDialog'
  ]);
  assert.deepEqual(env.calls.find(call => call.method === 'DOM.setFileInputFiles').args, { files: ['/tmp/report.pdf'], backendNodeId: 42 });
  assert.deepEqual(env.calls.at(-1).args, { enabled: false });
}
{
  const env = load({
    chooserEvent: { mode: 'selectSingle', backendNodeId: 42 },
    page: async (tab, fn, [args]) => args.inspectOnly
      ? { success: true, targetFound: true, hasFileInput: false }
      : { success: true }
  });
  assert.equal((await env.uploadFileInTab({ id: 1 }, { id: 'upload-button', paths: ['/tmp/a', '/tmp/b'] })).code, 'INVALID_ARGS');
  assert.equal(env.calls.some(call => call.method === 'DOM.setFileInputFiles'), false);
  assert.deepEqual(env.calls.at(-1), { method: 'Page.setInterceptFileChooserDialog', args: { enabled: false } });
}
{
  const env = load({
    chooserEvent: { mode: 'selectMultiple' },
    page: async (tab, fn, [args]) => args.inspectOnly
      ? { success: true, targetFound: true, hasFileInput: false }
      : { success: true }
  });
  assert.equal((await env.uploadFileInTab({ id: 1 }, { id: 'upload-button', paths: ['/tmp/a'] })).code, 'FILE_CHOOSER_UNSUPPORTED');
  assert.deepEqual(env.calls.at(-1), { method: 'Page.setInterceptFileChooserDialog', args: { enabled: false } });
}
{
  const env = load({ page: async (tab, fn, [args]) => args.inspectOnly
    ? { success: true, targetFound: true, hasFileInput: false }
    : { success: true } });
  assert.equal((await env.uploadFileInTab({ id: 1 }, { id: 'upload-button', paths: ['/tmp/a'], chooserTimeoutMs: 1 })).code, 'FILE_CHOOSER_NOT_OPENED');
  assert.deepEqual(env.calls.at(-1), { method: 'Page.setInterceptFileChooserDialog', args: { enabled: false } });
}
{
  const env = load({ send: async () => ({ data: 'JVBERg==' }) });
  const result = await env.savePdfInTab({ id: 1 }, { paperFormat: 'a4' });
  assert.equal(result.contentType, 'application/pdf');
  assert.equal(env.calls[0].args.printBackground, true);
  assert.equal(env.calls[0].args.paperWidth, 8.2677);
  assert.equal((await env.savePdfInTab({ id: 1 }, { scale: 3 })).code, 'INVALID_ARGS');
  const oversized = load({ send: async () => ({ data: { length: 70 * 1024 * 1024 } }) });
  assert.equal((await oversized.savePdfInTab({ id: 1 }, {})).code, 'PDF_TOO_LARGE');
}
{
  const now = Date.now();
  const env = load({ items: [item(1, 'https://allowed.test/file', now, { state: 'complete' }), item(2, 'https://blocked.test/file', now + 1, { state: 'complete' })] });
  assert.deepEqual((await env.downloadCommand('LIST_DOWNLOADS', {})).downloads.map(i => i.id), [1]);
  assert.equal((await env.downloadCommand('WAIT_DOWNLOAD', { sinceTs: now })).download.id, 1);
  const interrupted = load({ items: [item(1, 'https://allowed.test/file', now, { state: 'interrupted', error: 'NETWORK_FAILED' })] });
  assert.match((await interrupted.downloadCommand('WAIT_DOWNLOAD', {})).error, /NETWORK_FAILED/);
  const pending = load({ items: [item(1, 'https://allowed.test/file', now, { state: 'in_progress' })] });
  const result = await pending.downloadCommand('WAIT_DOWNLOAD', { timeoutMs: 1 });
  assert.equal(result.code, 'DOWNLOAD_TIMEOUT');
  assert.equal(result.downloads.length, 1);
}
console.log('upload/download/PDF executors: PASS');

// In-page targeting accepts labels, rejects ambiguous wrappers, and finds
// opaque ids and upload markers inside open shadow roots.
{
  const env = load();
  const oldDocument = globalThis.document;
  const oldCSS = globalThis.CSS;
  const attributes = new Map();
  const input = { multiple: false, files: [{ name: 'report.pdf', size: 12 }],
    matches: selector => selector === 'input[type="file"]',
    setAttribute: (key, value) => attributes.set(key, value),
    removeAttribute: key => attributes.delete(key) };
  const label = { matches: () => false, control: input, closest() { return this; }, querySelectorAll: () => [] };
  let target = label;
  const shadow = { querySelector: selector => selector.includes('data-browserctrl-id') ? target : attributes.has('data-browserctrl-upload') ? input : null, querySelectorAll: () => [] };
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [{ shadowRoot: shadow }] };
  globalThis.CSS = { escape: value => value };
  try {
    assert.equal(env.pageUploadTarget({ id: 'g1', nonce: 'test', count: 2 }).code, 'INVALID_ARGS');
    assert.equal(attributes.size, 0);
    assert.equal(env.pageUploadTarget({ id: 'g1', nonce: 'test', count: 1 }).success, true);
    assert.equal(attributes.get('data-browserctrl-upload'), 'test');
    assert.deepEqual(env.pageUploadTarget({ nonce: 'test', cleanup: true }), { success: true, fileCount: 1, files: [{ name: 'report.pdf', size: 12 }] });
    assert.equal(attributes.size, 0);
    target = { matches: () => false, closest: () => null, querySelectorAll: () => [input, input] };
    assert.equal(env.pageUploadTarget({ id: 'g1', nonce: 'test', count: 1 }).code, 'UPLOAD_TARGET_NOT_FILE_INPUT');
  } finally { globalThis.document = oldDocument; globalThis.CSS = oldCSS; }
}
console.log('upload page targeting: PASS');
