#!/usr/bin/env node

// Generate browser-specific extension payloads from extension/. Runtime code
// stays shared; only manifest fields and Safari's MAIN-world capture bootstrap
// differ. Generated output lives in dist/ and is never edited by hand.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = path.join(root, 'extension');
const distDir = path.join(root, 'dist');
const baseManifest = JSON.parse(fs.readFileSync(path.join(sourceDir, 'manifest.json'), 'utf8'));

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function withoutPermission(manifest, permission) {
  manifest.permissions = (manifest.permissions || []).filter((item) => item !== permission);
}

function writeTarget(name, mutate) {
  const targetDir = path.join(distDir, name);
  fs.cpSync(sourceDir, targetDir, { recursive: true });
  const manifest = clone(baseManifest);
  mutate(manifest);
  fs.writeFileSync(path.join(targetDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.error(`[extensions] built dist/${name}`);
  return manifest;
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

const chromeManifest = writeTarget('chrome', (manifest) => {
  delete manifest.background.scripts;
});

const firefoxManifest = writeTarget('firefox', (manifest) => {
  delete manifest.background.service_worker;
  manifest.background.scripts = ['background.js'];
  withoutPermission(manifest, 'debugger');
  withoutPermission(manifest, 'sidePanel');
  delete manifest.side_panel;
  manifest.sidebar_action = { default_title:'BrowserCTRL', default_panel:'sidepanel.html', default_icon:'icons/icon32.png' };
});

const safariManifest = writeTarget('safari', (manifest) => {
  withoutPermission(manifest, 'sidePanel');
  delete manifest.side_panel;
  delete manifest.background.service_worker;
  manifest.background.scripts = ['background.js'];
  withoutPermission(manifest, 'debugger');
  withoutPermission(manifest, 'downloads');
  if (manifest.options_ui) delete manifest.options_ui.open_in_tab;
  for (const entry of manifest.content_scripts || []) {
    delete entry.match_about_blank;
    if (entry.world === 'MAIN' && entry.js?.includes('capture.js')) {
      delete entry.world;
      entry.js = ['capture-loader.js'];
    }
  }
  manifest.web_accessible_resources = [
    {
      resources: ['capture.js'],
      matches: ['<all_urls>']
    }
  ];
});

check(baseManifest.background.service_worker && !baseManifest.background.scripts,
  'Source extension manifest must be directly loadable in Chrome Manifest V3');
check(chromeManifest.background.service_worker && !chromeManifest.background.scripts,
  'Chrome target must use only a service worker');
check(firefoxManifest.background.scripts && !firefoxManifest.background.service_worker,
  'Firefox target must use background scripts');
check(!firefoxManifest.permissions.includes('debugger'),
  'Firefox target must omit Chromium debugger permission');
const safariCapture = safariManifest.content_scripts.find((entry) => entry.js?.includes('capture-loader.js'));
check(safariCapture && !safariCapture.world, 'Safari target must use the isolated-world capture loader');
check(safariManifest.web_accessible_resources?.[0]?.resources?.includes('capture.js'),
  'Safari target must expose the MAIN-world capture payload');
check(!safariManifest.permissions.includes('debugger'),
  'Safari target must omit Chromium debugger permission');

console.error('[extensions] PASS — Chrome, Firefox, and Safari payloads generated');
