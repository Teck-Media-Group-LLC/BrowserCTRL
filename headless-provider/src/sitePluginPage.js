import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Classic script, not an ES module: the extension service worker loads it with
// importScripts. new Function evaluates that same source and returns the one
// pageSitePlugin declaration. frame.evaluate then serializes that function.
const sourcePath = join(dirname(fileURLToPath(import.meta.url)), '../../extension/site-plugin-page.js');

let cached;
export function pageSitePluginSource() {
  return readFileSync(sourcePath, 'utf8');
}

export function loadPageSitePlugin() {
  if (!cached) cached = new Function(`${pageSitePluginSource()}\nreturn pageSitePlugin;`)();
  return cached;
}

export const pageSitePlugin = loadPageSitePlugin();
