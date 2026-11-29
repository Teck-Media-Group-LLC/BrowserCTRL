#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function captureOutput(child) {
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', (chunk) => {
      output += chunk.toString('utf8');
      if (output.length > 16_000) output = output.slice(-16_000);
    });
  }
  return () => output;
}

async function waitForFile(file, child, label) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (fs.existsSync(file)) return;
    if (child.exitCode !== null) throw new Error(`${label} exited with code ${child.exitCode}`);
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForProvider(environment, provider) {
  const cli = path.join(root, 'tools', 'browserctrl.mjs');
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (provider.exitCode !== null) throw new Error(`headless provider exited with code ${provider.exitCode}`);
    const check = spawnSync(process.execPath, [cli, 'get_bridge_status', '--json'], {
      cwd: root,
      env: environment,
      encoding: 'utf8',
      timeout: 5_000,
    });
    try {
      const status = JSON.parse(check.stdout);
      if (
        status.extension?.connected
        && status.executionProvider?.providerType === 'playwright'
        && status.server?.version === status.extension?.status?.extensionVersion
      ) return status;
    } catch {}
    await delay(100);
  }
  throw new Error('Timed out waiting for the headless provider to authenticate');
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => child.once('close', resolve)),
    delay(3_000).then(() => child.kill('SIGKILL')),
  ]);
}

async function main() {
  const benchmarkArgs = process.argv.slice(2);
  if (benchmarkArgs.includes('--help') || benchmarkArgs.includes('-h')) {
    console.log('Usage: node benchmark/run-headless.mjs [benchmark/run.mjs options]');
    console.log('Example: node benchmark/run-headless.mjs --task-id 151 --timeout 600');
    return;
  }
  if (benchmarkArgs.length === 0) benchmarkArgs.push('--task-id', '151');

  const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-headless-benchmark-'));
  const extensionPort = await freePort();
  const clientPort = await freePort();
  const environment = { ...process.env, BROWSERCTRL_HOME: stateHome };
  const broker = spawn(process.execPath, [
    path.join(root, 'broker', 'index.js'),
    '--extension-port', String(extensionPort),
    '--client-port', String(clientPort),
    '--no-auto-fallback',
  ], { cwd: root, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
  const brokerOutput = captureOutput(broker);
  let provider = null;
  let providerOutput = () => '';

  const terminate = () => {
    provider?.kill('SIGTERM');
    broker.kill('SIGTERM');
  };
  process.once('SIGINT', terminate);
  process.once('SIGTERM', terminate);

  try {
    const handshake = path.join(stateHome, 'broker.json');
    await waitForFile(handshake, broker, 'broker handshake');
    provider = spawn(process.execPath, [
      path.join(root, 'headless-provider', 'index.js'),
      '--handshake', handshake,
    ], { cwd: root, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    providerOutput = captureOutput(provider);
    const status = await waitForProvider(environment, provider);
    console.log(
      `Headless provider ready: ${status.executionProvider.browserFamily} `
      + `${status.executionProvider.executionMode}, v${status.server.version}, isolated by `
      + status.executionProvider.isolation,
    );
    const benchmark = spawn(process.execPath, [path.join(here, 'run.mjs'), ...benchmarkArgs], {
      cwd: here,
      env: environment,
      stdio: 'inherit',
    });
    const code = await new Promise((resolve, reject) => {
      benchmark.once('error', reject);
      benchmark.once('close', resolve);
    });
    if (code !== 0) throw new Error(`benchmark exited with code ${code}`);
  } catch (error) {
    const diagnostics = [brokerOutput(), providerOutput()].filter(Boolean).join('\n');
    if (diagnostics) console.error(diagnostics.trim());
    throw error;
  } finally {
    process.removeListener('SIGINT', terminate);
    process.removeListener('SIGTERM', terminate);
    await stop(provider);
    await stop(broker);
    fs.rmSync(stateHome, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`[headless-benchmark] ${error.message}`);
  process.exitCode = 1;
});
