# mac-app: BrowserCTRL menu-bar launcher

This folder adds a macOS menu-bar app for **BrowserCTRL**.

## What this does

- Runs the singleton broker from `broker/index.js` as a background process;
  MCP clients connect through the bundled `mcp-server/index.js`.
- Puts start/stop/restart controls in the macOS menu bar.
- Opens quick links for:
  - Launching Chrome or Brave with the extension preloaded.
  - Copying install instructions for users who prefer "Load unpacked".
  - The project folder and the server log.
- Writes server output to `~/Library/Caches/BrowserCTRL/browserctrl-bridge.log`.

## Development run (quickest)

From the repo root:

```bash
./mac-app/run-app.sh
```

Or manually:

```bash
cd mac-app
BROWSERCTRL_PROJECT_ROOT="$(cd .. && pwd)" swift run BrowserCTRL
```

Optional environment overrides:
- `BROWSERCTRL_NODE_PATH` — path to Node binary.
- `BROWSERCTRL_NPM_PATH` — path to npm binary.

The pre-rename `WEBCTRL_*` spellings are still accepted (with a deprecation
warning on stderr).

## Build a local `.app` bundle

From the repo root:

```bash
./mac-app/package-app.sh
open mac-app/BrowserCTRL.app
```

The packaged app embeds `broker/`, `mcp-server/`, `extension/`, `tools/`, and
their Node dependencies under `Contents/Resources/browserctrl`. It can therefore be moved to
`/Applications` without depending on the source checkout. Local builds are
ad-hoc signed; notarization and Developer ID signing are intentionally outside
this development packaging step.

To point an MCP client at the portable bundle, use:

```text
/Applications/BrowserCTRL.app/Contents/Resources/browserctrl/mcp-server/index.js
```

## Browser support

- **Safari** — see `safari-extension/README.md` to package and install the Safari Web Extension.
- **Chrome / Brave / Edge** — the menu-bar app's "Open Chrome/Brave with extension" entries launch the browser with `--load-extension=…/extension`. For a permanent install, use `chrome://extensions` → Developer mode → Load unpacked → select `extension/`.
- **Firefox** — install temporarily via `about:debugging` → "This Firefox" → "Load Temporary Add-on" → pick `extension/manifest.json`.
