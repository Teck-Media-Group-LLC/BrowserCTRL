# BrowserCTRL UI/UX redesign

Status: design proposal (no extension code changed). Mockups: [`mockups/index.html`](mockups/index.html).
Baseline reviewed: extension 2.54.8 (`popup.*`, `sidepanel.*`, `options.*`, `manifest.json`), README, `docs/site-plugins.md`, `docs/security.md`, `docs/multi-session.md`.

Goal: an average, non-developer person can answer three questions in under five seconds on any surface: **Is it on? What are agents doing? Do I need to do anything?** Safety-critical decisions must be explained in plain words, with wording, color and icon each carrying the risk (never color alone).

---

## 1. Audit

### 1.1 Cross-cutting problems

| # | Problem | Where |
|---|---|---|
| 1 | Three surfaces were designed at different times and look and talk differently (popup and options share a teal "spectrum" skin; the side panel is a separate minimal skin with 14px system styling). No shared tokens. | all |
| 2 | Developer vocabulary leaks everywhere: lease, bridge, broker, endpoint, revision, digest, descriptor, provider, nonce, origin, needs_review, drift, fingerprint, `consequentialHint=true`, tool names (`evaluate_script`, `upload_file`). | all |
| 3 | No single "state of the world" view. The popup shows connection plumbing (endpoint, broker pid, last ping, command count); the side panel opens on Workflows; pending plugin reviews are hidden two taps deep with no badge. | popup, side panel |
| 4 | Safety decisions are buried: the consent sentence for a plugin approval ("Approving lets agents run these verbs, including send steps, without asking each time") is the second-to-last line of a long scroll, after raw JSON. | side panel |
| 5 | Muted/faint text fails WCAG AA in the popup/options skin: `--muted #8a877f` and `--faint #a3a09a` on white are about 3.5:1 and 2.5:1 (need 4.5:1). Text sizes of 9.5-10.5px in the popup. | popup, options |
| 6 | Errors and results are written to a status `<p>` at the bottom of the page (`#notice`, `#plugin-notice`, `#session-notice`) that is often off-screen after scrolling, so a refused action looks like nothing happened. | side panel |
| 7 | Dead ends: "Approved. Refresh to see the current catalog."; "Review expired. Open the revision again"; offline popup shows a red dot and no next step; empty lists say "No agent sessions." with no explanation. | all |
| 8 | Dense, flat structure: the options page is one 10-section scroll; the side panel has five equal-weight nav buttons that wrap at 320px. | options, side panel |
| 9 | Risk level is inconsistently styled. Every button looks the same (neutral outline) whether it is "Refresh" or "End session". Only the bypass radio is red. | all |
| 10 | Keyboard/a11y gaps: several textareas have no `<label>` (Origin allowlist); toggles are bare checkboxes restyled with `appearance:none` and rely on thin borders; the side-panel nav toggles `aria-pressed` buttons rather than a tablist/`aria-current`; no focus management when a review opens; countdown/timeouts are not announced. | all |

### 1.2 Popup (`popup.html` / `popup.js`)

- **First seen:** a teal gradient header, a pill reading `ONLINE` / `CONNECTING` / `UNKNOWN`, then a "Bridge" card with four monospace stats (Endpoint, Broker `v2.54.8 · pid 41822`, Last ping, Commands).
- **Confusing:** "Bridge", "Broker", "Endpoint", "Tab leases", "Teach mode", "Capture page snapshots", "Enable agent tab groups". An unlabeled four-button row: `Workflows ↗`, `● Record`, `Pause`, `Reconnect`. "Pause" means "block all agent actions" but never says so.
- **Unclear states:** `UNKNOWN`; offline shows only a red dot. "Pairing required" exists only on the toolbar badge.
- **Too dense:** four cards plus a button row in 360px with 9.5-11px type.
- **Accessibility:** contrast failures noted above; status conveyed by dot color plus all-caps text only; toggles have no visible state beyond the thumb position.
- **Safety-critical:** Pause is the emergency brake, yet it is a small peer of Reconnect.

### 1.3 Side panel (`sidepanel.html` / `.js` / `.css`)

- **First seen:** header "Workflow studio" with "Connecting"; five buttons (Workflows, Bridge & recording, Site plugins, Sessions, Settings); a list of workflows and a "New workflow / Import package" toolbar. The sidepanel has since become the approvals and session-control surface, but its identity and landing page are still "workflows".
- **"Bridge & recording"** is the entire popup embedded in an iframe: a second copy of the same screen.
- **Site plugins:**
  - Pending list items read `intercom · revision 3 · Review`; stacked changes are lines of `Revision 2 · source agent · no reason · 2026-10-09T…`.
  - The review view prints `Revision 3 · Digest 9f2c…`, then scope as `https://app.intercom.com — covers every path on this origin`, then per-element `<details>` containing raw JSON, a `Pick <name>` button for every element (a destructive-looking edit control inside an approval screen), `Verbs` as `add_note · sensitive · 4 steps`, `Cumulative diff base`, "Update: structured changes" lists, a before/after table of dotted JSON paths, `Provenance`, `Parent revision`, a dry-run caveat, and finally the consent line and buttons.
  - The Approve button is at the very bottom; the review nonce silently expires after 60 seconds and the button disables with a message elsewhere.
  - Weaker-evidence notes ("anchored on test id…", "the only text box inside…") are good content but are one `<p>` among many.
  - Native WebMCP tools: `consequentialHint=true`, `Fingerprint 3fa9c1…`, `needs_review`, `cross-origin`, schema diff table.
  - "History" is described as "One collapsed log per plugin…" with lines like `Revision 2 · rejected · … · source agent`.
- **Sessions:** cards show `real` (provider id), `connected`/`detached`, `in flight`, `tab 482`, and a ticking `detached · resumes for 4m 32s`. "Release tabs" vs "End session" are distinguished by a paragraph of prose. Only refreshes when the tab is clicked.
- **Workflows:** a JSON textarea editor, "Shared files are untrusted; an integrity digest does not establish authorship", `needs_agent`, `needs_review`, "reconciliation". Appropriate for power users, wrong as the default landing.
- **Width:** `max-width:800px` with `padding:14px` works, but button rows wrap unpredictably at 320px, and `iframe` height is `calc(100vh - 110px)`.

### 1.4 Options (`options.html` / `options.js`)

- **First seen:** "BrowserCTRL settings - Bridge pairing, origin policy, and destructive-action protection - your defence layers against prompt-injected pages", then a Connection section demanding `extensionToken` be copied from `~/.browserctrl/broker.json`.
- **Jargon:** origin allowlist, origin patterns, wildcards, loopback, destructive-action gate, regex sensitive-label patterns, `evaluate_script`, `upload_file`, "Memory flows & automations", "Development telemetry" with per-token USD rates.
- **Dangerous default phrased as a dev note:** "If empty, the agent may act on **every** origin (development default)". The most consequential setting has no visual weight. The new "Website access" mode toggle (Allow all websites / Only these websites + Allowed + Blocked) fixes the model; the UI must make the choice and its blast radius obvious.
- **Safety-critical moments:**
  - Turning on JavaScript execution is a single switch whose consequences are in grey 12px text.
  - Uploads: switch plus folder textarea; the "off until a folder is set" rule is only in prose.
  - Bypass mode: good friction (type `I UNDERSTAND THE RISK`), but the card is one of three look-alike cards and the warning appears below the cards, away from the selection.
  - Reset to defaults has no confirmation.
- **Dense:** one 360-line page, ten sections, two textareas of newline-separated patterns, storage and recording archive lists mixed with security settings.
- **Accessibility:** unlabeled textareas, monospace body text in all inputs, a global "Saved" flash that fades (not announced), `Save` stays enabled when nothing changed, no unsaved-changes indication.

### 1.5 Safety-critical moments that need clearer explanation

| Moment | Today | Needed |
|---|---|---|
| Approve a site plugin | consent line buried at the bottom | "What this will let agents do" summary at top, risky steps flagged, consent adjacent to the Approve button, acknowledgement when warnings exist |
| Plugin update weakens evidence or widens scope | `plugin-weaken` paragraphs among tables | A single warning block, plain words, listed before the buttons |
| Enable JavaScript | switch + grey text | confirmation dialog stating what is exposed, and prompting for sites |
| Enable uploads | switch + textarea | require a folder before the switch can stay on; show the folder in the confirmation |
| Allow all websites | n/a (new) | dedicated confirmation; remind that the Blocked list still applies |
| Bypass the destructive-action gate | typed phrase | keep the typed phrase; make the whole card red with icon and put the warning inside the selected card |
| End a session | inline Confirm/Cancel | dialog stating consequences and that it cannot be resumed |
| Agent stopped by the gate | highlight on the page only | surface it on Home as "Needs you" with a "Show me the button" action |
| Pause | small button | largest control in the popup |

---

## 2. Information architecture

**Principle:** popup = glance and brake, side panel = live work and decisions, options = configuration. Technical detail is always one "Details" disclosure away, never the default.

### 2.1 Popup (360px): "Is it on, and can I stop it?"
1. Status headline (one sentence, one pill): *Connected / Paused by you / Not connected* (with a single next step).
2. Attention row: "1 site plugin is waiting for your review" (opens side panel on Reviews).
3. This tab: who is using it (if any).
4. One primary control: **Pause all agents** / **Let agents continue** / **Try again**.
5. Open side panel, Teach by recording.
6. `Connection details` disclosure holds address, version, last check, action count. Telemetry and tab-group opt-in move to Settings > Advanced; recording options show only while recording.

### 2.2 Side panel (320-500px): four tabs + gear
`Home | Reviews (badge) | Agents | Workflows`, with Settings as the header gear (opens options in a tab).

- **Home:** headline status ("2 agents active"), then **Needs you** (plugin reviews, agents stopped by the safety gate), **Working right now** (agents), **Recent activity** (plain-language timeline), a link to Website access. First-run replaces Home with the 3-step setup until completed.
- **Reviews** (was "Site plugins"): waiting reviews first; approved plugins with On/Off; "Tools built into websites" (native WebMCP) in a disclosure; Past decisions (History) in a disclosure; Pick element moves under "Fix or add a control (advanced)".
- **Agents** (was "Sessions"): a card per agent with its tabs, **Take back** (release) and **Disconnect** (end), plus stopped/disconnected states.
- **Workflows:** unchanged functionally; reached by tab rather than being the landing page. Its JSON editor goes behind "Edit as text (advanced)" in a later phase.
- "Bridge & recording" iframe is removed; recording controls live on Home (Teach by recording) and in the popup.

### 2.3 Options: one page, left rail (stacks on narrow widths)
1. **Connection** (pairing code; address behind Advanced)
2. **Website access** (mode, Allowed, Never allow)
3. **Extra permissions** (run code on pages, upload files)
4. **Safety** (when to ask before risky buttons)
5. **Where things are saved** (the four folders, recordings and archives)
6. **Advanced** (pause, action indicator, risky-word patterns, usage estimates, reset)

A sticky bar shows "Unsaved changes: Discard / Save changes" only when dirty.

---

## 3. Plain-language glossary

Technical wording stays available under "Details", in tooltips for repeated terms, and in logs/docs unchanged.

| Technical | User-facing | Notes |
|---|---|---|
| broker / bridge / endpoint | **your agent app** / "connection" / "address" | "Agent app" = the local process agents talk to |
| pairing token / extensionToken | **pairing code** | Explain: proves only your agent app can drive this browser |
| session / client | **agent** | "Claude Code", "Cursor" |
| lease / leased tab | **tab the agent is using** ("holding") | |
| release tab / release_tab | **Take back** (tab) | |
| end session | **Disconnect agent** / **End for good** | Dialog says "cannot rejoin" |
| detached (resume window) | **Disconnected. Can rejoin for 4:32** | |
| in flight | **working on something now** | |
| provider (real / headless) | hide when `real`; **"background browser"** for headless | |
| origin / origin pattern | **website** / "website address" | `*.example.com` = "all of example.com" |
| allowlist / denylist | **Allowed websites** / **Never allow** | Blocked always wins |
| destructive-action gate | **risky-button check** ("asks before Delete, Pay, Send money") | |
| ask once per site + action | **Ask once per site and kind of action** | |
| bypass | **Never ask** | |
| sensitive-label patterns | **Words that count as risky** | |
| site plugin | **site plugin** (keep) with subtitle "teaches agents one website" | |
| revision | **version** | |
| stacked revisions | **N changes sent together** | |
| digest / sha256 | **fingerprint** (Details only) | |
| descriptor / element / signals | **control** / "how it finds the control" | |
| anchor (test id) | **found by a hidden website id** → shown as "weaker clue" | |
| structural evidence | **found by position** | "the only text box inside Composer area" |
| verb | **action** | |
| sensitive verb | **sends or changes things** | pill: *Sends* |
| scope (siteScope) | **Where it works** | |
| nonce / review expiry | **"This review is valid for another 0:52"** | never show "nonce" |
| proposal / provenance | **suggested by** Claude Code, with its reason | |
| needs_review | **Changed. Needs your OK again** | |
| drift / SITE_ELEMENT_DRIFT | **the website changed and the plugin couldn't find a control** | agent was stopped, nothing was clicked |
| supersede / superseded | **replaced by a newer draft** | |
| dry run | **test run (checks only the first conditions)** | |
| native tool / WebMCP | **tool built into the website** | |
| fingerprint (native) | **version of the tool** (Details) | |
| consequentialHint | **"The website says this changes things"** | |
| cross-origin tool | **comes from a different site than the page you're on** | |
| JavaScript execution / evaluate_script | **run their own code on pages** | |
| upload_file | **upload files from your computer** | |
| tab lease TTL, binding | hide | |
| recording / teach mode | **teach by recording** | |
| flow / automation | **workflow** | |
| reconcile / needs_agent | **Needs a person to check** / **Needs the agent** | |
| telemetry | **usage estimates** | |
| loopback | **this computer** | |

Rendering rule (unchanged security property): page-, agent- and site-supplied strings (plugin titles, reasons, tab titles, tool names/descriptions, origins) are always inserted with `textContent`. Plain-language templates are static strings with those values appended as text nodes; never `innerHTML`.

---

## 4. Visual design system

Calm, trustworthy, low-chrome. Teal stays the brand/primary hue (continuity with the current icon and spectrum), but the five-color "spectrum" strip is dropped (decorative, adds noise). Everything is built from tokens defined once in a shared stylesheet.

### 4.1 Color tokens (WCAG AA verified, ratios computed)

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | `#f5f7f6` | `#121817` | page |
| `--surface` | `#ffffff` | `#1b2321` | cards, inputs |
| `--sunk` | `#eef2f1` | `#232d2b` | wells, neutral pills |
| `--line` / `--line-strong` | `#d6dedb` / `#b5c2be` | `#34413e` / `#4d5e5a` | borders (strong = input borders, 3:1 target) |
| `--ink` | `#1a2321` | `#eef3f1` | headings, key text (16.1 / 14.3 on surface) |
| `--body` | `#3b4745` | `#cbd5d2` | body (9.7 / 10.7) |
| `--muted` | `#56635f` | `#9eaca8` | secondary (6.3 / 6.8 on surface) |
| `--accent` / `-hover` / `-wash` | `#1d6a62` / `#175650` / `#e3f1ee` | `#74c7bc` / `#93d8cf` / `#1f3a36` | primary, links, focus (6.4 / 8.1) |
| `--on-accent` | `#ffffff` | `#0b1f1c` | text on accent (6.4 / 8.7) |
| `--ok` / `-wash` | `#1a6b45` / `#e3f4ea` | `#74d19f` / `#1d3a2a` | connected, on (5.7 / 6.7 on wash) |
| `--warn` / `-wash` / `-line` | `#7a4a00` / `#fcf0d9` / `#d9a24a` | `#f2bd62` / `#3d2f14` / `#8a6a2c` | needs attention (6.6 / 7.6) |
| `--danger` / `-wash` / `-line` | `#a8231b` / `#fcebe9` / `#e0a09b` | `#ff9f96` / `#4a2522` / `#8a4a45` | irreversible/sends (6.2 / 6.8; white on danger 7.2) |
| `--info` / `-wash` | `#255a9c` / `#e6eefa` | `#8dbbf2` / `#1f324d` | neutral notices (6.0 / 6.5) |

Color is never the only signal: every status pill and callout carries an icon and a word (*Connected*, *Paused*, *Sends*, *Weaker clue*, *Needs you*).

### 4.2 Type, spacing, shape
- Font: `system-ui` stack (no web fonts); monospace only for fingerprints, addresses, patterns.
- Scale: 12 (labels, pills; minimum), 13 (secondary/hints), 14 (body, inputs, buttons), 16 (section/card titles), 20 (page/screen headline). Weights 400/600/650. Line-height 1.5 body, 1.25 headings. No text below 12px.
- Spacing 4/8/12/16/24/32. Radius 6 (controls), 10 (cards), 14 (dialogs), full (pills).
- Minimum hit target 40px (32px for dense secondary "sm" buttons inside rows, with 8px gaps).
- Layout: single column, fluid 320-500px, rows use `flex-wrap`; no fixed widths except the 360px popup. Options is 980px max with a 200px rail that collapses to a wrapped nav below 760px.

### 4.3 Components
- **Status pill:** icon + short word. Variants ok / warn / danger / info / neutral. Example: `✓ Connected`, `⏸ Paused`, `✕ Not connected`.
- **Card:** surface + 1px line + 10px radius. `attn` adds a 4px warm left bar; `alert` a 4px red bar (plus an icon and a headline, so the bar is decorative reinforcement).
- **Buttons by risk:** *primary* (solid teal: the one recommended action per view); *neutral* (outline: safe/reversible); *caution* (amber wash + amber text: reversible but impactful, e.g. Pause all); *danger-quiet* (red outline: destructive entry point, e.g. Disconnect agent, Reject); *danger* (solid red: only inside a confirmation dialog, executes the destructive action); *ghost* (links/tertiary). Destructive buttons name the effect ("Reject all 3", "Disconnect"), never "OK/Cancel". The safe choice in a dialog is on the left and also named ("Keep it connected").
- **Toggle:** the native `<input type="checkbox">` inside a `<label class="switch">` (44x26 track, 17px thumb, label + description both inside the label so the whole row is the target). On state shows teal track and a moved thumb; add a visible "On/Off" text only where state is ambiguous.
- **Choice cards (radio):** a labeled `<input type="radio">` per card; the checked card gets a 1.5px accent border and wash; the risky choice turns red when checked and always shows its icon (triangle) and the word of the risk.
- **Lists:** `ul.list` rows with avatar/icon, title, one-line subtitle, trailing pill or small button. Chips (website name + remove button with `aria-label="Remove github.com"`).
- **Callouts:** info, ok, warn, danger. Each has icon + bold lead sentence + one explanation sentence.
- **Empty states:** icon, a one-line title, one sentence on what will appear and what to do, optionally one button.
- **Disclosure ("Details"):** native `<details>`; technical facts in a two-column `dl`. Never required to make a decision, always available to verify one.
- **Confirmation dialog:** native `<dialog>` + `showModal()`; title is a question naming the object ("Disconnect Claude Code?"), body says what happens, whether it can be undone, and what stays unaffected; two buttons side by side, safe left. Focus starts on the safe button. Esc closes = safe choice. For the highest-risk step (turn off the risky-button check) additionally require a typed phrase.
- **Sticky footer bar:** approvals and settings keep their actions visible without scrolling.
- **Toasts/results:** `role="status"` region at the *top* of the content area (replaces the bottom `<p>` notices), auto-dismiss only for success; errors persist until dismissed.

### 4.4 Icons
Inline SVG via an in-page `<symbol>` sprite (single `<svg>` block in each HTML, `<use href="#i-shield">`). 24px viewBox, 1.8px stroke, `currentColor`, round caps/joins, `aria-hidden="true"`, with meaning carried by adjacent text. ~28 icons are defined in the mockups (shield, check, alert, stop, pause, play, puzzle, bot, globe, code, upload, gear, clock, x, info, lock, tab, rec, flow, home, folder, plug, send, eye, sliders, plus, link). No icon fonts, no image files, no external requests. `<use href="#id">` is same-document and CSP-safe.

### 4.5 Motion
- Only functional: 150ms for toggle thumb and disclosure chevron; no page transitions; at most one subtle 2.4s "breathing" opacity on the Connected dot (optional).
- No auto-advancing UI, no motion on risk elements.
- Everything respects `prefers-reduced-motion: reduce` (all transitions/animations off). Countdowns update text, not animated bars.

### 4.6 Accessibility rules
- AA contrast for text (4.5:1) and for UI boundaries (inputs use `--line-strong`; focus ring is a 3px accent outline with 2px offset).
- Every input has a `<label for>` (or `aria-label` for add-row inputs); no placeholder-only labels.
- Side-panel tabs: `<nav>` with links/buttons and `aria-current="page"`; the pending count has an accessible name ("1 waiting").
- On opening a review or dialog, move focus to its heading (or the safe button); announce changes with a single `role="status"` live region; expiry countdown announced at 30s and 10s, not every second.
- Respect light/dark via `prefers-color-scheme` (as today); extension pages don't need a manual toggle (mockups include one only for review).
- Page text never relies on hover; tooltips only repeat information available inline.

---

## 5. Key flows

### 5.1 First run
1. User installs the extension and clicks the toolbar icon. Popup says **Not connected** with a callout: "Start your agent app, then press Try again. First time? Run setup." The toolbar badge shows a dot (not just text).
2. "Run setup" opens the side panel on **Let's get you set up** (3 steps; the current step is highlighted).
3. **Connect:** paste the pairing code (field labeled "Pairing code"; hint explains where to find it). Address stays default; "Using a different address" is a disclosure with a loopback warning. On Connect: spinner text "Checking...", then success callout, or an error that says what to do ("That code didn't match. Copy it again from your agent app.").
4. **Choose where agents can work:** default selection is **Only these websites**; the user adds one or more sites (with suggestion chips for sites currently open in tabs, read via the existing `tabs` permission). "Skip for now" leaves the list empty, which in the new model means no sites allowed (agents are told to ask), never "everything".
5. **Try it:** shows a sample sentence to say to the agent, and a live "waiting for your agent..." line that becomes "Claude Code connected" when a session appears. Setup ends; Home appears.

### 5.2 Approving a site plugin (stacked changes)
Mockup: [`sidepanel-plugin-review.html`](mockups/sidepanel-plugin-review.html).
1. A badge appears on the **Reviews** tab and Home shows "Needs you: Intercom: internal notes".
2. Opening it (a trusted click, activation snapshotted as today) shows, top to bottom: plugin name + pills (*Site plugin*, *Update · 3 changes*); who proposed it and why (agent-supplied text, `textContent`); **What this will let agents do** as numbered plain steps; **Where it works**; the **Weaker clue** callout; the change list; Technical details; acknowledgement checkbox; consent sentence; sticky footer.
3. The risky step is rendered as a red-washed step with a send icon, the word "Sends", and a sentence of consequence ("saves the note where your whole team can read it"). Source: verb `sensitive: true` and steps that click a control whose label matches the send/submit patterns, plus plugin-declared sensitivity.
4. Weaker evidence (`pluginEvidenceText` output) becomes the amber callout: "found by position" / "found by a hidden website id". Weakened signals or scope changes from `pluginReviewDiff` use the same block, listed first.
5. Stacked drafts are explained once: "3 changes sent together. Approving applies all three; rejecting discards all three."
6. If any warning block is present, the acknowledgement checkbox must be ticked before **Approve** enables (UX friction only; the real gate remains the trusted-click + nonce + digest check). The primary label states the effect: "Approve and allow sending".
7. The footer shows "This review is valid for another 0:52" (from `review.expiresAt`). At expiry the Approve button disables and the footer offers **Reopen review** (re-runs `pluginReview` with the same trusted click) instead of a dead message.
8. **Reject all 3** opens a dialog (what stays active, that the agent can propose again).
9. Result: a success callout at the top ("Approved. Agents can now add notes on app.intercom.com.") and the list refreshes automatically (no "Refresh to see...").

### 5.3 Reviewing an agent session and releasing/ending it
Mockup: [`sidepanel-sessions.html`](mockups/sidepanel-sessions.html).
1. **Agents** tab lists cards. A card states state in words + pill: *Working*, *Needs you*, *Can rejoin for 4:32*, and lists "Holding 2 tabs" by title and website.
2. **Take back** on a tab → `release_tab`; **Take back both tabs** → `release_tabs`. Result toast: "Took back 2 tabs. The agent is still connected."
3. **Disconnect agent** (`end`) opens the dialog: names the agent and number of tabs; states it cannot rejoin and may leave an action half done; safe button first.
4. For disconnected agents the primary action is **Take back tab now**; **End for good** is secondary/dangerous.
5. Empty state explains what an agent is and links to connection help.
6. Auto-refresh every few seconds while the tab is visible (replaces refresh-on-click); keep the manual Refresh in the header overflow.

### 5.4 Changing website access
Mockup: [`options.html`](mockups/options.html) (Website access).
1. Settings > Website access shows two choice cards: **Only these websites** (recommended, default) and **Allow all websites** (red when selected).
2. "Only these": chips under **Allowed websites** with remove buttons and an Add row; a hint explains `*.` for sub-sites. **Never allow** below, with "always wins, even with Allow all".
3. Choosing **Allow all websites** opens a dialog: what agents could reach, the Blocked-list reassurance with its count, buttons "Keep 'Only these websites'" and "Allow all websites". Selecting it does not save until the user confirms and presses Save.
4. Inputs are validated with the same normalizer (`normalizeSitePattern` / `normalizedSiteList`); invalid entries show an inline message under the field (not an alert), e.g. "That doesn't look like a website. Try github.com".
5. Agents stopped by this list produce a Home "Needs you"/activity line: "Claude Code was blocked from mybank.com (on your Never allow list)", with a link to change it.

### 5.5 Enabling JavaScript for specific sites
1. Settings > Extra permissions, switch "Let agents run their own code on pages" (off). The description is two sentences: what it exposes and that sites can be chosen.
2. Turning it on opens a dialog (static copy shown in the mockup) with *Leave it off* / *Choose sites and turn on*; confirming reveals and focuses the "Only on these sites" field and stays unsaved until Save.
3. If the sites field is left empty, a warning callout appears: "No sites chosen: this applies to every site agents may use."
4. The same pattern applies to uploads: switching on with no folder shows "Add a folder first" and keeps the switch off.

### 5.6 Handling a blocked or paused agent
1. **Blocked by the risky-button check** (`SENSITIVE_ACTION_REQUIRES_CONFIRMATION`): Home and Agents show a red card "Claude Code is stopped, waiting for you: tried to click 'Delete contact' on app.hubspot.com". **Show me the button** focuses that tab and scrolls to the highlighted control. Approval still happens only on that highlighted on-page control (existing mechanism); the card says so, so users are not looking for an Approve button in the panel.
2. **Paused by user:** the popup/Home show *Paused* in amber with "Let agents continue". The reason is stated: "They can still look at pages but cannot click, type or navigate."
3. **Plugin stopped (site changed):** card "Intercom plugin stopped: the website changed and it couldn't find the message box. Nothing was clicked." Actions: *Ask the agent to fix it* (copyable text) and *Turn plugin off*.
4. **Disconnected:** "Cursor lost its connection. It can rejoin for 4:32."
5. **Not connected:** popup/Home say "BrowserCTRL can't reach your agent app" with Try again and a link to help.

---

## 6. Implementation plan

Constraints held across all phases (verified against the current code):
- **Approvals only from a real user click in the extension UI.** Keep `pluginActivation(event)` (snapshot `event.isTrusted && navigator.userActivation.isActive` synchronously inside the click handler) for every `SITE_PLUGIN_ADMIN`, `SITE_PLUGIN_PICK` and `SESSION_ADMIN` request. New buttons (Approve, Reject, Take back, Disconnect, Reopen review, dialog confirm buttons) must call it from the click handler itself, not after an `await`, a timer, or a `dialog` `close` event. Dialog "confirm" buttons are normal click handlers, so this works, but implement a test for it.
- **Nonce/digest/expiry unchanged.** UI only adds a countdown derived from `review.expiresAt`; the broker and `background.js` remain the sole authority.
- **No acknowledgement checkbox is a security control.** It is UX friction; the trusted-click, nonce, digest and gesture checks still decide.
- **`textContent`-only for anything page-, agent- or site-supplied** (plugin titles/reasons, element descriptions, tab titles, origins, tool names/descriptions, schema JSON). Keep the `node(tag, text, className)` helper as the only way to create text; add `icon(name)` that creates SVG via `createElementNS` and a fixed whitelist of symbol ids (never a value from data).
- **CSP:** `manifest.json` has no `content_security_policy` key, so Manifest V3 defaults apply: `script-src 'self'; object-src 'self'`. Therefore: no inline `<script>`, no inline event handler attributes (`onclick=`), no `eval`. All behavior lives in external `.js` files (already the case); the mockups use one inline script for the preview toggle, which must not be carried into the extension. Inline `<style>` is currently used by popup/options and is permitted for extension pages, but move to external CSS for consistency. `<dialog>`, `<details>`, `:has()` and `color-mix` need no CSP exceptions. SVG sprite is inline markup in the HTML, not an external resource.
- **No new remote resources:** no web fonts, CDNs, images from the network; icons are inline.
- **Cross-browser:** Firefox (`sidebar_action`) and Safari builds reuse these pages (`tools/build-extension-targets.mjs`); avoid features absent in Firefox 140 / Safari 16.4. `:has()` landed in Safari 15.4 and Firefox 121 so it is fine; `<dialog>` is fine in all three; `color-mix` is Safari 16.2+, fine.

### Phase 0: Foundation (no behavior change)
- New `extension/ui/tokens.css` (tokens + components from section 4), `extension/ui/ui.js` (shared `node()`, `icon()`, `pill()`, `confirmDialog()`, `liveRegion()`), and a shared sprite snippet. Link from `popup.html`, `sidepanel.html`, `options.html`; delete per-page duplicated CSS and `sidepanel.css`'s ad-hoc rules when each page migrates.
- Ensure new files ship: `tools/build-extension-targets.mjs` / `verify-extension-manifest.mjs` list pages, check they copy the whole `extension/` directory (they reference pages by name only), and the Safari project resource list in `safari-extension/` / `mac-app/` includes the new folder.
- Contrast and focus audit of tokens (script in `tools/`), keep a visual check page that is these mockups.

### Phase 1: Side panel shell + Reviews (highest value)
- `sidepanel.html`: replace the five-button `<nav>` with the four-tab nav (`Home | Reviews | Agents | Workflows`), `aria-current`, count badge; add a top `role="status"` region; remove the `#controls` iframe and "Bridge & recording" tab.
- `sidepanel.js`: generalize the three copies of the `for(const name of ['workflows','controls','plugins','sessions'])` show/hide loops into one `showTab(name)`; keep the click handlers that call `pluginRefresh(pluginActivation(event))` and `refreshSessions(pluginActivation(event))` so the activation rule is unchanged. Default landing becomes Home; poll pending count (`list_pending`) on the existing 2s `poll()` only for the badge, using the existing authenticated path (check `SITE_PLUGIN_ADMIN` list is allowed without a gesture; if it needs one, count from the broker state message already in `BROWSERCTRL_GET_STATE` instead; **risk R2**).
- `pluginRenderPending` → card list (name, "N changes", pills *Sends* / *weaker clue* computed from the tip definition fetched at review time).
- `pluginReview` → restructure rendering into sections: header, who/why (from `pluginHistoryRows`), "What this will let agents do" (new `pluginDescribeVerb(verb, elements)` that maps steps to sentences using `element.description`, `pluginStepNotes`, and verb `sensitive`), Where it works (from `siteScope`), Weaker clues (`pluginEvidenceText` + `pluginReviewDiff.weakened/scope.changed`), changes list (`pluginReviewDiff` summarized), `<details>` Technical (digest, version, JSON, before/after table, provenance, dry-run caveat, existing `pluginDetails`). Remove per-element `Pick` buttons from the review; they move to the advanced "Fix or add a control" disclosure (`pickNamedElement` unchanged).
- Footer: sticky; countdown from `review.expiresAt` replacing the `setTimeout`; "Reopen review"; acknowledgement checkbox gating Approve when warnings exist; Reject confirmation dialog; success message plus automatic `pluginRefresh` using the same activation.
- Native tools card: plain words for `needs_review` / cross-origin / `consequentialHint`; keep the schema diff behind Details.
- Tests: update `tools/sidepanel-self-test.mjs` (selectors `#start`, `#run-state`, `#notice` are workflow-tab ids; keep them), `extension/test/site-plugin-logic.mjs` and `webmcp-logic.mjs` (they import pure helpers; keep helper signatures and add tests for the new `pluginDescribeVerb`).

### Phase 2: Agents tab and Home
- `renderSessions` → cards per section 5.3: map `session.state`/`inFlight`/`providerId` to pills; hide `providerId === 'real'`; Take back (`release_tab(s)`), Disconnect (`end`) via `confirmDialog`. Replace `sessionNotice` with the top live region. Add 3-5s refresh while visible.
- Home view (new section in `sidepanel.html`, new `renderHome()` in `sidepanel.js`): reads `BROWSERCTRL_GET_STATE` (already polled), sessions list, pending count, recent activity (needs an activity feed: **R3**, see below; v1 can ship without the timeline, with a "Recent activity" section hidden if the data source is absent).
- First-run flow gated by a `browserctrlOnboarding` flag in `chrome.storage.local`; pairing field reuses the exact validation/storage write that `options.js` performs for `browserctrlConnection`.

### Phase 3: Popup
- Rewrite `popup.html` markup and `render()` in `popup.js` to the three states; compute the headline from `connectionState`, `paused`, `broker.sessions.length` and pending reviews. Keep existing element ids that other code uses (`record`, `pause`, `reconnect`, `rec-*` behavior) or update `popup.js` fully since it is the only consumer (grep shows `popup.html` also hosted in the old iframe, which Phase 1 removes). Keep the `window.top !== window.self` hide logic until the iframe is gone.
- Move Teach-mode options to a recording sub-state, move telemetry display to Settings > Advanced, keep `Reconnect` as "Try again" in the Not connected state only.
- Keep the Chrome popup size bounds (max 800x600): target 360 x ~480.

### Phase 4: Options
- Restructure `options.html` into the six sections with the left rail; convert textareas to labeled fields; add chips UI for the site lists on top of the existing newline-text storage (serialize chips to the same newline text that `normalizedSiteList` and `save()` read, so storage format is unchanged).
- Website access section binds to the mode + Allowed + Blocked fields from the in-flight branch (coordinate; this design assumes `mode: all|only`, `allowed[]`, `blocked[]`, with blocked precedence enforced in `background.js`, not in the UI). Confirmation dialogs for allow-all, JavaScript, uploads; bypass keeps the typed phrase and its `syncBypassWarning` check (copy may change; the validation constant in `options.js` and any test must change together).
- Dirty tracking → sticky "Unsaved changes" bar; replace the fading "Saved" with a persistent live-region message; confirm "Reset".
- Storage section reuses `loadStorage`/`save-storage` and flow admin functions unchanged; only markup and labels change. `tools/storage-ui-self-test.mjs` selectors (`#storage-*`, `#save-storage`) are preserved.

### Phase 5: Workflows tab polish and cleanup
- Friendly state labels for `needs_agent`/`needs_review`/`blocked`; "Edit as text (advanced)" wrapper around the JSON textarea; remove obsolete CSS and the iframe; docs and screenshot refresh (`README.md`, `docs/site-plugins.md` wording "side panel").

### Risks and open questions
- **R1 Gesture rules in dialogs.** Moving Approve/Disconnect confirmation into a `<dialog>` must not break `userActivation.isActive` (1.5s freshness enforced in `background.js`). The dialog opens on click 1; the confirm is click 2, a fresh gesture, so this is fine, but a slow reader cannot be penalized: the 1.5s window applies per click, not per dialog. Test with the real background validator.
- **R2 Pending-count badge.** If listing pending plugins requires a gesture, a background poll can't call it; use broker state pushed via `BROWSERCTRL_GET_STATE` or have `background.js` expose a count (read-only, non-sensitive).
- **R3 Activity feed.** The Home timeline needs a bounded, redacted event log (agent name, action, website only). Must not store page text, typed text or secrets; may require a small `background.js` addition. Treat as optional in v1.
- **R4 Wording must not change meaning.** "Take back" (release) vs "Disconnect" (end) map 1:1 to `release_tab(s)`/`end`; the dialog copy must stay true ("cannot rejoin" is true because the resume token is invalidated).
- **R5 Auto-generated descriptions.** "What this will let agents do" is derived from untrusted plugin data. It must be built from static templates plus `textContent` values, must never claim a step is safe, and must fall back to the raw step list in Details when a step type is unknown. A plugin author could write misleading `description` strings; the summary shows the element's description *and* the technical role in Details, and `sensitive`/send detection must use verb flags and structural facts, not description text.
- **R6 Acknowledgement fatigue.** Only show the checkbox when warnings exist, otherwise it becomes noise.
- **R7 Test churn.** Side panel self-test and unit tests reference ids/text. Keep ids where cheap, update tests in the same PR as each phase.
- **R8 Two branches touching `options.*`.** Website access is in flight elsewhere; land Phase 4 after it merges, or build the section against its merged markup.
- **R9 Popup size/performance.** Keep the popup free of heavy scripts; shared `ui.js` should be a few KB.
- **R10 Safari/Firefox rendering.** Verify `<dialog>`, sticky footers and the sidebar width (Firefox sidebar can be as narrow as ~200px, below the 320px target; test and allow single-line wrapping).

Suggested PR sequence: P0 (tokens, no visual change) → P1 (side panel shell + Reviews) → P2 (Agents/Home) → P3 (popup) → P4 (options, after Website access lands) → P5 (cleanup). Each is shippable on its own; P1 gives the largest safety/clarity gain.
