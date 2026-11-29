# BrowserCTRL performance and SPA behavior — 2.49.0

This release optimizes the WebExtension provider. It does not assume a quiet
DOM means that an application finished saving. Workflow postconditions, target
identity checks, recording isolation and tab leases still apply.

## Changes

- The visible action indicator moves instantly by default. Options → Animate
  cursor movement restores the previous 180–650 ms demonstration glide.
- Command responses include `timing.extensionMs`; query actions also expose
  discovery, indicator, action and after-evidence durations. MCP adds
  `bridgeRoundTripMs` (includes connection setup when required). Screenshot
  metadata reports capture and total processing duration. These overlap: do
  not sum parent and child timings.
- `get_page_snapshot {detail:"identity"}` reads URL/title/readiness without
  traversing and hashing the DOM. The automation runner uses this for URL
  binding checks. Full snapshots remain the default.
- `find_elements` and query-based mutating actions accept `containerSelector`.
  It must identify one container. Results stay inside its composed subtree;
  missing/ambiguous containers fail instead of falling back to the document.
  Scoped lookup is DOM-only, with no closed-shadow accessibility fallback.
  Unscoped discovery retains full accessibility coverage and inspects AX
  candidates in bounded batches of four independent reads. Browser input is
  still sequential. The headless provider explicitly rejects this scope
  parameter rather than silently acting outside it.
- General pointer-row discovery scores text before doing geometry, style and
  overlay work for nonmatching nodes.

## Structural index

`page-index.js` runs in the extension's isolated world, separately for each
document/frame. It is built lazily on first discovery. Mutation observers
update node membership, including open shadow subtrees. Queries drain pending
records synchronously so same-task DOM updates are visible. Existing nodes
are checked for newly attached open shadow roots because `attachShadow` itself
does not emit a DOM mutation. A changed route URL rebuilds the structure; a
full navigation creates a new document and index.

Only structure is reused. Names, values, disabled state, geometry, visibility,
styles and overlay context are read again on every query. This covers
programmatic input updates, CSS changes, scrolling and virtualized node reuse
without depending on those events producing mutation records. Newly indexed
handles record node identity and semantic context; a detached/recycled control
or route change fails with `STALE_ELEMENT` before dispatch. Handles are bounded
to 1,000 entries and structure to 30,000 nodes (25,000 for exact resolution).
An incomplete index fails explicitly. Fresh discovery is required after expiry.

Pages open before the extension update may initially use uncached discovery;
newly loaded pages receive the index. Closed roots still use Chromium's AX
path on unscoped discovery. A DOM-only scope must be chosen accordingly.

## Screenshots and readiness

Snapshots, marked captures and `reportVisual` share one viewport capture path:

| `screenshotPreset` | Output |
| --- | --- |
| `quick` (default) | JPEG, longest edge at most 1280 px; configurable with `maxWidth` |
| `detail` | Higher-quality JPEG, longest-edge budget at least 2048 px |
| `evidence` | Native PNG pixels, no resize or recompression |

The name `maxWidth` denotes the longest-edge budget, bounded to 320–4096.
Capture metadata includes actual image dimensions, CSS viewport dimensions and
`cssPixelsPerImagePixelX/Y`. Multiply an image coordinate by its corresponding
scale to obtain viewport CSS coordinates for a coordinate action. DOM marks
already use CSS coordinates. MCP retains this metadata alongside image content.
`capture_element` provides a focused PNG crop; `capture_at_viewport` remains
an evidence PNG with temporary viewport restoration in `finally`.

CDP captures the exact target tab. The fallback verifies active-tab identity
before/after capture. Both paths check document time origin, URL, viewport, DPR
and scroll position; a mismatch discards the image. This does not claim an
atomic screenshot-plus-DOM snapshot while a page animates. No screenshot cache
is used. Browsers lacking the worker image APIs return native pixels with
`resizeUnavailable:true`, without invented image-coordinate scale factors.

After-action and marked-capture waits now use two painted frames and a short
DOM quiet window, with an upper bound. Results report `readiness.settled` and
the reason; a busy/hidden document can time out. This is visual readiness,
never confirmation of network completion or a saved business value. Viewport
capture uses the same approach with a 350 ms bound; an explicit `settleMs`
continues to request a fixed delay.

## Verification and measurement

`node tools/performance-spa-self-test.mjs` launches a temporary Chromium profile
and checks isolated-world state, scopes, recycled/replaced nodes, live values
and layout, late shadow roots, synchronous mutations, routes, paint timeouts,
image resizing and coordinate mapping. It prints a small repeated benchmark.
Run `tools/spa-overlay-self-test.mjs` for closed/open-shadow overlays, hit tests,
trusted clicks, zoom and DPR; `tools/container-target-self-test.mjs` checks exact
container resolution. These fixtures do not access customer pages.

The final isolated test run passed 34 assertions. On the 1,200-row fixture,
five samples measured median lookup times of 11.5 ms both without and with
the index, and 0.4 ms when scoped to the requested row. Full snapshots took
6.4 ms while identity-only snapshots were below the timer's displayed
precision. Earlier index differences were within run-to-run noise; the index
alone is not a demonstrated general speedup on this small fixture.
The predictable gain is removing cursor animation waits. Measure real command
timings on representative SPAs before changing further discovery defaults.

The open/closed-shadow overlay suite passed at DPR 1 and 2 with 125% CSS zoom,
along with 14 container-target fixtures, existing page/recording logic tests,
49 workflow engine/Viewer tests, CLI and flow-runner tests, MCP/provider unit
tests, and the storage settings UI test. Browser-specific packages passed
manifest verification. These are source/fixture results: the installed Edge
extension still needs a manual reload before the full live bridge test. The
browser-control tool blocks extension-management pages, so this update did
not reload the installed extension or restart the live broker.
