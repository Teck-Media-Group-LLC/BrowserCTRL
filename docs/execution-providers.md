# Execution providers and headless mode

BrowserCTRL treats the browser extension and the optional headless Chrome
runtime as execution providers behind the same broker protocol. Headless mode
is not a hidden extension setting: an extension depends on a browser-owned
profile and UI lifecycle, while unattended agents need explicit process,
profile, and context ownership.

## Provider contract (protocol v1)

An execution provider authenticates with `CLIENT_HELLO`, advertises a
`provider` profile, accepts `COMMAND`, and returns `RESULT` with the same
request id. The current WebExtension provider reports:

```json
{
  "protocolVersion": 1,
  "providerType": "webextension",
  "executionMode": "headed",
  "browserFamily": "chrome",
  "platform": "macOS",
  "isolation": "tab-lease",
  "capabilityTiers": {
    "dom": true,
    "tabs": true,
    "scripting": true,
    "trustedInput": true,
    "cdp": true
  }
}
```

The broker exposes this as `executionProvider` in bridge status. Every command
sent to a provider includes `brokerSession.sessionId`, plus the configured
session label and agent id. Existing extensions ignore this extra envelope;
a multiplexing headless provider uses it to select the correct browser
context.

The 2.41.0 headless provider advertises its exact supported tool set and a
smaller capability profile than the extension:

```json
{
  "protocolVersion": 1,
  "providerType": "playwright",
  "executionMode": "headless",
  "browserFamily": "chrome",
  "isolation": "browser-context-per-session",
  "capabilityTiers": {
    "dom": true,
    "tabs": true,
    "scripting": true,
    "trustedInput": true,
    "cdp": false,
    "readOnly": false,
    "domActions": true,
    "screenshots": true
  }
}
```

## Headless isolation model

The headless provider is a separate Node process with these defaults:

1. One ephemeral browser context per broker session. Cookies, storage, cache,
   permissions, downloads, and pages never cross agent boundaries.
2. Named persistent profiles will be opt-in and locked to one live session.
   This mode is not implemented yet; all current contexts are ephemeral.
3. Session close destroys ephemeral contexts and releases profile locks.
4. Provider capabilities are checked before dispatch. Unsupported features
   return `CAPABILITY_UNAVAILABLE` with the required tier.
5. Headless Chromium is the first target. Firefox can follow behind the same
   contract. A WebKit automation runtime must not be advertised as installed
   Safari because their behavior and extension environments are not identical.

## Modes

| Mode | Provider | Isolation | Intended use |
| --- | --- | --- | --- |
| `headed-shared` | WebExtension | Broker tab leases | A person and agents share a real browser profile. |
| `headless-isolated` | Playwright Core + installed Chrome | Browser context per session | Background semantic browser automation. |
| `headed-isolated` | Playwright Core + installed Chrome | Browser context per session | Debugging the same runtime with a visible window. |

The current implementation supports `headed-shared` through the extension and
`headless-isolated` / `headed-isolated`. The isolated provider implements tab
creation/listing/activation/close, navigation/history/reload, load and text/
selector waits, semantic scan/find/inspect, semantic or coordinate click,
typing/submission, trusted right-click, hover/key/select/checkbox actions,
page/container scrolling, snapshots, readable text (including outline and
heading ranges), and PNG viewport capture. Sensitive semantic and coordinate
clicks require `confirmSensitive`, matching the extension's explicit gate.
The provider advertises an exact `supportedTools` list; MCP discovery omits
unsupported actions, while direct calls still fail with
`CAPABILITY_UNAVAILABLE`.

The broker currently owns one provider connection. Run a headless provider on
a separate broker home/port pair when a headed extension must remain connected.
Provider pools and simultaneous headed/headless dispatch are a later phase.

## Cross-platform lifecycle

The provider uses Node APIs for process and path handling and avoids
shell-specific startup assumptions. Its browser-discovery adapter covers
common Chrome/Chromium locations on Linux, macOS, and Windows. An explicit
`--executable` argument or `BROWSERCTRL_BROWSER_EXECUTABLE` always wins.
Shutdown closes only the Chrome process launched by the provider. macOS has a
live installed-Chrome integration test; Linux and Windows discovery paths are
unit-tested, with live platform validation still pending.
