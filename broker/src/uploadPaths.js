import fs from 'node:fs/promises';
import path from 'node:path';
import { browserctrlHome } from './handshake.js';

async function credentialPath(file) {
  const home = path.resolve(browserctrlHome());
  for (const name of ['profiles', 'storage-states', 'secrets.json', 'broker.json', 'broker.lock', 'extension-token']) {
    const location = path.join(home, name);
    let real = location;
    try { real = await fs.realpath(location); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (file === real || file.startsWith(real + path.sep)) return true;
    // Also block hard-link aliases of singleton credential files.
    if (['secrets.json', 'broker.json', 'broker.lock', 'extension-token'].includes(name)) {
      try { const [a, b] = await Promise.all([fs.stat(file), fs.stat(real)]); if (a.dev === b.dev && a.ino === b.ino) return true; }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
  return false;
}

export async function resolveUploadPaths(paths) {
  const invalid = (name, reason) => Object.assign(new Error(`Upload path ${JSON.stringify(name)}: ${reason}`), { code: 'UPLOAD_PATH_INVALID' });
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 10) throw invalid(paths, 'expected 1–10 absolute file paths');
  return Promise.all(paths.map(async (name) => {
    try {
      if (typeof name !== 'string' || !path.isAbsolute(name)) throw new Error('must be absolute');
      const resolved = await fs.realpath(name);
      if (await credentialPath(resolved)) throw Object.assign(new Error('BrowserCTRL credential stores cannot be uploaded.'), { code: 'UPLOAD_CREDENTIAL_FORBIDDEN' });
      const stat = await fs.stat(resolved);
      if (!stat.isFile()) throw new Error('must be a regular file');
      if (stat.size > 100 * 1024 * 1024) throw new Error('exceeds 100 MB');
      return resolved;
    } catch (err) {
      if (err.code === 'UPLOAD_CREDENTIAL_FORBIDDEN') throw err;
      throw invalid(name, err.message);
    }
  }));
}
