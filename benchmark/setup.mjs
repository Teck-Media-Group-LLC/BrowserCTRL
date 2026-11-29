#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pin = JSON.parse(fs.readFileSync(path.join(here, 'upstream.json'), 'utf8'));
const target = path.join(here, '.upstream', pin.name);

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || here,
    encoding: 'utf8',
    stdio: options.capture ? 'pipe' : 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.capture ? `\n${result.stderr || result.stdout}` : '';
    throw new Error(`${command} ${args.join(' ')} failed (${result.status})${detail}`);
  }
  return (result.stdout || '').trim();
}

fs.mkdirSync(path.dirname(target), { recursive: true });

if (!fs.existsSync(path.join(target, '.git'))) {
  run('git', ['clone', '--filter=blob:none', '--no-checkout', pin.repository, target]);
}

run('git', ['fetch', '--depth', '1', 'origin', pin.commit], { cwd: target });
run('git', ['checkout', '--detach', pin.commit], { cwd: target });

const actual = run('git', ['rev-parse', 'HEAD'], { cwd: target, capture: true });
if (actual !== pin.commit) {
  throw new Error(`Upstream pin mismatch: expected ${pin.commit}, got ${actual}`);
}

console.log(`Ready: ${pin.name}@${actual.slice(0, 12)}`);
console.log(`Dataset: ${path.join(target, 'browseruse_bench', 'data', pin.dataset)}`);
