// Race test for broker lock acquisition.
// Spawn N broker processes in parallel; exactly one should bind ports and
// publish the handshake. The rest must exit with code 2 (EBROKERRUNNING).

import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BROKER_ENTRY = path.resolve(__dirname, '../index.js');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-race-'));
const N = 8;
const extPort = 19181;
const clientPort = 19182;

function spawnBroker() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BROKER_ENTRY,
      '--extension-port', String(extPort),
      '--client-port', String(clientPort),
      '--no-auto-fallback',
      '--foreground'
    ], {
      env: { ...process.env, BROWSERCTRL_HOME: tmpHome },
      stdio: ['ignore', 'ignore', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('exit', (code) => resolve({ pid: child.pid, code, stderr, child }));
  });
}

async function main() {
  console.error(`[race] BROWSERCTRL_HOME=${tmpHome}, N=${N}, ports=${extPort}/${clientPort}`);
  const promises = Array.from({ length: N }, () => spawnBroker());

  // Give them ~1s to fight then kill the winner so all promises resolve.
  await new Promise((r) => setTimeout(r, 1500));

  // Identify the winner from the handshake.
  const hsPath = path.join(tmpHome, 'broker.json');
  if (!fs.existsSync(hsPath)) {
    console.error('[race] FAIL: no handshake file written');
    process.exit(1);
  }
  const hs = JSON.parse(fs.readFileSync(hsPath, 'utf8'));
  console.error(`[race] winner pid=${hs.pid}`);

  // Kill the winner so its child.on('exit') fires.
  try { process.kill(hs.pid, 'SIGTERM'); } catch {}

  const results = await Promise.all(promises);
  const winners = results.filter((r) => r.pid === hs.pid);
  const losers = results.filter((r) => r.pid !== hs.pid);

  console.error(`[race] winners=${winners.length} losers=${losers.length}`);
  for (const w of winners) console.error(`[race]   winner pid=${w.pid} code=${w.code}`);
  for (const l of losers) console.error(`[race]   loser  pid=${l.pid} code=${l.code}`);

  if (winners.length !== 1) {
    console.error('[race] FAIL: expected exactly one winner');
    process.exit(1);
  }
  for (const l of losers) {
    if (l.code !== 2) {
      console.error(`[race] FAIL: loser pid=${l.pid} exited with code ${l.code} (expected 2 / EBROKERRUNNING)`);
      console.error(`[race]   stderr: ${l.stderr.slice(0, 400)}`);
      process.exit(1);
    }
  }
  console.error('[race] PASS — single broker won the race, all peers refused cleanly');
  process.exit(0);
}

main().catch((err) => {
  console.error('[race] uncaught:', err);
  process.exit(1);
});
