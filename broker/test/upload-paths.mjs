import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveUploadPaths } from '../src/uploadPaths.js';
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'browserctrl-upload-'));
try {
  const file = path.join(dir, 'file');
  await fs.writeFile(file, 'test');
  const link = path.join(dir, 'link');
  await fs.symlink(file, link);
  assert.deepEqual(await resolveUploadPaths([link]), [await fs.realpath(file)]);
  for (const name of ['relative', path.join(dir, 'missing'), dir]) {
    await assert.rejects(resolveUploadPaths([name]), err => err.code === 'UPLOAD_PATH_INVALID' && err.message.includes(name));
  }
  const handle = await fs.open(file, 'r+');
  await handle.truncate(100 * 1024 * 1024);
  assert.deepEqual(await resolveUploadPaths([file]), [await fs.realpath(file)]);
  await handle.truncate(100 * 1024 * 1024 + 1);
  await handle.close();
  await assert.rejects(resolveUploadPaths([file]), { code: 'UPLOAD_PATH_INVALID', message: /100 MB/ });
  await assert.rejects(resolveUploadPaths([]), { code: 'UPLOAD_PATH_INVALID' });
} finally { await fs.rm(dir, { recursive: true, force: true }); }
console.log('upload-paths: PASS');
