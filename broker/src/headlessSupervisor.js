import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

export const MANAGED_PROVIDER_ID = 'headless-broker-managed';
const entry = fileURLToPath(new URL('../../headless-provider/index.js', import.meta.url));
const failure = (code, message) => Object.assign(new Error(message), { code });

export class HeadlessSupervisor {
  constructor(state, { autoStart = false, home, handshake, spawnChild = spawn, timeoutMs = 15000, stopTimeoutMs = 3000, maxStarts = 3,
    packageAvailable = () => { fs.accessSync(entry); createRequire(entry).resolve('playwright-core'); createRequire(entry).resolve('ws'); } } = {}) {
    Object.assign(this, { state, autoStart, home, handshake, spawnChild, timeoutMs, stopTimeoutMs, maxStarts, packageAvailable });
    this.registrationToken = randomUUID();
    this.children = new Set();
    this.stops = new WeakMap();
    this.starts = 0;
    this.stopping = false;
  }
  ensure() {
    if (!this.autoStart) return Promise.reject(failure('HEADLESS_NOT_CONNECTED', 'Enable broker headless.autoStart or BROWSERCTRL_HEADLESS_AUTOSTART=1, or start a provider manually.'));
    if (this.stopping) return Promise.reject(failure('HEADLESS_LAUNCH_FAILED', 'Broker is shutting down.'));
    if (this.startup) return this.startup;
    if (this.state.isProviderHealthy(MANAGED_PROVIDER_ID)) return Promise.resolve();
    this.startup = this.start().finally(() => { this.startup = null; });
    return this.startup;
  }
  async start() {
    try { this.packageAvailable(); } catch { throw failure('HEADLESS_PACKAGE_MISSING', 'Install the headless-provider package dependencies before enabling auto-start.'); }
    if (this.starts >= this.maxStarts) throw failure('HEADLESS_LAUNCH_FAILED', 'Managed provider restart limit reached; restart the broker after correcting the failure.');
    await Promise.all([...this.children].map(child => this.stopChild(child)));
    if (this.stopping) throw failure('HEADLESS_LAUNCH_FAILED', 'Broker is shutting down.');
    this.starts++;
    let child;
    try {
      child = this.spawnChild(process.execPath, [entry, '--handshake', this.handshake], {
        shell: false, stdio: 'ignore', env: { ...process.env, BROWSERCTRL_HOME: this.home, BROWSERCTRL_MANAGED_PROVIDER_ID: MANAGED_PROVIDER_ID, BROWSERCTRL_MANAGED_PROVIDER_TOKEN: this.registrationToken }
      });
    } catch { throw failure('HEADLESS_LAUNCH_FAILED', 'Could not launch managed headless provider.'); }
    this.children.add(child);
    child.on('error', () => {});
    child.once('exit', () => { this.children.delete(child); });
    try {
      await new Promise((resolve, reject) => {
        const done = error => { clearInterval(poll); clearTimeout(deadline); child.removeListener('error', failed); child.removeListener('exit', exited); this.cancelStartup = null; error ? reject(error) : resolve(); };
        const failed = () => done(failure('HEADLESS_LAUNCH_FAILED', 'Managed headless provider failed to start.'));
        const exited = () => done(failure('HEADLESS_LAUNCH_FAILED', 'Managed headless provider exited before registration.'));
        const poll = setInterval(() => { if (this.state.isProviderHealthy(MANAGED_PROVIDER_ID)) done(); }, 20);
        const deadline = setTimeout(() => done(failure('HEADLESS_STARTUP_TIMEOUT', 'Managed headless provider did not register before the startup deadline.')), this.timeoutMs);
        child.once('error', failed);
        child.once('exit', exited);
        this.cancelStartup = failed;
      });
    } catch (error) { await this.stopChild(child); throw error; }
  }
  stopChild(child) {
    if (this.stops.has(child)) return this.stops.get(child);
    if (!this.children.has(child)) return Promise.resolve();
    const stopped = new Promise(resolve => {
      const done = () => { clearTimeout(timer); child.removeListener('exit', done); resolve(); };
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} done(); }, this.stopTimeoutMs);
      child.once('exit', done);
      try { child.kill('SIGTERM'); } catch { done(); }
    });
    this.stops.set(child, stopped);
    return stopped;
  }
  async shutdown() {
    this.stopping = true;
    this.cancelStartup?.();
    // SIGTERM invokes the provider's context-first shutdown. Only owned children receive signals.
    await Promise.all([...this.children].map(child => this.stopChild(child)));
    await this.startup?.catch(() => {});
  }
}
