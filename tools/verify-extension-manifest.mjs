#!/usr/bin/env node

// Cross-browser static contract check. This does not replace live browser
// testing; it catches packaging regressions before Chrome, Firefox, or Safari
// ever tries to load the extension.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionDir = path.join(root, 'extension');
const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
const targetManifests = Object.fromEntries(['chrome', 'firefox', 'safari'].map((target) => {
  const targetDir = path.join(root, 'dist', target);
  return [target, {
    dir: targetDir,
    manifest: JSON.parse(fs.readFileSync(path.join(targetDir, 'manifest.json'), 'utf8'))
  }];
}));

function check(condition, message) {
  if (!condition) throw new Error(message);
  console.error(`[manifest] ok: ${message}`);
}

check(targetManifests.chrome.manifest.permissions.includes('downloads') && targetManifests.firefox.manifest.permissions.includes('downloads') && !targetManifests.safari.manifest.permissions.includes('downloads'), 'Downloads permission is supported on Chrome/Firefox and omitted on Safari');
check(manifest.manifest_version === 3, 'manifest is MV3');
check(manifest.side_panel?.default_path === 'sidepanel.html' && manifest.permissions.includes('sidePanel'), 'Chromium workflow side panel is declared');
check(targetManifests.firefox.manifest.sidebar_action?.default_panel === 'sidepanel.html' && !targetManifests.firefox.manifest.permissions.includes('sidePanel'), 'Firefox uses native sidebar without Chromium permission');
check(!targetManifests.safari.manifest.side_panel && !targetManifests.safari.manifest.permissions.includes('sidePanel'), 'Safari uses workspace tab fallback');
check(manifest.background?.service_worker === 'background.js', 'Chromium service worker is declared');
check(!manifest.background?.scripts, 'source manifest omits Manifest V2 background scripts');
check(targetManifests.chrome.manifest.background?.service_worker === 'background.js'
  && !targetManifests.chrome.manifest.background?.scripts,
  'Chrome payload uses only a Manifest V3 service worker');
for (const target of ['firefox', 'safari']) {
  const targetManifest = targetManifests[target].manifest;
  check(Array.isArray(targetManifest.background?.scripts)
    && targetManifest.background.scripts.includes('background.js')
    && !targetManifest.background?.service_worker,
  `${target} payload uses only background scripts`);
}
check(Boolean(manifest.browser_specific_settings?.gecko?.id), 'Firefox extension id is declared');
check(Number.parseFloat(manifest.browser_specific_settings?.gecko?.strict_min_version) >= 140,
  'Firefox minimum supports built-in data-transmission consent');
check(Array.isArray(manifest.browser_specific_settings?.gecko?.data_collection_permissions?.required)
  && manifest.browser_specific_settings.gecko.data_collection_permissions.required.includes('websiteContent'),
  'Firefox data-transmission disclosure covers website content');
check(Boolean(manifest.browser_specific_settings?.safari), 'Safari settings are declared');

for (const [target, { dir, manifest: targetManifest }] of Object.entries(targetManifests)) {
  const files = [
    targetManifest.background?.service_worker,
    ...(targetManifest.background?.scripts || []),
    ...(targetManifest.content_scripts || []).flatMap((entry) => entry.js || []),
    targetManifest.action?.default_popup,
    targetManifest.side_panel?.default_path,
    targetManifest.sidebar_action?.default_panel,
    targetManifest.options_ui?.page,
    ...Object.values(targetManifest.icons || {})
  ].filter(Boolean);
  for (const file of files) {
    check(typeof file === 'string' && fs.existsSync(path.join(dir, file)), `${target}/${file} exists`);
  }
}

const background = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
check(background.includes("providerType: 'webextension'"), 'provider capability profile is advertised');
check(background.includes("globalThis.chrome = api"), 'browser/chrome API alias is installed');
check(fs.existsSync(path.join(root, 'safari-extension', 'build.sh')), 'Safari converter wrapper exists');

console.error('[manifest] PASS — cross-browser static contract satisfied');
