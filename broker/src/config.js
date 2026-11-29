// Broker configuration: CLI flags + env + optional JSON config.
//
// Two endpoints are independently configurable:
//
//   - The extension endpoint (default ws://127.0.0.1:8081). The browser
//     extension hardcodes this URL in extension/background.js, so it must
//     stay on 8081 unless you also rebuild the extension.
//
//   - The client endpoint (default ws://127.0.0.1:8082). MCP-server thin
//     clients connect here. Discovered at runtime via the handshake file,
//     so the port can change without coordinating with anyone else.

import fs from 'fs';
import { clampResumeGrace, CONSTANTS } from './state.js';

import { readEnv } from './env.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_EXTENSION_PORT = 8081;
const DEFAULT_CLIENT_PORT = 8082;
const DEFAULT_FALLBACK_ATTEMPTS = 5;

function parseBoolean(value, defaultValue = false) {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value === 'boolean') return value;
  const v = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'y', 'on', 'enabled'].includes(v)) return true;
  if (['0', 'false', 'no', 'n', 'off', 'disabled'].includes(v)) return false;
  return defaultValue;
}

function parseIntOrNull(value) {
  const n = Number.parseInt(String(value), 10);
  return Number.isNaN(n) ? null : n;
}

function parsePort(value, fallback) {
  const n = parseIntOrNull(value);
  if (n === null || n < 1 || n > 65535) return fallback;
  return n;
}

function readConfigFile(p) {
  if (!p) return {};
  try {
    const text = fs.readFileSync(p, 'utf8');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    console.error(`[browserctrl-broker] Unable to load config file at ${p}: ${err.message}`);
    return {};
  }
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const [flag, eq] = token.split('=', 2);
    const name = flag.slice(2);
    const next = argv[i + 1];
    const takesValue = (n) => ['host', 'extension-port', 'client-port', 'port', 'fallback-attempts', 'config'].includes(n);
    let value = eq;
    if (value === undefined && takesValue(name) && next && !next.startsWith('--')) {
      value = next;
      i += 1;
    }

    switch (name) {
      case 'host':
        out.host = value;
        break;
      case 'extension-port':
      case 'port':
        out.extensionPort = parseIntOrNull(value);
        break;
      case 'client-port':
        out.clientPort = parseIntOrNull(value);
        break;
      case 'fallback-attempts':
        out.fallbackAttempts = parseIntOrNull(value);
        break;
      case 'auto-fallback':
      case 'fallback':
        out.autoFallback = value === undefined ? true : parseBoolean(value, true);
        break;
      case 'no-auto-fallback':
      case 'no-fallback':
        out.autoFallback = false;
        break;
      case 'config':
        out.configPath = value;
        break;
      case 'foreground':
        out.foreground = true;
        break;
      case 'help':
      case 'h':
        out.showHelp = true;
        break;
      default:
        break;
    }
  }
  return out;
}

export function buildBrokerConfig(argv = process.argv.slice(2)) {
  const cli = parseCliArgs(argv);

  if (cli.showHelp) {
    console.error('BrowserCTRL broker options:');
    console.error('  --host <host>             Bind host (default 127.0.0.1)');
    console.error('  --extension-port <port>   Browser-extension WS port (default 8081)');
    console.error('  --client-port <port>      MCP-client WS port (default 8082)');
    console.error('  --auto-fallback           Try subsequent ports on EADDRINUSE');
    console.error('  --no-auto-fallback        Disable fallback');
    console.error('  --fallback-attempts <n>   Max fallback steps per endpoint (default 5)');
    console.error('  --config <path>           Optional JSON config (host, extensionPort, clientPort, ...)');
    console.error('  --foreground              Run in the foreground (default if stdout is a TTY)');
    process.exit(0);
  }

  const file = readConfigFile(
    cli.configPath
      || readEnv('BROKER_CONFIG')
      || process.env.WS_CONFIG_FILE
      || process.env.WS_CONFIG
  );

  const fallbackEnvDefault = parseBoolean(
    process.env.WS_AUTO_FALLBACK ?? file.autoFallback,
    true
  );

  return {
    host: cli.host || process.env.WS_HOST || file.host || DEFAULT_HOST,
    extensionPort: parsePort(
      cli.extensionPort ?? process.env.WS_PORT ?? file.extensionPort ?? file.port,
      DEFAULT_EXTENSION_PORT
    ),
    clientPort: parsePort(
      cli.clientPort ?? readEnv('CLIENT_PORT') ?? file.clientPort,
      DEFAULT_CLIENT_PORT
    ),
    sessionResumeGraceMs: clampResumeGrace(process.env.BROWSERCTRL_SESSION_RESUME_GRACE_MS ?? file.sessionResumeGraceMs ?? CONSTANTS.SESSION_RESUME_GRACE_MS),
    sessionIdleBoundTimeoutMs: parseIntOrNull(process.env.BROWSERCTRL_SESSION_IDLE_BOUND_TIMEOUT_MS ?? file.sessionIdleBoundTimeoutMs) ?? CONSTANTS.SESSION_IDLE_BOUND_TIMEOUT_MS,
    headless: { autoStart: process.env.BROWSERCTRL_HEADLESS_AUTOSTART !== undefined ? process.env.BROWSERCTRL_HEADLESS_AUTOSTART === '1' : file.headless?.autoStart === true },
    preferredHeadlessProvider: typeof file.headless?.preferredProvider === 'string' ? file.headless.preferredProvider : undefined,
    autoFallback: cli.autoFallback ?? fallbackEnvDefault,
    fallbackAttempts:
      parseIntOrNull(cli.fallbackAttempts ?? process.env.WS_FALLBACK_ATTEMPTS ?? file.fallbackAttempts)
        ?? DEFAULT_FALLBACK_ATTEMPTS,
    foreground: cli.foreground ?? parseBoolean(readEnv('BROKER_FOREGROUND'), false),
    configPath: cli.configPath || readEnv('BROKER_CONFIG') || null
  };
}
