import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function defaultWhich(command, platform) {
  const lookup = platform === 'win32' ? 'where.exe' : 'which';
  const result = spawnSync(lookup, [command], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) return null;
  return result.stdout.split(/\r?\n/).map((value) => value.trim()).find(Boolean) || null;
}

export function browserCandidates(platform, env = process.env, home = os.homedir()) {
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    return roots.flatMap((root) => [
      path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(root, 'Google', 'Chrome SxS', 'Application', 'chrome.exe'),
      path.join(root, 'Chromium', 'Application', 'chrome.exe'),
    ]);
  }
  return [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ];
}

export function discoverBrowserExecutable({
  override = process.env.BROWSERCTRL_BROWSER_EXECUTABLE,
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  exists = fs.existsSync,
  which = (command) => defaultWhich(command, platform),
} = {}) {
  if (override) {
    const resolved = path.resolve(override);
    if (!exists(resolved)) throw new Error(`Configured Chrome executable does not exist: ${resolved}`);
    return resolved;
  }
  for (const candidate of browserCandidates(platform, env, home)) {
    if (exists(candidate)) return candidate;
  }
  for (const command of platform === 'win32'
    ? ['chrome', 'chrome.exe', 'chromium', 'chromium.exe']
    : ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser']) {
    const resolved = which(command);
    if (resolved && exists(resolved)) return resolved;
  }
  throw new Error(
    'Could not find a system Chrome/Chromium executable. Set BROWSERCTRL_BROWSER_EXECUTABLE to an explicit path.',
  );
}
