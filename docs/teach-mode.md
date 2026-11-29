# Teach mode — record a workflow, get an automation

The user demonstrates a repeatable workflow once in their real browser; an
agent reads the recording and builds a verified, replayable automation.
Designed for cross-site back-office flows (e.g. Intercom conversation →
update HubSpot contact → update a custom admin backend).

## How recording works

- **User-controlled.** Start/stop from the BrowserCTRL popup ("● Record", name the
  workflow) — or via the `start_recording`/`stop_recording` tools when the
  user asks the agent to drive. `stop_recording` flushes the coalesced raw
  events and stores the completed recording in extension storage. The toolbar
  badge shows **REC** while active.
- **Scoped by an explicit human demonstration.** Starting from the popup or
  `start_recording` reserves the active human tab by default; pass `tabIds` to
  reserve several deliberate starting tabs. Use the popup’s **Include active
  tab** / **Exclude active tab** controls or `include_recording_tab` /
  `exclude_recording_tab` to change scope. The recorder follows a child tab
  opened from an included human tab by default, but never an agent-created,
  leased, or in-flight agent tab. Same-tab navigation remains in scope across
  pages and origins.
- **What is captured** (`recorder.js`, only on included tabs, across their
  navigations):
  - `click` — target element descriptor
  - `change` — field descriptor + final value (checkbox/radio → `checked`,
    select → chosen option label)
  - `input` — coalesced final input/contenteditable value after 1.2s idle or
    when recording stops (never one event per typed character)
  - `enter` / `submit` — Enter-key submits and form submissions
  - `key` — opt-in keyboard shortcuts and non-text control keys
  - `navigate` / `tab_switch` — page and tab context from the background
- **Element descriptors are semantic**: tag/type/role/name, aria-label,
  placeholder, associated `<label>`, trimmed inner text, href, plus a
  `cssHint` (short structural path) and geometry. The semantic fields are for
  re-grounding; **cssHint is a hint, not a contract**.
- **Privacy**: values in password fields, `cc-*`/OTP autocomplete fields, and
  fields whose label matches secret-ish patterns (password/token/api key/card
  number/cvv/ssn) are recorded as `«redacted:reason»`. Recordings live only in
  the extension's local storage; 10 most recent kept, 500 events max each.
- `trusted` describes the browser event only. It is not proof of human intent:
  CDP and page helpers can create trusted events. Scope/provenance is the
  authority. Every event and snapshot carries the recording generation plus
  tab inclusion provenance (`start`, `manual`, or `child`).

## Shared-browser isolation

The broker sends lease and in-flight ownership metadata with every command and
every topology status update. Recording admission uses that command-time
snapshot, not a slower status poll. Agent-owned or currently executing tabs
are omitted from events, navigation context, tab switches, and screenshots.

An included tab is a durable human reservation. BrowserCTRL rejects agent
mutations with `RECORDING_TAB_PROTECTED` before page work begins; a narrow
read-only observer set (scan/find/read/diagnostics and waits) can inspect it
without obtaining a lease or extending agent ownership. A denied command does
not remove the human scope.

If broker ownership is disconnected or stale, recording pauses closed and
stores the pause diagnostic; it does not append uncertain events. After a full
browser restart, old numeric tab IDs are never resumed automatically: manually
include the current tab to revalidate a new scope. `read_recording` summaries
expose `includedTabIds`, isolation state, and event provenance so multi-site
flows remain attributable.

Keyboard capture is separately opt-in through the popup's "Capture keyboard
shortcuts" checkbox or `start_recording { captureKeystrokes: true }`. It
captures modified shortcuts (for example `Meta+Shift+K`), single-key app
shortcuts outside editors, and non-text control keys. Ordinary typing in
inputs, textareas, selects, and contenteditable regions is never captured
key-by-key; final field values continue to use the redacted `change` event.

Clicks are observed from primary `pointerdown` with a deduplicated `click`
fallback. This survives React/SPA controls that unmount or navigate before a
normal click listener can describe them. Recorded input and click events can
trigger the opt-in post-action screenshot path. Events also include a
`pageUrlShape` hint: an identifier-like final URL segment is represented as
`:recordId`. The exact URL remains provenance only; the agent decides whether
the workflow targets the current record, a ticket type, or a reusable entry
page when it parameterizes the resulting flow.

For complex SPAs, call `recording_diagnostics` on the exact tab before the
user starts teaching. It safely re-injects the idempotent recorder when a tab
was already open, confirms whether the content script is armed, and reports
the last acknowledged event counters. Treat a non-responding recorder as a
hard preflight failure: reload the extension/page before asking the user to
teach.

## Page snapshots (optional, v2.7.0)

Recordings can capture downscaled JPEG snapshots after recorded UI actions as
well as at load/tab-switch moments — for workflows where the visual state
matters, including single-page applications. Opt-in via the
popup's "Capture page snapshots" checkbox (persisted preference) or
`start_recording { captureScreenshots: true }`; default **off**, because
screenshots embed whatever third-party data is on screen and value redaction
cannot scrub pixels. Bounded: max 40/recording, ≥1.5s apart, ≤800px wide,
active-tab only. `read_recording` returns snapshot *metadata* only; fetch an
individual image with `read_recording_screenshot` (returned as real MCP image
content). Use sparingly — the semantic event descriptors usually suffice.

## Live shadowing (v2.8.0)

`wait_for_user_action` long-polls the ACTIVE recording: it parks (~25s max
per call, loop to keep waiting) and returns the moment the user acts, with
everything newer than the `afterTs` cursor. This turns teach mode from
"record then read" into "watch me in real time": the agent can narrate its
understanding step-by-step, ask about a step right after it happens, or take
over the moment the user says "now you do the rest".

Cost model: the long-poll returns only when events exist, so tokens scale
with the number of user actions (≈100–300 tokens per event batch plus
whatever the agent says about it) — NOT with elapsed time. Shadowing a
20-step workflow costs roughly 10–30k tokens; reading the same workflow
post-hoc from the recording is ~2–5k. Default to post-hoc for pure learning;
shadow when the interactivity earns its cost.

## Agent tools

| Tool | Purpose |
|---|---|
| `start_recording` / `stop_recording` | drive recording on the user's behalf (usually the user uses the popup) |
| `list_recordings` | summaries: id, name, event count, origins touched |
| `read_recording` | full event stream (defaults to most recent stopped) + snapshot metadata |
| `read_recording_screenshot` | one snapshot as MCP image content |
| `wait_for_user_action` | live long-poll for the user's next action(s) in the active recording |
| `recording_diagnostics` | confirms the recorder is attached/armed on the intended SPA tab |
| `delete_recording` | requires user-approved `confirmSensitive: true` |

## Focused path for small models

Keep the first pass narrow: diagnose one tab, capture one goal, and turn that
recording into one named flow. `recording_diagnostics --tabId 123` checks the
recorder before teaching. After the user stops recording, call
`list_recordings`, then `read_recording --recordingId <id>` — the argument is
`recordingId`, not `id`. Parameterize the values that vary between runs, build
query-targeted steps with explicit postconditions, and call `save_flow` with
the resulting flow object. The flow is then reusable memory: `list_flows`,
`get_flow --name <name>`, and `node tools/run-flow.mjs <name>` all resolve the
saved name rather than needing the original recording again.

The bounds are deliberate: extension storage keeps the 10 most recent
recordings, each recording has at most 500 events, and optional snapshots cap
at 40 per recording. Use the small discovery surface before improvising:
`browserctrl tools --query <goal> --compact-json --limit 8` accepts limits 1
through 100 and ranks exact tool names before description matches.

## Turning a recording into an automation (the playbook)

1. **Read** the recording; segment it by `navigate`/`tab_switch` boundaries
   into per-site phases. Note the origins — each is a workflow stage.
2. **Interview the user** about intent, not mechanics: which values were
   *inputs* (vary per run — e.g. the customer email from Intercom) vs
   *constants* (always the same dropdown choice)? What signals "done"?
   Recordings show WHAT was done; the user explains WHY.
   Treat record identifiers, customer text, ticket-specific links, and the
   current conversation URL as candidate parameters. For inbox workflows,
   prefer a `current-tab` entry contract over navigating back to the captured
   conversation URL.
3. **Rebuild each step semantically**: ground clicks/fills with
   `find_elements` queries built from the recorded `fieldLabel`/`ariaLabel`/
   `text`/`name` (regex alternatives welcome). Do not replay `cssHint` or
   geometry unless semantics fail; if both fail, `inspect_element` and ask.
4. **Verify every mutating step** with an explicit postcondition: a changed
   URL, visible confirmation text, a changed value/attribute, or a returned
   record. Use the `after` fingerprint as supporting evidence, not proof that
   an unchanged fingerprint means the action failed; some valid actions leave
   the page fingerprint unchanged.
5. **Respect redactions**: `«redacted:…»` values are never known to you.
   If the workflow needs one (a login), design around it — takeover handoff
   (highlight_element + user acts) rather than asking for the secret.
6. **Write the automation down** as a repo skill/playbook file: numbered
   steps, the find query + action + verification for each, inputs listed at
   the top. The user's "button" is invoking that skill; the agent executes it
   live with the same tools, adapting via find_elements when pages drift.
7. **Dry-run** end-to-end with the user watching (cursor narrates), on a
   throwaway/test record where possible, before calling it done.

## Multi-session note

Recordings are global to the extension (not leased per session) and any agent
session can read them, but capture scope remains the user’s durable tab
reservation. Don't delete another session's recording without the user's
say-so.
