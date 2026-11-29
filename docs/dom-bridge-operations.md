# BrowserCTRL bridge operations

## Architecture in one paragraph

The broker (`broker/index.js`) is a long-running daemon that owns two
WebSocket endpoints: `127.0.0.1:8081` for the browser extension and
`127.0.0.1:8082` for MCP-server thin clients. Each MCP client (Claude Code,
Cursor, etc.) spawns its own `mcp-server/index.js` over stdio; that thin
client auto-spawns the broker via `~/.browserctrl/broker.json` if it isn't
already running, then attaches as a session. See
[`multi-session.md`](multi-session.md) for the full architecture write-up.

## Broker host/port configuration

| Endpoint | Default | CLI flag | Env var | Config-file key |
| --- | --- | --- | --- | --- |
| Extension | `127.0.0.1:8081` | `--extension-port` | `WS_HOST` + `WS_PORT` | `host`, `extensionPort` |
| MCP client | `127.0.0.1:8082` | `--client-port` | `BROWSERCTRL_CLIENT_PORT` | `clientPort` |

Other knobs:

- `--auto-fallback` / `--no-auto-fallback` (env `WS_AUTO_FALLBACK`)
- `--fallback-attempts <n>` (env `WS_FALLBACK_ATTEMPTS`, default 5)
- `--foreground` (env `BROWSERCTRL_BROKER_FOREGROUND`)
- `--config <path>` (env `BROWSERCTRL_BROKER_CONFIG`)
- `$BROWSERCTRL_HOME` overrides the handshake/lock/log directory (default `~/.browserctrl`).

Every `BROWSERCTRL_*` variable above also accepts its pre-rename `WEBCTRL_*`
spelling (`WEBCTRL_HOME`, `WEBCTRL_CLIENT_PORT`, `WEBCTRL_CAPTURES_DIR`,
`WEBCTRL_HAR_DIR`, `WEBCTRL_EDITION`, `WEBCTRL_BROKER_CONFIG`,
`WEBCTRL_BROKER_FOREGROUND`). The new name wins when both are set; the legacy
name prints a one-time deprecation warning on stderr. The fallback lives in
`broker/src/env.js` and is shared by the broker and the mcp-server.

If `~/.browserctrl` does not exist but the pre-rename `~/.webctrl` does, the
broker migrates the directory (rename, with a cross-filesystem copy fallback)
on first resolution — unless a live broker still holds `~/.webctrl/broker.lock`,
in which case it keeps using the old directory and logs why.

The extension endpoint must stay on `8081` unless you also rebuild the
extension — `extension/background.js` hardcodes that URL. The client
endpoint can move freely; thin clients discover it via the handshake file.

Examples:

```bash
# Foreground broker on the defaults.
./start.sh --foreground

# Move the client endpoint off 8082 (extension stays on 8081).
node broker/index.js --client-port 28082 --foreground

# Allow two fallback attempts on both endpoints.
node broker/index.js --auto-fallback --fallback-attempts 2
```

`get_bridge_status` returns:

- `state` (`RUNNING` / `DISCONNECTED` / `OFFLINE` — extension liveness)
- `server.extensionEndpoint`, `server.clientEndpoint`
- `server.portConfig.{host, extensionPort, clientPort}`
- `extension.*` — extension connection state, heartbeat age, last-seen, etc.
- `sessions[]` — every MCP session currently attached, with `boundTabId`
- `leases[]` — every tab lease and the session holding it

If fallback is disabled and a port is occupied, the broker exits with an
actionable diagnostic. Stale brokers (handshake file present but pid dead)
are auto-evicted on the next thin-client spawn — there is no manual cleanup
under normal circumstances.

## Command timeouts

The MCP thin client computes an honest per-tool deadline and sends it with
each command; the broker clamps it to `[5s, 180s]`:

| Tool | Deadline |
| --- | --- |
| `scan_container_elements` | `maxPasses × (waitMs + 400ms) + 5s` (15s–175s) |
| `wait_for_selector` | requested `timeoutMs` + 5s |
| `get_page_snapshot` (with screenshot) | 25s |
| everything else | 15s |

The thin client waits 5s longer than the broker deadline, so the broker's
`COMMAND_TIMEOUT` (which names the tool and duration) always beats the
client's generic timeout.

## Handshake & lock files

- `$BROWSERCTRL_HOME/broker.json` (default `~/.browserctrl/broker.json`, mode `0600`)
  — published once the broker is listening. Holds the client endpoint URL
  and a 64-char hex auth token.
- `$BROWSERCTRL_HOME/broker.lock` — `O_CREAT|O_EXCL` lockfile. Prevents two
  brokers from racing.
- `$BROWSERCTRL_HOME/broker.log` — stderr from detached broker processes.
  Rotated to `broker.log.1` (single generation) by the next thin-client
  spawn once it exceeds 5 MB.

## Extension reconnect behavior

MV3 service workers can sleep or reload. The broker reports extension
liveness via `get_bridge_status` with:

- `extension.connectionState` (`RUNNING`, `DISCONNECTED`, or `OFFLINE`)
- `extension.lastSeenAt` / `extension.lastHeartbeatAt`
- `extension.heartbeatAgeMs`
- `extension.heartbeatTimeoutMs`
- `extension.disconnectedAt`
- `extension.disconnectReason`
- `extension.recoveryHint`

Non-status tool calls are rejected with a deterministic
`EXTENSION_DISCONNECTED` payload while the extension is offline or
heartbeat-stale. The payload includes a user-actionable recovery hint
instead of silently hanging. When the extension comes back, the broker
proactively pushes a `STATUS` frame to every connected MCP session.

## MCP session lifecycle

Each MCP-server thin client = one broker session. Sessions are created at
`HELLO` and destroyed on:

- WebSocket close (process exit, crash, `BYE` frame)
- Heartbeat staleness (no traffic for 45s) — the broker closes the socket
  with code `4001`
- Broker shutdown (the broker closes every session with code `1001` before
  removing the handshake file)

Session destruction also releases every lease the session held. See
[`multi-session.md`](multi-session.md) for the lease state machine.

## Layout introspection without eval (v2.36.0)

BrowserCTRL exposes no arbitrary-JS evaluation tool by default. (Since v2.50.0
the user can opt in to `evaluate_script`; see
[security C8](security.md#c8--javascript-execution-is-opt-in-v2500).) The
cost showed up in a real debugging session: `scroll_page` on a container
returned `{x:0, y:0, maxX:0, maxY:0}` — correct, and useless, because `maxY: 0`
means *both* "this content fits" and "this box already grew to its content
height inside an ancestor that clips the overflow". Telling them apart requires
reading the ancestor chain's computed styles, which previously meant leaving
the tool.

`inspect_layout { selector, maxAncestors?, tabId? }` is the purpose-built
answer. It is injection-safe by construction: the caller's `selector` is only
ever handed to `querySelector`, no caller-supplied code is evaluated, and the
whole result travels inside the standard untrusted-page-content envelope
(every class name and tag in it is page data).

Per node — the matched element plus each ancestor up to `<html>`, capped at
`maxAncestors` (default 12, max 40):

- `tag`, `id`, `classes` (truncated), `label` (`<div.app-runtime-content>`),
  `selectorHint` (only emitted when it resolves to exactly one node)
- computed `display`, `position`, `overflowX`, `overflowY`, `width`, `height`,
  `maxHeight`
- `clientWidth/Height`, `scrollWidth/Height`, `scrollTop/Left`,
  `offsetTop/Left`, `rect`, `overflowXPx`/`overflowYPx`
- derived `scrollableY` (overflows **and** `overflow-y` auto/scroll/overlay),
  `clipsChildrenY` (overflows **and** `overflow-y` hidden/clip), and the X twins

The top-level `verdict` is derived mechanically from that chain, never guessed:

1. find the nearest node with `clipsChildrenY`, and the nearest with
   `scrollableY`;
2. whichever is **closer to the element** wins — a scroll container nearer than
   the clipper means the content is reachable after all;
3. a winning clipper sets `blocked: true` and `blockingNode`, and phrases the
   verdict as *"element `<div#panel>` overflows ancestor
   `<div.app-runtime-content>` (block, overflow-y:hidden) — 336px clipped and
   unreachable by scrolling"*;
4. a winning scroller sets `scrollContainer` (with the `selectorHint` to pass
   to `scroll_page`);
5. with neither, the verdict falls back to the window's own scroll range, then
   to "nothing scrolls or clips" — and says so when the chain was `truncated`
   before `<html>`.

`scroll_page` carries the cheap half of the same diagnosis inline: every result
now reports the matched box's `clientHeight`, `scrollHeight`, `clientWidth`,
`scrollWidth` and computed `overflowY`/`overflowX`, and when
`maxY === 0 && scrollHeight === clientHeight` it adds a `hint` (naming the
clipping ancestor when it can find one) plus
`recommendedNextTool: "inspect_layout"`. All additive — existing `{x, y, maxX,
maxY}` consumers are unaffected.

## Held emulations and their safety model (v2.36.0, generalized in v2.37.0)

`capture_at_viewport` overrides CDP device metrics for exactly one screenshot
and restores them in a `finally`. `set_viewport_emulation` **holds** the same
override so a page can be driven and read at a chosen size;
`clear_viewport_emulation` releases it. Both reuse the same preset table and
attach/override code path (`desktop` 1280×720, `mobile` 375×667, or explicit
`width`/`height` in [100, 4096] with optional `mobile` and
`deviceScaleFactor`).

`set_media_emulation` (v2.37.0) holds a CSS **media** state the same way:
`colorScheme` (the dark-mode check), `forcedColors`, `reducedMotion`,
`contrast`, `reducedTransparency`, and `mediaType: "print"` for checking a
print stylesheet on screen. Feature names and values are allowlisted, so
nothing arbitrary reaches `Emulation.setEmulatedMedia`. Because it flips the
media queries the *page itself* reads, the site's own theme logic runs and the
result is indistinguishable from a real user preference — no class toggling,
no injected stylesheet, no page cooperation required. The result's `measured`
field is the page's own `matchMedia` answer; trust that rather than the request
echoed back.

v2.37.0 generalized the bookkeeping to **one record per tab covering every kind
of hold**, so a single `emulationTouch` re-arms them together and one clear
retires them together. `CLEAR_EMULATION` (what the broker fires on lease
release) clears every kind; `clear_viewport_emulation` and
`clear_media_emulation` clear one each. Adding a third kind means adding a spec
resolver, an apply/clear pair and a summary — not another set of fences.

Holding a CDP override changes the user's own browser, so the fences are the
feature:

| Fence | Where | Behavior |
| --- | --- | --- |
| Hard auto-clear deadline | extension | Default 120 s, min 5 s, max 600 s (`autoClearMs`). **Any** command targeting the tab re-arms it, so a live session keeps its viewport and an abandoned one loses it. |
| Tab closed | extension (`chrome.tabs.onRemoved`) | Bookkeeping dropped; the override died with the tab. |
| Debugger detached | extension (`chrome.debugger.onDetach`) | The override lives and dies with the debugger session, so the record is dropped rather than claiming a hold that no longer exists. |
| Lease released / owning session disconnected | broker → extension | The broker sends a fire-and-forget `CLEAR_VIEWPORT_EMULATION`, but **only** for tabs the extension's last status actually reported as emulated. Best-effort: the extension's own deadline is the guarantee. |
| Last MCP session detached, or bridge disconnected | extension | Every held emulation is cleared. |

Two deliberate consequences:

- The 30 s idle CDP auto-detach is **suspended** while an emulation is held
  (same treatment `record_network` already gets), because detaching would
  silently drop the override. Chrome's "being debugged" banner therefore stays
  up for the whole hold — that visibility is intended.
- `set_viewport_emulation` counts as a mutating action and is refused while
  automation is paused. `clear_viewport_emulation` deliberately does not:
  undoing a visible change to the user's browser must never be blocked.

Held emulations are surfaced as `viewportEmulations` and `mediaEmulations` at
the top level of `get_bridge_status` and in `list_sessions`, and in the
extension status payload (`tabId`, the held settings, `expiresAt`,
`msUntilAutoClear`). An emulated tab is never invisible, and `diagnose_page`
reports an active hold as a finding — because what you are looking at is not
the user's real rendering.

## Frame targeting (v2.37.0)

Until 2.37.0 `get_page_snapshot` *reported* iframes while every action could
only reach the top document — the bridge advertised a boundary it could not
cross. Now 26 page-acting tools accept an opt-in frame target, and
`list_frames` discovers them.

**Two ways to name a frame.** `frameId` is exact and comes from `list_frames`;
ids are opaque and change on navigation, so they are never constructible.
`frameSelector` is a CSS selector for the `<iframe>` element in the **top**
document (`element.selectorHint` from `list_frames`), resolved in the same
round trip, `AMBIGUOUS_FRAME` if it matches more than one.

**How the frame is enumerated.** A probe is injected into all frames and
Chrome's per-result `frameId` is read back. This deliberately avoids the
`webNavigation` permission and its "read your browsing history" install
warning, for a capability that does not need it. Frame results are correlated
back to top-document `<iframe>` elements by resolved `src`, then by origin, so
a frame that navigated within its origin still matches its host element;
`element.matchedBy` says which rule fired.

**How the frame target is threaded.** The resolved frame id is stamped onto the
per-command tab object, and `runInPage` reads it. That is one change point
rather than ~50, and — more importantly — it guarantees that the read, the
action, the **sensitive-action gate probe**, the visual indicator and the
after-state evidence all execute in the *same* document. A gate that probed a
different frame than the one being acted on would be a gate that can be walked
around.

**Security properties, all enforced per frame:**

- Website access is checked against the **frame's** document URL
  (`destinationAllowed(frame.href || frame.url)`). `href` is the pre-redaction
  URL; `frame.url` is null when the frame was refused. A cross-origin frame
  does not inherit its host page's permission. A blocked pattern wins over an
  allow match.
- `_pageContext` reports the frame's own identity — `isFrame`, `frameId`,
  `url`, `origin`, `crossOrigin`, plus `topUrl`/`topOrigin` — so third-party
  frame content can never masquerade as the top page. Rule 6 of the
  untrusted-content envelope tells the model that third-party frame content
  (ads, embeds, widgets) is the least trustworthy input on the page.
- Frames website access refuses are redacted in `list_frames` exactly as
  refused tabs are in `list_tabs`. The record includes `rule` and, for a
  block, `pattern`, and does not include the page address.

**Documented limits — real constraints, not oversights:**

| Limit | Why |
| --- | --- |
| Only injectable frames appear | Sandboxed frames without `allow-scripts`, and some `about:blank`/`data:` frames, cannot be scripted at all. They are counted in `unreachableElementCount` rather than silently omitted. |
| Element ids are per-document | A `data-browserctrl-id` minted by a scan of frame 7 never resolves in the top document. Pass the SAME `frameId` to discovery and to the action; `ELEMENT_NOT_FOUND` says so explicitly when a frame was targeted. |
| Coordinate tools refuse frame targeting | `click_coordinates`, `drag_coordinates`, `capture_marked` and `capture_at_viewport` are defined in top-level viewport space. Mixing a frame-relative rect with a viewport-relative click is a *wrong click*, not an error, so it is refused loudly with `FRAME_TARGET_UNSUPPORTED`. `capture_element` is the exception: it translates the frame-local rect into page space by adding the host `<iframe>`'s offset. |
| Tab-level actions refuse it | Navigation, tab management and emulation apply to the whole tab by definition. |

## Reading the console incrementally (v2.37.0)

`read_console` used to re-read the whole ring buffer on every poll and had no
answer at all for a page loaded before the extension.

- Every entry carries a monotonic `seq`; every result returns `lastSeq`. Pass
  it back as `sinceSeq` to get only what is new. Sequence numbers survive
  buffer eviction and `clear`, so a cursor is never invalidated.
- If the 300-entry ring evicted entries the cursor had not reached, the result
  reports `droppedBeforeCursor` — "you fell behind" is a different answer from
  "nothing new", and silently returning a gap would be worse than either.
- Entries from a pre-2.37 `capture.js` have no `seq`; one is synthesized from
  position so an older page still pages correctly.
- Stack traces are captured for `warn`/`error` and uncaught failures only, and
  returned only with `includeStack: true`. Building a stack costs real time,
  and chatty pages emit `console.log` by the hundred.
- `source: "auto"` (default) reads the page buffer and, when it is absent,
  falls back to the CDP `Log`/`Runtime` domains. `Log.enable` **replays** the
  browser's stored entries, which is what makes this a real answer rather than
  "reload and retry" — and it also surfaces messages `console.*` never saw at
  all: CSP violations, blocked mixed content, failed subresource loads,
  deprecation notices. Console history from *before* the enable is
  unrecoverable, and the result says so rather than implying a complete log.

`read_network` gets the same cursor treatment plus `onlyErrors` (4xx/5xx **and**
transport failures that have no status — the CORS/blocked/offline case),
`minStatus`/`maxStatus`, `slowerThanMs`, `includeBodies: false`, and a per-call
`summary` of `{total, failed, slowestMs, byStatusClass}`.

## diagnose_page: the first call when something is wrong

`diagnose_page` composes console errors, failed requests, interruption
overlays, load state and frame reachability into **one** browser round trip
with a severity-ordered `findings[]` and a top-line `verdict`.

Its real purpose is detecting the conditions that make every *other* tool lie:

- an open JavaScript dialog freezing the tab (every injected script would hang);
- a bot-challenge or access-denied wall being read as the real page;
- a consent overlay swallowing clicks that appear to succeed;
- automation paused in the popup, so mutations are being refused;
- a **held emulation** — what you are looking at is not the user's rendering;
- content inside a cross-origin or unscriptable frame, invisible to top-document
  scans.

It returns `cursors` so the follow-up `read_console`/`read_network` calls are
incremental rather than a re-read.

## Snapshot output and iframe boundaries

`get_page_snapshot` now returns iframe-aware metadata to make DOM composition and automation decisions explicit, including:

- `iframes`: top-level and nested iframe/frame entries with:
  - `frameBoundary` (viewport geometry)
  - `frameUrl` and `origin`
  - `accessLevel` (`same-origin` / `cross-origin`)
  - `hasSameOriginAccess` and `sameOrigin`
  - `title` (when same-origin)
  - `sandbox` (when present)
  - `childFrames` (nested frames, recursively up to depth 3)
  - `childFrameBoundaryCount`
- `iframeSummary`:
  - `total`
  - `sameOriginCount`
  - `crossOriginCount`

For any inaccessible frame, each `iframe` entry includes a structured `accessLimitation` with:

- `code: CROSS_ORIGIN_IFRAME`
- `kind: IFRAME_ACCESS`
- `error` message
- `recoveryHint`
- `manualHandoffRequired` (boolean)

Use these fields to avoid brittle assumptions about full page DOM shape and to decide whether to continue with screenshot-based/manual handoff workflows when cross-origin frames prevent direct read.



## Native file picker/download dialog boundary

Chrome extension APIs cannot automate native OS file picker or save/download dialogs. The bridge detects known triggers (`input[type=file]` and `download` links/areas) and returns a deterministic unsupported-action payload with:

- `code` (`UNSUPPORTED_FILE_PICKER_DIALOG` or `UNSUPPORTED_DOWNLOAD_DIALOG`)
- `manualHandoffRequired: true`
- `capability: NATIVE_DIALOG_BOUNDARY`
- `recoveryHint`
- `screenshotAnchor` with viewport geometry for a manual handoff screenshot

Automation callers should stop, surface the manual handoff hint to the user, and resume only after the user completes the native dialog manually.
