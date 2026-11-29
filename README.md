# BrowserCTRL

An MCP-driven browser bridge that lets language-model agents read and drive
either the user's real browser through an extension or an isolated background
Chrome context through the optional headless provider. **Multi-session**:
several concurrent agents (Claude Code, Cursor, Continue, …) attach to one
shared broker daemon and receive isolated tab leases or browser contexts so
they don't step on each other.

The browser sibling of
[ComputerCTRL](https://github.com/Teck-Media-Group-LLC/ComputerCTRL): same idea
(an agent-drivable control surface with visible, verifiable actions), scoped to
web pages instead of the whole desktop.

> Formerly **WebCTRL** (and before that "Gemma-Control" / "Gemma DOM Bridge").
> The internals now carry the new name too — packages, env vars, the state
> directory and the extension's storage keys. See
> [Upgrading from WebCTRL](#upgrading-from-webctrl) if you installed before
> the rename; everything either migrates itself or keeps a back-compatible
> fallback.

Current extension version: **2.56.1**.

Version 2.56.1 brings teach-by-recording back to the side panel. The Workflows tab has a "Teach by recording" card (name, start, stop, events captured, included tabs, Include this tab, Leave this tab out, Save page snapshots, Record keyboard shortcuts) and Home shows a one-line recording status with a Stop button. It uses the same background messages and settings as the toolbar popup, so both stay in step, and "this tab" means the active tab of the side panel's own window.

Version 2.56.0 lets one MCP session run several agents without them sharing a tab. Pass a stable `lane` (for example the subagent's own name) and an explicit `tabId`. Each lane has its own default tab; naming a tab on an ordinary call does not steal another lane's default. An untargeted call that could hit more than one lane returns `TAB_AMBIGUOUS` instead of using whichever tab was bound last. A tab held by another lane returns `LANE_TAB_MISMATCH` with no page content. When Chrome or Edge tab groups are enabled, each lane gets its own group; dragging a tab out of that group releases the lease. `press_key` and `capture_at_viewport` accept a numeric-string tab id for the real browser. See [multi-session](docs/multi-session.md).

Version 2.55.1 hardens privacy from a field report: network recordings (HAR) redact credential headers and query parameters (cookies, authorization, CSRF/XSRF, token, secret, session, password, API keys); `record_network stop` returns the first and last 20 entries plus counts by status unless `verbose: true` (the full list stays in the HAR file); and `get_bridge_status` no longer shows one session another session's label, purpose, client info or config.

Version 2.55.0 drives the widgets common libraries ship, on any site. A synthetic click sends the full pointer sequence, so a menu that opens on pointerdown opens. Typing into a rich-text editor goes through the editor's input events instead of replacing its DOM. An unlabeled editor is discoverable from its placeholder hint and is captured by the narrowest unique test-id container. An editor that holds only an image is not treated as empty. See [Works on any site](#works-on-any-site).

Version 2.54.10 redesigns the extension for everyday users: a status-first popup ("Everything is working", one Pause all agents button), a side panel with Home, Reviews (with a badge), Agents and Workflows, plain-language plugin reviews that list what each action will do and highlight steps that send or change things, an Agents view to take back tabs or disconnect an agent, and a settings page with a left-hand menu and an unsaved-changes bar. Light and dark themes meet WCAG AA contrast. Approvals still require a fresh click in the extension and page text is always shown as plain text.

Version 2.54.9 adds website access modes. Allow all websites permits every site except a block list. Only these websites permits just the allow list, and an empty allow list permits nothing. A blocked site wins over an allowed one. An older install with a non-empty allow list stays on Only these websites; an empty list stays allow-all. Agents cannot change these settings. The headless provider still has no site policy. See [Security](#security).

Version 2.54.8 lets a site plugin name an unlabeled editor, such as Intercom's message composer, when it is the only text box inside a container that has a unique test id. A mode switch whose label flips between Reply and Note is named by that container plus its test id, not by the label. A plugin that was never approved reports no active revision when an element drifts, and a proposal keeps the reason you supplied. See [site plugins](docs/site-plugins.md).

Version 2.54.7 waits for a site-plugin target that is not on the page yet, up to 5 seconds by default or a step's `waitMs`, and then blocks with the same not-found result if it never appears. Ambiguous controls fail immediately. A later dry-run look-alike that is too weak to be the real control is deferred until that step. A step marked optional runs only when a named element is visible or absent, and is skipped otherwise. See [site plugins](docs/site-plugins.md).

Version 2.54.6 lets you release or end an agent session from the side panel, including one that detached and is still holding a tab. Ending a session drops its leases and invalidates its resume token. `find_elements` returns each element id once. A site-plugin step refused before it acts, because the page replaced the control, blocks and is resolved once more instead of being treated as an uncertain write. See [multi-session](docs/multi-session.md).

Version 2.54.5 stacks site-plugin drafts. While a proposal is still pending, the next proposal for that plugin supersedes the earlier drafts instead of listing each one for review. The side panel shows one pending entry per plugin, the cumulative diff against the active revision, and a collapsed per-plugin history. Rejecting the latest draft rejects the whole stack and leaves the active revision in place. Rejected and superseded revisions stay on disk so they can be restored as a new proposal. See [site plugins](docs/site-plugins.md).

Version 2.54.4 fixes site-plugin capture for text fields whose only name is their placeholder, such as the YouTube search box. The shared resolver now uses `placeholder` as the last-resort accessible name for inputs and text areas, after `title`, as browsers do.

Version 2.54.3 lists reviewed native WebMCP tools ahead of local site verbs for the same site, with the source visible on every record. Invoke a native tool with `run_native_tool(tabId, origin, name, arguments)`; a local verb still runs only through `run_site_verb`. Approve, reject, or disable native tools in the side panel. A schema change returns the tool to review. Headless sessions report native tools unavailable. Chrome's WebMCP API is an origin trial and may be absent. See [site plugins](docs/site-plugins.md).

Version 2.54.2 runs approved site plugins in a headless session with the same resolver, site scope, frame scope, drift repair, pause, and secret gates as the extension. `list_site_verbs` reports the session provider and an availability code. A headless session can capture an element into a proposal. Approval, disable, and re-enable stay in the side panel. See [site plugins](docs/site-plugins.md).

Version 2.54.1 repairs site plugins when an approved element no longer resolves: the run stops before any page change and names a repair proposal, which stays inactive until you approve it in the side panel. The Site plugins tab can pick an element and review a before/after diff, including weakened descriptors. Options sets the plugins folder beside the other storage folders. Agents can export, import, read history, and restore a revision only as a new proposal. See [site plugins](docs/site-plugins.md).

Version 2.54.0 adds [site plugins](docs/site-plugins.md): agents propose per-site element maps and verbs, you approve them in the side panel, then agents use `list_site_verbs` / `run_site_verb`. See the [ratified design](docs/design/browserctrl-2.54-site-plugins.md).

Version 2.53.0 adds real and headless browsers on one broker, per-session browser
choice with opaque headless tab handles, Chromium/Firefox/WebKit headless engines,
per-session proxy configuration, and opt-in headless auto-start. Resumable sessions
survive sleep, network drops and idle; named headless profiles and login snapshots
preserve login state. Headless tools now include `fill_form`, dialog handling,
and console and network reads. See the [2.53 design](docs/design/browserctrl-2.53-multi-provider.md)
and [multi-session guide](docs/multi-session.md).

Version 2.52.0 adds chooser-intercepted `upload_file` for upload buttons and
menu items, including Drive-style inputs that disappear after accepting files.
Site lists now normalize pasted HTTP(S) URLs to origins and reject local folder
paths, including site-bound secret origins. Held `set_environment_emulation`
adds geolocation (requires site permission), timezone, locale/Accept-Language,
CPU throttling and network conditions. `set_network_rules` blocks or fulfills
requests using ordered URL globs; fulfill requires JavaScript opt-in for the
site. Both are visible in status and clear on lease/session end or 120 seconds
of tab command inactivity; explicit clear tools also work while paused.
Network presets use latency/download/upload: `slow-3g` = 2000 ms/500/500 Kbps,
`fast-3g` = 562.5 ms/1600/750 Kbps; `offline` disconnects and `none` removes
throttling. Kbps means decimal kilobits per second (CDP receives bytes/s).

Version 2.51.0 adds opt-in, folder-limited `upload_file` (Chromium), recent
download tracking with `list_downloads` and `wait_for_download`, and `save_pdf`
(Chromium) with content-addressed PDF evidence saved in the captures directory.
Local passwords and TOTP codes now support site-bound placeholders with broker result masking; manage them with `browserctrl secrets`.
Only the user can enable uploads and choose folders in options. Downloads are
time-scoped and origin-filtered. See [upload security](docs/security.md#c9--file-uploads-are-opt-in-and-folder-limited-v2510).

Version 2.50.0 adds `evaluate_script`, an opt-in tool that lets agents run
their own JavaScript in a page. It is off by default. Only the user can turn it
on, from the extension options ("JavaScript execution"), and they can limit it
to specific sites. The origin allowlist, pause and recording-tab protection
still apply. When disabled it fails with `SCRIPT_EXECUTION_DISABLED`. See
[security](docs/security.md#c8--javascript-execution-is-opt-in-v2500).

Version 2.48.0 adds portable, container-scoped automation targets with exact
field labels and stable attributes. The runner preflights only controls that
already exist, resolves each declared target again immediately before dispatch,
and includes compact scoped candidates in a failed-target handoff. Dialog and
picker controls remain just-in-time targets; uncertain writes are never retried.

Version 2.47.0 retires inactive MCP sessions after ten minutes without treating
heartbeats as work, while preserving leased tabs, pending requests, and
broker-owned automation sessions. It also adds read-only, container-scoped
`resolve_target` discovery, which fails closed on ambiguous targets.

Version 2.49.0 adds SPA-aware structural indexing, scoped discovery, instant
action indicators, lightweight identity snapshots, screenshot presets with
coordinate scaling, and command timing. See [performance and SPA behavior](docs/performance.md).

Version 2.45.0 adds exact bound-record return after navigation-triggering
actions, semantic checkbox readback, and negative text guards for prepared-tab
automations.

Version 2.44.0 adds user-selectable folders for recordings, memory flows and
automations in Settings, plus agent access through `manage_storage`. Changes
apply after broker restart without moving existing files. Completed recordings
are archived to disk while retaining a browser-local cache. Archived flow
history and recording archives can be moved to recoverable trash.
See [Storage management](docs/storage.md).

Version 2.43.0 adds the persistent Workflow Studio side panel, portable
automation export/import, and a broker-owned checkpointed executor. Optional
reviewed UI recovery choices let agents handle bounded exceptions without
changing the approved account or business path. Existing saved flows remain
agent-guided until explicitly converted. See [Automations](docs/automations.md).

Extension 2.42.0 adds overlay-aware element discovery, open-shadow fallback
scanning, and Chromium accessibility targets for custom SPA menus and closed
shadow roots. Accessibility targets support trusted clicks and inspection,
with stale-target, hit-test, and sensitive-action checks. Firefox and Safari
retain DOM discovery without Chromium's accessibility fallback. Click dispatch
does not establish application success: verify the saved field or other flow
postcondition before continuing. See [SPA regression notes](docs/testing/spa-overlays-2.42.0.md).

Version 2.41.0 adds explicit multi-tab human recording scope, guards against
concurrent agent activity entering a demonstration, and visible agent tab
ownership with optional Chrome tab groups.

Version 2.40.0 reconciles the tested SPA, frame, and open-shadow DOM fixes
with the archive's provider, capture, telemetry, fact-extraction, and heading
range work. The optional headless provider remains isolated from the user's
browser profile.

## Works on any site

Synthetic clicks and typing target the DOM shapes common component libraries use, without any library-specific code.

A synthetic click dispatches `pointerover`, `pointerenter`, `mouseover`, `pointerdown`, `mousedown`, focus, `pointerup`, `mouseup`, and `click` at the target's center, with `pointerType: 'mouse'`. Menus that open on `pointerdown` (button 0, no Ctrl), on `mousedown`, or on `click` all open from that sequence. The headless provider still uses Playwright's real clicks.

Typing into a contenteditable focuses the editing host, selects its contents or collapses to the end, and dispatches `beforeinput` first. `execCommand('insertText')` runs only when the editor does not cancel that event. A newline becomes a new paragraph (`insertParagraph`). Success is the text read back after the editor has settled: one newline per paragraph, one trailing newline dropped. If it does not match, the result is `NOT_EDITABLE_SYNTHETIC` and the hint is to retry with `inputMode: 'trusted'`. Inputs and textareas still use the value setter. Trusted input is CDP `Input.insertText` in the extension and Playwright typing in the headless provider. Use it when a control requires `isTrusted` or when synthetic typing reports `NOT_EDITABLE_SYNTHETIC`.

`find_elements` can match an unlabeled editor by its placeholder hint (`aria-placeholder`, `data-placeholder`, a placeholder sibling, and the same shapes Lexical, Quill, Slate, and Draft.js use). The hint stays a hint: it is `labelSources.placeholder`, and a site plugin records it as a label signal only when the control has no accessible name. An editing host's own text is never its label. An empty editor whose only text is an aria-hidden placeholder still reads as `""`. The queries `editor`, `message`, `text box`, `textbox`, `compose`, and `composer` match the only large editing host in view. Capture of a control with no accessible name walks up at most six ancestors and stores the narrowest unique test-id container in which that control is structurally unique, outermost first when more than one container is required. An editor that contains only an image, video, frame, or embed reads as `""` and sets `hasNonTextContent`, so an "equals empty" guard does not treat it as empty.

The contract is in [site plugins](docs/site-plugins.md#works-on-any-site). Fixtures live in `tools/fixtures/widgets/`.

## What's in here

| Folder | What it is |
| --- | --- |
| `broker/` | Long-running daemon. Owns the browser-extension WebSocket (default `127.0.0.1:8081`) **and** a separate MCP-client WebSocket (default `127.0.0.1:8082`). One per user, auto-spawned by the first MCP-server connection. Also owns flow storage and session/lease state. |
| `mcp-server/` | Thin MCP-server adapter. Speaks JSON-RPC over stdio to MCP clients and forwards every tool call to the broker. Spawned per MCP client; auto-spawns the broker on first connect. |
| `extension/` | Shared browser-extension source. Manifest V3, directly loadable in Chromium and Firefox. Ships a popup and an options page. |
| `headless-provider/` | Optional Playwright Core provider for isolated background Chrome sessions. Uses an installed Chrome/Chromium executable and downloads no bundled browser. |
| `dist/` | Generated, browser-specific extension payloads from `tools/build-extension-targets.mjs` (gitignored). Removes unsupported manifest fields and supplies Safari's MAIN-world capture bootstrap. |
| `tools/` | `browserctrl.mjs` (shell CLI over the bridge), `run-flow.mjs` (reference flow runner), `self-test.mjs` (fixture-driven regression suite). |
| `extension/test/` | `page-logic.mjs` — runs the page-side functions (layout verdicts, waits, cursors, AX flattening) against a fake DOM, no browser required. |
| `safari-extension/` | `build.sh` + docs that turn `extension/` into a Safari Web Extension host app via `xcrun safari-web-extension-converter`. |
| `mac-app/` | Optional Swift menu-bar app that launches the broker in the background and surfaces start/stop/restart. |
| `linux/` | `install.sh` + a systemd user unit for running the broker as a service. |
| `docs/` | Operations, security threat model, multi-session architecture, flows, teach mode, and the agent playbook. |
| `start.sh` / `start.ps1` | Launches the broker ahead of time on Unix-like systems / Windows. Most users never run it — the MCP server auto-spawns the broker. |

## Working on

Two independent requirements: a **host OS** that can run the broker (plain
Node.js, no native code), and a **browser** that can load an MV3 extension.

### Host OS

The broker and MCP server are pure Node 18+ with two dependencies (`ws`,
`dotenv`), so the host requirement is really just "somewhere Node runs".

| Host | State |
| --- | --- |
| **Linux** (NixOS / Fedora / GNOME) | ✅ Supported & verified — primary development target. Optional systemd user unit in `linux/`. |
| **macOS** | ✅ Supported & verified — original development platform. `mac-app/` menu-bar launcher is optional; the MCP server auto-spawns the broker either way. |
| **Windows** | 🚧 Support still needed — partial launcher/code paths (`start.ps1`) exist in-tree, but full Windows support and live validation are not yet complete. |

The WebExtension provider requires a desktop/GUI session because it drives a
real, visible browser window. Version 2.40.0 also includes an isolated headless
Chrome provider for background reading, navigation, semantic input, tab,
scroll, and screenshot work. Persistent profiles and extended capture tools
remain on the headless roadmap. See
[`docs/execution-providers.md`](docs/execution-providers.md).

### Browser

| Browser | State |
| --- | --- |
| **Chrome / Chromium / Brave / Edge** | ✅ Verified, full toolset. |
| **Firefox** 140+ | 🧪 Zero-error manifest lint and successful temporary add-on load on macOS; paired DOM-command parity is pending. Firefox 140+ provides the built-in consent UI for the browsing activity, website content, and website activity the local bridge transmits to an agent. CDP tier unavailable — see below. |
| **Safari** 16.4+ | 🧪 Current Xcode wrapper builds and ad-hoc signs successfully on macOS. The Safari-specific package removes unsupported Chromium fields and supplies a MAIN-world capture loader; paired DOM-command parity is pending. |
| **Headless Chrome** | 🧪 Isolated provider verified on macOS with real Chrome and broker/MCP integration, including semantic scan/find/click/type, trusted custom right-click, form controls, waits, reading, scrolling, tabs, and screenshots. Linux and Windows executable discovery is unit-tested; live platform validation is pending. |
| **Mobile browsers** (iOS Safari, Firefox Android) | ❌ Not supported. Even where web extensions load, there is no way to run the localhost broker daemon beside them. |

### The CDP tier is Chromium-only

Some tools go through `chrome.debugger` (Chrome DevTools Protocol), which
Firefox and Safari do not implement. On those browsers the DOM tier works and
the CDP tier fails loudly with `CDP_UNAVAILABLE` — there is no silent
degradation in either direction.

Chromium-only: `drag_coordinates`, `record_network`, `capture_at_viewport`,
`capture_element`, `set_viewport_emulation` / `set_media_emulation` (and their
clears), `read_accessibility_tree`, `read_console` with `source: "cdp"`,
`handle_dialog`, exact-tab screenshot capture, and the trusted-input escalation
(`inputMode: "trusted"` on `click_element` / `click_coordinates` / `type_text` /
`press_key`, which makes events pass `isTrusted`).

`click_element` and `click_coordinates` accept `button: "right"` for custom
webpage context menus. The default synthetic mode dispatches the page's
`contextmenu` event without opening browser chrome; trusted mode performs a
real CDP right-click and can also show the browser's native context menu.

Everything else — scanning, clicking, typing, forms, waiting, text and console
and `read_network` capture, `inspect_layout`, `get_computed_style`, the four
structured waits, iframe targeting and `list_frames`, tabs, leases, flows,
teach mode — is plain extension API and portable.

## Quickstart (Chrome / Brave / Edge)

```bash
./start.sh
node tools/build-extension-targets.mjs
# Then in the browser:
#   1. Open chrome://extensions (or brave://extensions / edge://extensions).
#   2. Enable Developer mode.
#   3. Load unpacked → select dist/chrome/ (extension/ also remains loadable).
```

The extension's badge flips to **ON** within a few seconds of pairing.

<details>
<summary>Firefox</summary>

```bash
./start.sh
node tools/build-extension-targets.mjs
#   1. Open about:debugging#/runtime/this-firefox.
#   2. Click "Load Temporary Add-on…".
#   3. Pick dist/firefox/manifest.json.
```
</details>

<details>
<summary>Safari on macOS</summary>

```bash
./start.sh
./safari-extension/build.sh          # generates the Xcode project, then builds
open safari-extension/build/BrowserCTRL.app
# Safari → Settings → Extensions → enable, grant "Allow on every website".
# See safari-extension/README.md for the Developer-mode steps Safari requires
# for unsigned extensions.
```

The Xcode project and app are generated output (and gitignored). `build.sh`
first generates `dist/safari/`, then regenerates or re-syncs the wrapper. The
DOM tier still needs a paired live run; Safari cannot support the CDP tier.
</details>

<details>
<summary>Linux (broker as a systemd user service)</summary>

```bash
./linux/install.sh    # installs and enables the browserctrl-broker user unit
                      # (retires a pre-rename webctrl-broker.service if present)
```
</details>

<details>
<summary>Windows PowerShell</summary>

```powershell
.\start.ps1 --foreground
```

The MCP server can also auto-spawn the broker without running this launcher.
</details>

## Connecting an MCP client

`mcp-server/index.js` speaks JSON-RPC over stdio. Point your MCP client at it
directly — no install step, no global package:

```json
{
  "mcpServers": {
    "browserctrl": {
      "command": "node",
      "args": ["/absolute/path/to/this/checkout/mcp-server/index.js"]
    }
  }
}
```

Node 18+ is required. `broker/` and `mcp-server/` each depend only on `ws` and
`dotenv`; run `npm install` in both if they aren't installed yet.

## Your first drive

End to end, from a fresh clone. This is also the fastest way to confirm a
broken setup.

**1. Install dependencies and load the extension.**

```bash
(cd broker && npm install) && (cd mcp-server && npm install)
```

Then `chrome://extensions` → Developer mode → **Load unpacked** → pick
`extension/`.

**2. Start the broker.**

```bash
./start.sh
```

You do not normally need this — an MCP client auto-spawns the broker — but
starting it by hand the first time means you see its output.

**3. Pair the extension.** This is the step people miss. The extension endpoint
is token-authenticated, so until you pair, the badge reads *"Pairing required"*
and nothing works:

```bash
cat ~/.browserctrl/broker.json     # copy the "extensionToken" value
```

Open the extension's options page (Extensions → BrowserCTRL → Details →
Extension options) and paste it into **Pairing token**, then Save. The badge
flips to **ON** within a few seconds.

**4. Confirm the bridge is up.**

```bash
tools/browserctrl.mjs get_bridge_status
```

You want `"state": "RUNNING"` and `extension.connected: true`. If it says
`OFFLINE`, the pairing token is wrong or the browser is closed.

**5. Drive something.**

```bash
tools/browserctrl.mjs navigate --url https://example.com
tools/browserctrl.mjs find_elements --query "More information"
tools/browserctrl.mjs click_element --query "More information"
```

Watch the browser: a cursor glides to the link, ripples, and the page
navigates. That visible cursor is not decoration — it is how you audit what an
agent is doing.

**6. Point an agent at it** using the MCP config above. From here,
[`docs/agent-playbook.md`](docs/agent-playbook.md) is the field guide — every
rule in it exists because someone hit the failure it prevents.

Before you let an agent loose on a site that matters, set website access
(options page: Allow all websites, or Only these websites, plus a block list)
and read [Security](#security) below.

## Security

BrowserCTRL gives an agent the keys to a live, logged-in browser. Read
[`docs/security.md`](docs/security.md) **before** wiring it up to anything that
matters. Short version:

- The MCP server wraps every page-sourced tool result in a quarantine envelope
  so the consuming model is told the content is untrusted data. Indirect prompt
  injection from page content is the top threat in the model.
- The extension blocks clicks/types on elements labeled with destructive verbs
  (delete, transfer, sign out, …) unless the agent passes `confirmSensitive:
  true` *after the user explicitly authorizes it*. The same gate covers closing
  user-opened tabs, deleting recordings and flows, and accepting tracking
  consent.
- **Website access** decides where an agent may act. Allow all websites permits
  every site except the block list. Only these websites permits just the allow
  list, and an empty allow list permits nothing. A blocked site wins over an
  allowed one. An older install with a non-empty allow list stays restrictive;
  an empty list stays allow-all. Refused tabs are redacted to bare ids in
  `list_tabs`, with the rule and blocking pattern, so other sites don't leak
  into the transcript. Only the options page can change this. The headless
  provider does not enforce it.
- Both WebSocket servers bind to `127.0.0.1` only, and the MCP-client endpoint
  is token-authenticated via the handshake file at `~/.browserctrl/broker.json`.
- Logins, 2FA, CAPTCHAs, and payments are handed back to the human
  (`request_human_handoff`) rather than automated.
- Teach-mode recordings and captures are written unencrypted under
  `~/.browserctrl/`.

**What this does not protect against.** The destructive-verb gate is a
heuristic warning layer keyed on English label vocabulary — not a security
boundary. Allowlist wildcards are substring globs. Allow all websites permits
every site except the block list; Only these websites with an empty allow list
permits nothing. Page tools return raw field values including password inputs.
The quarantine envelope is model guidance, not enforcement: it marks page
content as untrusted, it cannot make a model obey that.
[`SECURITY.md`](SECURITY.md) lists the known limitations in full and tells you
how to report anything outside them.

## Driving it from a shell

Every MCP tool is also callable from the command line — the same bridge, no
agent required:

```bash
tools/browserctrl.mjs tools                          # concise descriptions + argument names
tools/browserctrl.mjs tools --compact-json           # model-friendly schemas + examples in one JSON response
tools/browserctrl.mjs tools --json                   # full MCP definitions
tools/browserctrl.mjs describe type_text             # one schema + safe examples
tools/browserctrl.mjs navigate --url https://example.com
tools/browserctrl.mjs create_tab_and_wait '{"url":"https://en.wikipedia.org/","timeoutMs":15000}'
tools/browserctrl.mjs find_elements --query "Sign in"
tools/browserctrl.mjs record --url https://example.com --seconds 8 --out cap.har
```

Tools accept either `--key value` flags or one positional JSON object; flags
may follow the object and override its keys. Values are JSON-parsed when
possible, so `--clickCount 2` and
`--fields '[{"query":"Email","value":"a@b.c"}]'` both work. Invalid JSON,
unknown fields, and missing required fields fail locally before a browser
action, with a copyable example and compact-schema recovery command.
CLI results add copy-safe `nextCommand` hints when BrowserCTRL can derive them
from broker-generated tab/element ids. Page-authored text is never interpolated
into a shell command. Obvious placeholder ids such as `PLACEHOLDER` are refused
locally with query-first recovery guidance.

## The toolset

Roughly sixty tools. Grouped by what they're for:

### Read the page
| Tool | What it does |
| --- | --- |
| `get_page_elements` | Single-pass DOM scan; interactive elements + an actionability summary (canvas/SVG/WebGL hints). Shadow-DOM aware. |
| `find_elements` | Semantic search by text/regex over label, name, role, tag, type, href; returns copy-safe action hints. IDs are opaque temporary handles and must never be inferred. |
| `resolve_target` | Read-only unique resolution of an element inside a declared container. Locator strings are exact (not regex), except literal `container.contains` substrings; ambiguity fails without acting. |
| `scan_container_elements` | Scroll-and-resnapshot scan inside a virtualized/lazy list. |
| `scan_products` | Structured product/card extraction — one record per tile (name, price, unit price, size, rating) so you pick on attributes, not label regex. |
| `extract_page_facts` | Compact JSON-LD/meta matches and ranked text windows for requested facts; avoids full-page reads for a few values. |
| `get_page_text` | Shadow-aware readable text extraction (`<main>`/`<article>`/selector), cheap heading outlines, and bounded start/end heading ranges for long documents. |
| `get_page_snapshot` | URL/title/viewport/scroll/iframes, a change `fingerprint`, and an optional screenshot. |
| `inspect_element` | Attributes, outerHTML head, computed visibility/geometry for one element. |
| `inspect_layout` | Box model and overflow behavior for an element **and every ancestor up to `<html>`**, plus a mechanically derived `verdict` — the structured answer to "why won't this scroll / where did my content go?" without arbitrary JS eval. |
| `read_field_value` | Current value/text of a scanned element. |
| `read_console` | Page console output + uncaught JS errors, with a `sinceSeq` cursor for incremental polling, opt-in stack traces, `clear`, regex filtering — and an automatic browser-level CDP fallback for pages loaded before the extension (which also surfaces CSP violations and blocked requests). |
| `read_network` | fetch/XHR traffic from the capture buffer, with body snippets — often cheaper than scraping the render. `onlyErrors` (including transport failures with no status), status range, `slowerThanMs`, a `sinceSeq` cursor, and a per-call failure/latency summary. |
| `get_computed_style` | Resolved CSS for any selector — curated groups or exact allowlisted properties, plus CSS custom properties for design-token debugging. |
| `read_accessibility_tree` | Roles, accessible names, values and states — what the page MEANS. Cheaper than a DOM scan on component frameworks, and the only view that shows a wrong accessible name. |
| `diagnose_page` | **Start here when something is unexpectedly broken.** One round trip: console errors, failed requests, overlays, load state, frame reachability, paused automation, active emulation — severity-ordered, with a verdict. |
| `list_frames` | The iframes BrowserCTRL can act inside: `frameId`, own origin, `crossOrigin`, and the hosting `<iframe>`'s selector and rect. |
| `record_network` | Full-fidelity CDP recording of the whole request lifecycle, persisted to disk as a HAR. |

### Act on the page
| Tool | What it does |
| --- | --- |
| `click_element` | Prefer `query` (text/regex) in the same round trip; exact copied ids remain available. Ambiguity fails loudly with candidates. |
| `click_coordinates` | Click an `{x, y}` viewport point — the fallback for canvas/WebGL UIs. |
| `drag_coordinates` | Real pointer drag via CDP: canvas drawing, map panning, sliders, drag-and-drop, marquee select. |
| `type_text` | Query-first typing into an input/textarea/contenteditable; optional guarded `submit:"enter"` and navigation wait. |
| `type_and_submit` | Query-only search/single-field form action: resolve, type, submit, and wait for navigation atomically. |
| `fill_form` | Up to 30 fields in one round trip, with per-field results. |
| `select_option` / `set_checkbox` | `<select>` by value/label/index; idempotent checkbox/radio/ARIA-switch state. |
| `press_key` | Dispatch a key with modifiers to a query-targeted element, an exact copied id, or the focused element. |
| `hover_element` | Synthetic hover for tooltips and JS menus. |
| `scroll_page` | Scroll window or container, absolute or relative. Reports the box's `clientHeight`/`scrollHeight`/`overflowY`, and a `hint` when `maxY: 0` is the clipped-by-an-ancestor case rather than the it-fits case. |
| `media_control` | Read and drive `<video>`/`<audio>` through the media API, bypassing custom player chrome. |
| `run_sequence` | Batch up to 12 steps in one round trip, stop-on-error, query-targeted. |

### Wait and verify
`wait_for_selector`, `wait_for_text`, `wait_for_load`, `wait_for_idle`,
`wait_ms`, and `query_action` — the last resolves post-timeout ambiguity:
pass the `idempotencyKey` you used and find out whether the mutating action
actually ran.
Four structured-predicate waits cover what other tools reach for
`wait_for_function` to do, without an eval: `wait_for_attribute` (aria-busy,
data-state, a class landing), `wait_for_value` (a specific field settling
after an autofill or a debounce), `wait_for_style_match` (a CSS transition or
animated reveal, which fire no DOM mutation at all), and
`wait_for_count_stable` (a list that stops growing — the reliable "loading
finished" signal for infinite scroll and search-as-you-type). Each returns
`observed` on timeout: the value actually read, so a failed wait tells you
what the page really had.

### Tabs and sessions
`list_tabs`, `navigate_and_wait`, `navigate`, `create_tab_and_wait`, `create_tab`, `activate_tab`, `close_tab`,
`lease_tab`, `release_tab`, `list_sessions`, `get_bridge_status`.
Use `configure_session` to publish a label, purpose, agent id, and default lease
TTL so operators and peer agents can identify ownership.

Prefer `create_tab_and_wait { url }` for normal work: it creates, leases, and
loads the new tab in one call. `create_tab` remains available when an agent
intentionally needs the tab before loading finishes.

### Visual / computer-use tier
| Tool | What it does |
| --- | --- |
| `capture_marked` | Set-of-marks grounding: numbered boxes over viewport elements + a screenshot + a `marks[]` list, for visual reasoning when a DOM scan comes back thin. |
| `capture_at_viewport` | Evidence-grade PNG at an exact logical viewport via CDP device-metrics emulation — deterministic pixels, content hash, persisted capture. One shot: the real metrics are always restored afterwards. `fullPage: true` shoots the whole content box, which is how you see a region `inspect_layout` reported as clipped. |
| `set_viewport_emulation` | **Holds** a tab at an exact viewport so you can drive and read the page at that size. Auto-clears on a refreshing deadline (default 120 s), on tab close, on lease release, and on bridge/session loss. |
| `set_media_emulation` | Holds a tab in an emulated media state — `prefers-color-scheme: dark`, `forced-colors`, reduced motion, `print`. Flips the media queries the page itself reads, so the site's own theme logic runs. Same fences. |
| `capture_element` | Screenshot cropped to one element (works inside an iframe), with the same evidence block as `capture_at_viewport`. Far cheaper than a full capture when you only need one component. |
| `clear_viewport_emulation` | Restore the tab's real metrics. Idempotent, and allowed even while automation is paused. |
| `highlight_element` | Point at an element *for the user* (cursor glides, "👀 here" chip). Allowed even while automation is paused. |

### Interruptions and handoff
| Tool | What it does |
| --- | --- |
| `detect_interruptions` | Find task-blocking overlays: cookie-consent surfaces, skippable ads, bot-challenge/CAPTCHA walls. |
| `handle_interruption` | Act on one the way a person would — visible controls only, no evasion. Consent defaults to *reject non-essential*; accepting tracking needs explicit user approval. |
| `handle_dialog` | Resolve an `alert`/`confirm`/`prompt`/`beforeunload` that has frozen a tab. |
| `request_human_handoff` | Step aside for a login, 2FA, CAPTCHA, or payment: an on-page banner explains why and blocks until the human resumes. |

### Teach mode (record a workflow, get an automation)
`start_recording`, `stop_recording`, `include_recording_tab`,
`exclude_recording_tab`, `list_recordings`, `read_recording`,
`read_recording_screenshot`, `delete_recording`, `recording_diagnostics`, and
`wait_for_user_action` (live-shadow the user's next actions).
See [`docs/teach-mode.md`](docs/teach-mode.md).

### Flows (replayable workflow memory)
`list_flows`, `get_flow`, `save_flow`, `delete_flow`, `list_flow_revisions`,
`restore_flow_revision`. A flow is a captured, parameterized workflow stored as
data, so a later session replays what an earlier one discovered instead of
rediscovering the site. `tools/run-flow.mjs` is the executable specification of
the replay contract. See [`docs/flows.md`](docs/flows.md).

## What the user sees

Nothing happens invisibly. A **persistent virtual cursor** glides to each
action point (the action fires when it lands), ripples, labels itself, and dims
to 45% when idle — surviving across actions and reappearing after navigation. A
**visual action indicator** draws a glowing outline and a label chip (⚡ click,
⚡ type · 12 chars, ⚡ key Enter…) wherever the agent acts, fading after ~1.5s.
Both use inline styles and the Web Animations API, so they render on strict-CSP
pages and never affect page behavior. Toggle from the options page.

The extension **popup** shows bridge status, attached sessions, and tab leases,
and offers pause/resume and reconnect. The **options page** configures the
bridge endpoint, website access, and destructive-action patterns.

## Multi-session use

Run several agents at once and nothing special is required: each MCP client
launches its own `mcp-server/index.js`, which attaches as a session against the
shared broker. The broker leases the active tab to whichever session first acts
on it. For explicit control use `lease_tab` / `release_tab` / `list_sessions`;
a session that tries to act on someone else's tab gets
`TAB_LEASED_TO_OTHER_SESSION`. `get_bridge_status` reports `sessions[]`,
`leases[]`, the calling session's bound tab, and that session's lanes.

Subagents launched inside one client share that one MCP session. Give each a
stable `lane` and prefer an explicit `tabId`. A lane's default tab is the last
tab that lane created or bound with `lease_tab` / `use_tab`. Passing `tabId` on
an ordinary tool runs there and leaves the default where it is. With no
`tabId`, the default lane refuses to guess once the session holds tabs in two
or more lanes (`TAB_AMBIGUOUS`). A tab held by another lane of the same session
is `LANE_TAB_MISMATCH` and the error names the lane, not the page.

Once a lane has a default, an ordinary command cannot silently jump to an
unrelated, unleased tab id: the broker returns `SESSION_TAB_MISMATCH`. Adopting
a different existing tab is explicit — call `lease_tab` or `use_tab`. Tabs
created by the same lane are already leased and remain addressable by id.

With the optional tab-group permission, each lane gets one Chrome or Edge tab
group. Headless sessions use the same lanes and do not create groups.

MCP host names are published automatically at initialization. For explicit
identity call `configure_session`, or set `BROWSERCTRL_SESSION_LABEL`,
`BROWSERCTRL_SESSION_PURPOSE`, `BROWSERCTRL_AGENT_ID`, and
`BROWSERCTRL_DEFAULT_LEASE_TTL_MS` in that agent's MCP environment.

See [`docs/multi-session.md`](docs/multi-session.md) for the lease state
machine and wire protocol.

## Configuration

The broker listens on two ports:

| Endpoint | Default | Override |
| --- | --- | --- |
| Browser-extension WS | `127.0.0.1:8081` | `--extension-port` / `WS_PORT` |
| MCP-client WS | `127.0.0.1:8082` | `--client-port` / `BROWSERCTRL_CLIENT_PORT` |

The extension endpoint is hardcoded in `extension/background.js`, so keep it on
`8081` unless you also edit that file and reload the extension. The client
endpoint is discovered at runtime through the handshake file, so it can move
freely.

```bash
./start.sh --extension-port 8081 --client-port 28082 --auto-fallback
WS_PORT=8081 BROWSERCTRL_CLIENT_PORT=28082 ./start.sh
```

Other env vars: `WS_HOST`, `WS_AUTO_FALLBACK`, `WS_FALLBACK_ATTEMPTS`,
`BROWSERCTRL_HOME` (default `~/.browserctrl` — handshake file, captures,
standalone flow storage), `BROWSERCTRL_TOOL_PROFILE=standard` (publish the
common browser-automation tools instead of the full specialist surface), and
`BROWSERCTRL_TOOL_SCHEMA_MODE=compact` (shorter descriptions and result safety
envelope for lower model-context cost). Every `BROWSERCTRL_*` variable also accepts its old
`WEBCTRL_*` spelling; the legacy name still works but prints a one-time
deprecation warning on stderr. Full matrix in
[`docs/dom-bridge-operations.md`](docs/dom-bridge-operations.md).

## Upgrading from WebCTRL

The project was renamed WebCTRL → BrowserCTRL. Nothing breaks silently — every
renamed surface either migrates itself or keeps a back-compatible fallback —
but three things want a human in the loop.

**Handled for you**

| Surface | What happens |
| --- | --- |
| Env vars | `BROWSERCTRL_HOME`, `BROWSERCTRL_CLIENT_PORT`, `BROWSERCTRL_CAPTURES_DIR`, `BROWSERCTRL_HAR_DIR`, `BROWSERCTRL_EDITION`, `BROWSERCTRL_BROKER_CONFIG`, `BROWSERCTRL_BROKER_FOREGROUND`. The `WEBCTRL_*` names still work and print a one-time deprecation warning naming the replacement. |
| State directory | The broker moves `~/.webctrl` to `~/.browserctrl` on its next start (`rename(2)`, with a copy fallback across filesystems). Your pairing token, handshake, captures, HAR files and flows come along. It **skips** the move while a live broker holds `~/.webctrl/broker.lock` and says so in the log — so stop the old broker first, or just let the next restart do it. |
| Extension storage | The service worker copies the old `webctrl*` `chrome.storage` keys to their `browserctrl*` names on first start, then deletes the old ones. Your pairing token, origin allowlist, gate-policy mode, popup preferences and recordings survive; you do **not** need to re-pair. |
| systemd | `./linux/install.sh` detects an enabled `webctrl-broker.service`, stops/disables/removes it, then installs `browserctrl-broker.service`. |

**Do yourself**

1. **Reload the extension** (`chrome://extensions` → BrowserCTRL → ⟳). The
   storage migration runs on that first service-worker start.
2. **Restart the broker** so it picks up the new state directory — e.g.
   `./linux/install.sh`, or kill the pid in `~/.webctrl/broker.json` and let
   the next MCP call respawn it.
3. **Update your MCP client config** if it names the binary: `webctrl-mcp` is
   now `browserctrl-mcp`. Configs that point at
   `node <repo>/mcp-server/index.js` need no change. The MCP `serverInfo.name`
   is now `browserctrl-bridge`.

Two things are deliberately *not* migrated:

- **Firefox.** The add-on id changed from `webctrl@hermes.local` to
  `browserctrl@teckmedia.us`, so Firefox treats this as a new add-on and
  abandons profile data stored under the old id. Firefox support is untested,
  which is why this was an acceptable trade.
- **Safari.** The previously-committed Xcode project was generated output that
  had drifted ~2200 lines behind `extension/`, so it was removed from version
  control and gitignored rather than renamed in place. `build.sh` now
  regenerates it as `BrowserCTRL` (bundle id `us.teckmedia.browserctrl`) and
  re-syncs `extension/` on every build. An old `xcode/WebCTRL/` tree in an
  existing checkout is detected and regenerated automatically.

## Development

```bash
node extension/test/page-logic.mjs   # page-side logic vs a fake DOM (no browser)
node extension/test/recorder-logic.mjs # shadow-field recording + redaction (no browser)
node extension/test/recording-isolation-logic.mjs # recording admission/lifecycle races
node extension/test/tab-groups-logic.mjs # optional agent groups against mocked APIs
node broker/test/smoke.mjs           # broker end-to-end (spawns its own broker
                                     #  on ports 19081/19082, no browser needed)
node broker/test/flow-store.mjs      # flow storage + revisions
node tools/flow-runner-self-test.mjs # replay checkpoints against a fake MCP server
node tools/cli-self-test.mjs         # schema discovery and safe recovery commands
node tools/self-test.mjs             # fixture-driven regression suite
                                     # (needs the extension paired + a broker)
node tools/recording-self-test.mjs   # opt-in: scoped recording across origins
node tools/multi-agent-recording-self-test.mjs # opt-in: two agents plus human recording
```

The page, recorder, broker, and flow-store checks need no live browser.
`page-logic.mjs` extracts the functions that execute inside the page — layout
verdicts, the structured waits, console/network cursors, accessibility-tree
flattening — and runs them against a hand-built DOM, which is where the subtle
derivation bugs live. `smoke.mjs` spawns a real broker with a fake extension
and a fake MCP client and asserts routing, leasing and argument forwarding.

The self-test serves `tools/fixtures/selftest.html` locally and drives it
through the bridge over MCP stdio, asserting tool behavior against
version-controlled ground truth. Exit 0 = all assertions passed.

`recording-self-test.mjs` uses a deliberately released setup tab, refuses to
replace an active recording, and retains its test recording for inspection.
It checks recording scope, agent-mutation denial, and same-tab cross-origin
navigation. `multi-agent-recording-self-test.mjs` checks two persistent agents
against a third demonstration tab and verifies grouping when permission is
enabled. Shadow-field targeting and redaction also have deterministic tests.
Reload the unpacked extension after updating it before running live tests.

Further reading: [`docs/agent-playbook.md`](docs/agent-playbook.md) — field
notes from driving real sites, where every rule exists because someone hit the
failure it prevents.

## Sponsors

BrowserCTRL is free and Apache-2.0 licensed, and it stays that way. There is no
paid tier, no open-core split, and no feature held back for a commercial
edition.

It is also not free to keep working. Browsers ship every four weeks, sites
rewrite their DOM without warning, and MV3 moves under us — most of the
maintenance here is chasing a moving target so that your agents don't break on
a Tuesday.

**[Sponsor BrowserCTRL →](https://github.com/sponsors/Teck-Media-Group-LLC)**

Sponsorship funds two things, and nothing else:

- **Maintenance** — browser-update breakage, the Firefox and Safari builds,
  release testing against real sites, and answering issues.
- **More agent-first tooling** — the same idea aimed at new surfaces. Its
  sibling [ComputerCTRL](https://github.com/Teck-Media-Group-LLC/ComputerCTRL)
  does this for the desktop. Both are built on the belief that agents should
  drive the software you already use, visibly and verifiably, rather than
  replacing it with an API.

**If your company runs agents against a browser in production, this is the ask.**
BrowserCTRL is probably saving your team the weeks it takes to build a bridge
like this, and company sponsorship is what makes maintenance sustainable rather
than something one person does on weekends. Sponsoring organizations get their
logo here and in the docs, and a direct line for issues that are blocking you.

Individual sponsorship helps too, and is genuinely appreciated — but no one
should feel obliged. Using it, reporting a good bug, or telling someone else it
exists are all real contributions.

## Contributing

Issues and pull requests are welcome. Two things worth knowing before you start:

- **Run `node tools/self-test.mjs`** against a paired extension before opening a
  PR that touches the extension or the bridge. It catches the class of
  regression that unit tests miss.
- **Security-sensitive changes** — anything touching the gate, website access,
  leases, or the quarantine envelope — should say in the PR description what
  the change does to the threat model in
  [`docs/security.md`](docs/security.md). Please report vulnerabilities
  privately per [`SECURITY.md`](SECURITY.md) rather than in a public issue.

## License

[Apache-2.0](LICENSE). Copyright 2026 Teck Media Group LLC.

Transient disconnects now resume the same agent session within a five-minute grace window, preserving tab ownership and headless handles. Bound sessions use a 60-minute idle limit; failed resume produces a one-time reset notice. See [Session resilience](docs/multi-session.md#session-resilience) for configuration and limits.
