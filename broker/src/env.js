// Environment-variable access with WEBCTRL_* → BROWSERCTRL_* back-compat.
//
// The project was renamed WebCTRL → BrowserCTRL. Users have existing MCP
// client configs, shell profiles and systemd units carrying the old
// `WEBCTRL_*` names, so a hard break is the worst outcome. Every variable is
// read as `BROWSERCTRL_<SUFFIX>` first and falls back to `WEBCTRL_<SUFFIX>`.
// When the legacy name supplies the value we print a one-time deprecation
// warning to stderr naming the replacement.
//
// This is the ONLY place the fallback lives — broker, mcp-server and tools all
// go through readEnv() rather than touching process.env directly.

export const ENV_PREFIX = 'BROWSERCTRL_';
export const LEGACY_ENV_PREFIX = 'WEBCTRL_';

// Suffixes of every real environment variable the Node code reads. Kept as an
// explicit list so `grep ENV_VARS` answers "what env vars exist?" in one hop.
// (WEBCTRL_REC_*, WEBCTRL_GET_STATE, … are chrome.runtime message types inside
// the extension, not environment variables, and are not listed here.)
export const ENV_VARS = [
  'HOME',
  'CLIENT_PORT',
  'CAPTURES_DIR',
  'HAR_DIR',
  'EDITION',
  'BROKER_CONFIG',
  'BROKER_FOREGROUND',
  'SESSION_LABEL',
  'SESSION_PURPOSE',
  'AGENT_ID',
  'DEFAULT_LEASE_TTL_MS',
  'TOOL_PROFILE',
  'TOOL_SCHEMA_MODE'
];

const warned = new Set();

function warnLegacy(legacyName, currentName) {
  if (warned.has(legacyName)) return;
  warned.add(legacyName);
  try {
    console.error(
      `[browserctrl] DEPRECATED: ${legacyName} is set; BrowserCTRL now uses ${currentName}. ` +
      `The old name still works but will be removed in a future release — please rename it.`
    );
  } catch {}
}

// Read one BrowserCTRL environment variable by suffix (e.g. readEnv('HOME')).
// Returns the raw string, or undefined when neither name is set. An empty
// string counts as "set" — callers decide whether to treat it as meaningful.
export function readEnv(suffix, env = process.env) {
  const current = ENV_PREFIX + suffix;
  const legacy = LEGACY_ENV_PREFIX + suffix;
  if (env[current] !== undefined) return env[current];
  if (env[legacy] !== undefined) {
    warnLegacy(legacy, current);
    return env[legacy];
  }
  return undefined;
}

// Same as readEnv() but treats an empty/whitespace-only value as unset. Most
// callers want this: `BROWSERCTRL_HOME=` should not resolve the home dir to ''.
export function readEnvNonEmpty(suffix, env = process.env) {
  const value = readEnv(suffix, env);
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  return value;
}

// Test seam: forget which deprecation warnings have already been printed.
export function resetEnvWarnings() {
  warned.clear();
}
