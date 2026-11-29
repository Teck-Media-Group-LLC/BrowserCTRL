# BrowserCTRL headless provider

This optional provider runs Chromium, Firefox, or WebKit in an isolated browser
context per broker session. Chromium defaults to installed Chrome discovery. It uses `playwright-core`, so `npm install` does not download a
second browser.

## Current scope

Supported actions: create/list/activate/close tabs; navigate/back/forward/
reload; scan/find/inspect elements; semantic or coordinate click; type and
submit; read field values; custom right-click; hover, key, select, and checkbox
input; wait for load/selector/text; scroll pages and containers; snapshot/read
pages and heading ranges; and capture PNG screenshots. Browser-generated input
events are trusted. Sensitive semantic and coordinate clicks require
`confirmSensitive`.

Bulk form filling, structured fact/product extraction, downloads, console and
network recording, media capture, and dialogs are
not implemented by the provider. Unsupported actions are omitted from MCP tool
discovery and return `UNSUPPORTED_TOOL` at broker dispatch. Broker-local flow storage remains available.

## Start it

Install the provider once:

```bash
cd headless-provider
npm install
```

Start the provider on the **same broker** as the regular browser extension:

```bash
# Terminal 1, from the repository root (if the broker is not already running)
./start.sh

# Terminal 2, from the repository root
node headless-provider/index.js
```

The extension and headless provider coexist. Use the same `BROWSERCTRL_HOME`
for broker, provider and MCP when you have configured a custom home; a separate
home or port pair is no longer needed.

Sessions default to the real browser. Select headless explicitly through MCP:

```json
{ "browser": "headless" }
```

Pass this to `configure_session`; or use a provider ID from `get_bridge_status`
to select a specific provider. Selection creates an isolated ephemeral context.
To replace that context or return to the real browser, pass
`{ "browser": "real", "resetContext": true }`. This closes the old headless
pages and invalidates their opaque `h:…` tab handles. Real tab IDs remain
positive integers and switching does not close real-browser tabs.

Provider/context loss requires explicit `resetContext: true`; reconnecting a
provider does not restore its pages or login state. Session end and idle cleanup
close headless contexts. Named profiles persist on disk after context closure. Older
providers without lifecycle support can still serve ephemeral sessions, but
resetting a context on the same legacy provider returns `NOT_IMPLEMENTED`.

## Persistent profiles and login snapshots

Use `configure_session { "browser": "headless", "profile": "stg-admin" }`
for a genuine persistent context. Its browser owns
`$BROWSERCTRL_HOME/profiles/stg-admin/user-data/`; `profile.json` records engine,
launch family and creation/use timestamps. Profiles bind to their engine and
launch family (`PROFILE_ENGINE_MISMATCH`) and allow one session across all
providers (`PROFILE_IN_USE`). Detached sessions retain their profile until their
resume grace expires. Idle cleanup closes browsers and preserves data.

Use `export_storage_state { "name": "stg-login" }` to save the current headless
cookies and localStorage. `includeIndexedDB: true` adds IndexedDB;
`overwrite: true` explicitly replaces an existing snapshot. The response contains
only name, byte size, timestamp and included categories. Snapshots live in
`$BROWSERCTRL_HOME/storage-states/stg-login.json`.

Use `configure_session { "browser": "headless", "storageState": "stg-login" }`
to create a fresh context with a copy of that login. Concurrent contexts may use
the same snapshot; they can still represent the same server-side account.
`profile` and `storageState` are mutually exclusive. Existing contexts require
`resetContext: true` before replacement. Set the old resource field to `null`
when switching between a profile and snapshot. To reopen the same active profile,
first switch to an ephemeral context with `{ "profile": null, "resetContext": true }`,
wait for closure, then select the profile again: transactional preparation cannot
launch two browsers on the same profile.

Names match `[a-z0-9][a-z0-9_-]{0,63}`; paths and symlink store entries are refused.
These stores contain plaintext credentials, protected by `0700` directories,
`0600` files and provider umask `077`, rather than encryption. Existing stores
must belong to the running user and have no group/other access; permission errors
include the required chmod fix. Windows credential persistence is refused until
equivalent owner-only ACL validation is available. Real-browser export/import is
forbidden. Snapshots are limited to 10 MB and do not persist sessionStorage or
clone a complete browser profile.

Manage stores locally without connecting to the broker:

```sh
node tools/browserctrl.mjs profiles list
node tools/browserctrl.mjs profiles delete stg-admin
node tools/browserctrl.mjs storage-states list
node tools/browserctrl.mjs storage-states delete stg-login
```

Lists contain metadata only. Profile deletion uses the launch lock and refuses
active or uncertain owners. No profile data is automatically purged. Locks are
released only after persistent context close resolves; rejected launches,
provider crashes and unsolicited context loss retain locks. An operator must
prove the owning browser process stopped before manually removing a stale
`profile.lock` (and restart the broker if it retains a reservation). Provider PID
death or socket loss alone is insufficient proof.

Useful options:

```text
--headed                 Show the isolated Chrome window for debugging
--executable PATH        Use this Chrome/Chromium executable
--handshake FILE         Read a specific broker handshake file
```

`BROWSERCTRL_BROWSER_EXECUTABLE` is the environment-variable equivalent of
`--executable`. Discovery covers common Chrome/Chromium installations on
macOS, Linux, and Windows; an explicit path takes precedence.

## Engines and proxies

Pass `{ "browser": "headless", "engine": "firefox" }` to `configure_session`.
The default engine is `chromium`. Firefox and WebKit use only Playwright-managed
executables. Nothing downloads browsers automatically. From `headless-provider/`,
install a matching build explicitly with:

`npx playwright@<installed playwright-core version> install firefox`

Use `webkit` for WebKit. `ENGINE_NOT_INSTALLED` includes the exact versioned
command; Chromium also explains the installed-Chrome override.
`ENGINE_LAUNCH_FAILED` means the executable was found but could not launch (for
example, missing OS libraries). Advertised `provider.engines` records executable
accessibility, not launch health. Browsers launch lazily and are shared only for
the same launch specification. Session tools exclude Chromium/CDP-only features
on Firefox/WebKit. No engine substitution occurs.

Example context proxy:

```json
{
  "browser": "headless",
  "proxy": {
    "server": "http://proxy.example:3128",
    "bypass": "localhost",
    "usernameSecret": "proxy-user",
    "passwordSecret": "proxy-password"
  },
  "resetContext": true
}
```

Create both named password secrets using BrowserCTRL secret management, each
with the exact origin marker `proxy:proxy.example:3128`. Website origins and
wildcards do not grant proxy use. The marker includes the server's normalized
host and non-default port; HTTP/HTTPS default ports are omitted. Raw credentials
and embedded URL credentials are rejected. Supported protocols: http, https,
socks5. Engine or proxy changes require `resetContext: true` once a context
exists; `proxy: null` clears the proxy and `engine: null` selects Chromium.
A failed context preparation preserves the old session; it never retries direct.
Proxies route browser traffic, but are not a complete network isolation boundary.

## Optional broker-managed startup

Auto-start is **off by default**. Enable it in the broker's existing JSON config
(`--config` or `BROWSERCTRL_BROKER_CONFIG`):

```json
{ "headless": { "autoStart": true } }
```

Alternatively set `BROWSERCTRL_HEADLESS_AUTOSTART=1` when starting the broker.
This setting is operator-only and cannot be changed by `configure_session`.
Without it, absent compatible providers return `HEADLESS_NOT_CONNECTED` with
setup instructions. Install provider npm dependencies first; missing dependencies
return `HEADLESS_PACKAGE_MISSING`. Startup uses the fixed local provider entry
point, the current Node executable, the same resolved home and handshake, and a
reserved provider ID. Concurrent requests share one start. Registration has a
15-second deadline (`HEADLESS_STARTUP_TIMEOUT`); context preparation has its own
15-second broker deadline. Launch/early exit returns `HEADLESS_LAUNCH_FAILED`.

The broker permits at most three managed starts in its lifetime, retried only
on explicit session requests. Crashes never replay commands. Restart the broker
after fixing repeated failures. On shutdown it signals only its own children;
the provider closes contexts before browsers, with a three-second forced-stop
fallback. Manually started providers are never killed by the supervisor.

## Verify it

```bash
npm test                 # platform discovery and context-isolation tests
npm run smoke            # launch installed Chrome directly
npm run smoke:broker     # broker + MCP + provider integration
```

Both smoke commands open only temporary browser contexts and clean them up.
