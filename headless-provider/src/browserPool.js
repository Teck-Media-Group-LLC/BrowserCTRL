import fs from 'node:fs';
import { discoverBrowserExecutable } from './browserDiscovery.js';

export const ENGINES = ['chromium', 'firefox', 'webkit'];
const chromiumOnly = new Set(['save_pdf', 'set_network_rules', 'clear_network_rules', 'set_environment_emulation', 'clear_environment_emulation']);
export function engineCapabilities(capabilities, engine) {
  return { ...capabilities, engine, supportedTools: capabilities.supportedTools?.filter(tool => engine === 'chromium' || !chromiumOnly.has(tool)),
    capabilityTiers: { ...capabilities.capabilityTiers, cdp: engine === 'chromium' && capabilities.capabilityTiers?.cdp === true } };
}

export class BrowserPool {
  constructor(types, { version, executable, headed = false, discover = discoverBrowserExecutable,
    accessible = file => { fs.accessSync(file, fs.constants.X_OK); } } = {}) {
    Object.assign(this, { types, version, executable, headed, discover, accessible });
    this.pool = new Map();
  }
  specification(engine = 'chromium') {
    if (!ENGINES.includes(engine)) throw { code: 'INVALID_ARGS', message: 'Unknown browser engine.' };
    try {
      const executablePath = engine === 'chromium' ? this.discover({ override: this.executable }) : this.types[engine].executablePath();
      this.accessible(executablePath);
      return { engine, executablePath, headless: !this.headed,
        ...(engine === 'chromium' ? { args: ['--disable-background-networking', '--disable-component-update'] } : {}) };
    } catch {
      throw { code: 'ENGINE_NOT_INSTALLED', message: `${engine} executable is unavailable. ${engine === 'chromium' ? 'Install Chrome/Chromium or set BROWSERCTRL_BROWSER_EXECUTABLE. ' : ''}Install the matching build with: npx playwright@${this.version} install ${engine}` };
    }
  }
  installedEngines() {
    return Object.fromEntries(ENGINES.map(engine => { try { this.specification(engine); return [engine, { installed: true }]; } catch { return [engine, { installed: false }]; } }));
  }
  async get(engine = 'chromium') {
    const spec = this.specification(engine);
    const key = JSON.stringify(spec);
    if (!this.pool.has(key)) {
      const { engine: name, ...options } = spec;
      const pending = Promise.resolve().then(() => this.types[name].launch(options)).then(browser => {
        browser.on?.('disconnected', () => { if (this.pool.get(key) === pending) this.pool.delete(key); });
        return browser;
      }).catch(() => {
        this.pool.delete(key);
        throw { code: 'ENGINE_LAUNCH_FAILED', message: `${engine} failed to launch. Check platform dependencies and the installed executable; matching build: npx playwright@${this.version} install ${engine}` };
      });
      this.pool.set(key, pending);
    }
    return this.pool.get(key);
  }
  async launchPersistent(engine, userDataDir, contextOptions) {
    const { engine: name, ...options } = this.specification(engine);
    try { return await this.types[name].launchPersistentContext(userDataDir, { ...options, ...contextOptions }); }
    catch { throw { code: 'ENGINE_LAUNCH_FAILED', message: 'Persistent browser failed to launch; its lock is retained until browser shutdown is proven.' }; }
  }
  async close() {
    await Promise.allSettled([...this.pool.values()].map(async pending => (await pending).close()));
    this.pool.clear();
  }
}
