# Safari Web Extension wrapper

Safari does not load unsigned MV3 extensions the way Chrome and Brave do —
every Safari Web Extension ships inside a host macOS app. This folder holds the
script that generates `../dist/safari/` from the shared `../extension/` source
and turns that browser-specific payload into a host app.

> **Status: current wrapper builds successfully with synchronized native and
> WebExtension versions, byte-verified payload resources, and deep code-sign
> verification; live DOM-tier validation is
> still pending.** The build generates a Safari-specific payload in
> `dist/safari`: Chromium-only debugger/service-worker fields are removed and
> `capture-loader.js` injects console/network capture into the page MAIN world.
> The `chrome.debugger` tier (`drag_coordinates`, `record_network`,
> `capture_at_viewport`, `handle_dialog`, trusted input) remains unavailable by
> design and fails with `CDP_UNAVAILABLE`. The DOM tier is the target.

## The Xcode project is generated, not source

`safari-extension/xcode/` is **build output** and is gitignored. It is produced
by `xcrun safari-web-extension-converter` from `../extension/` and regenerated
on demand by `build.sh`. Do not commit it, and do not hand-edit it expecting
the changes to survive — edit `../extension/` instead and rebuild.

An earlier checkout did commit this tree, and it drifted roughly 2200 lines
behind `extension/background.js` before anyone noticed, because the converter
snapshots `extension/` at project-generation time. `build.sh` now re-syncs on
every build so that cannot recur.

## Build

```bash
./safari-extension/build.sh              # generate (if needed), sync, build
./safari-extension/build.sh --rebuild    # force a from-scratch regenerate
```

What it does:

1. Generates `safari-extension/xcode/BrowserCTRL/` if it is absent.
2. Otherwise re-syncs `../dist/safari/` into the project's
   `Shared (Extension)/Resources/`, so a reused project can never serve stale
   extension code.
3. Builds with `xcodebuild` (scheme `BrowserCTRL (macOS)`, Debug, macOS destination).
4. Copies the resulting `BrowserCTRL.app` into `safari-extension/build/`.
5. Verifies the host, `.appex`, and manifest versions match, critical payload
   files exactly match `dist/safari`, and the deep code signature is valid.

It regenerates automatically — no `--rebuild` needed — when the project was
generated under a different app name (a pre-rename `xcode/WebCTRL/` tree), or
when `extension/` has gained or lost files. That second case matters: the
converter writes the file list into `project.pbxproj`, so a newly added content
script would be copied into `Resources/` but never compiled into the `.appex`.
Content-only edits to existing files are handled by the re-sync alone.

App name `BrowserCTRL`, bundle identifier `us.teckmedia.browserctrl`.

## Enable in Safari

1. `open safari-extension/build/BrowserCTRL.app` — launch the host app once.
2. Safari → **Settings** → **Advanced** → tick **Show features for web developers**.
3. Safari → **Settings** → **Developer** → tick **Allow unsigned extensions**
   (resets every time you quit Safari).
4. Safari → **Settings** → **Extensions** → tick **BrowserCTRL**.
5. Click the entry, set **Permission** → **Allow on every website**.

## Verifying

- Run `./start.sh` from the repo root, or let your MCP client auto-spawn the broker.
- The bridge listens on `ws://127.0.0.1:8081` by default.
- Pair the extension: copy `extensionToken` from `~/.browserctrl/broker.json`
  into the extension's options page. Until then the badge reads
  "Pairing required".
- The badge should flip to **ON**, and `get_bridge_status` should report
  `extension.connectionState: "RUNNING"`.

## Troubleshooting

- **"safari-web-extension-converter: command not found"** — install full Xcode
  (not just the Command Line Tools), then
  `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`.
- **Build fails with "no scheme"** — the project has to exist before a scheme
  does; rerun `./safari-extension/build.sh` once.
- **Extension shows up but stays OFF** — confirm the broker is on
  `127.0.0.1:8081` (`lsof -i :8081`) and that the pairing token is set.
- **Extension behaves like an old version** — you are on a stale project. Run
  `--rebuild`; if that fixes it, something bypassed the re-sync, which is a bug
  in `build.sh` worth reporting.
