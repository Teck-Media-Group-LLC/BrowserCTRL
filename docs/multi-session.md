# BrowserCTRL — multi-session architecture

## Why a broker

v1 was a single Node process: it spoke MCP JSON-RPC over stdio to *one* client
*and* hosted the WebSocket bridge the browser extension connected to. That meant
exactly one MCP client could run at a time — the second client's MCP-server
process tried to bind `127.0.0.1:8081`, hit `EADDRINUSE`, and exited.

v2 splits the responsibilities:

```
┌──────────────────────┐         ┌────────────────────┐         ┌──────────────┐
│ Claude Code session  │  stdio  │  mcp-server (thin) │  ws/802 │              │
│ Cursor session       │ ─────▶  │  mcp-server (thin) │ ─────▶  │   broker     │
│ Continue session     │         │  mcp-server (thin) │         │              │
└──────────────────────┘         └────────────────────┘         │   1 process  │
                                                                │   per user   │
                                                                └──────┬───────┘
                                                                       │ ws/8081
                                                                       ▼
                                                                ┌──────────────┐
                                                                │  extension   │
                                                                └──────────────┘
```

The broker owns the extension WebSocket (default `127.0.0.1:8081`) and a
separate client WebSocket (default `127.0.0.1:8082`). Each MCP-server thin
client connects to the client endpoint, authenticates, and is given a session
id. The broker routes commands to the (single) browser extension and routes
results back to the right session.

## Auto-spawn and discovery

You almost never start the broker manually. The mcp-server thin client does it:

1. On startup it reads `$BROWSERCTRL_HOME/broker.json` (default
   `~/.browserctrl/broker.json`, mode `0600`).
2. If the file is missing, malformed, or names a dead pid, the thin client
   spawns `broker/index.js` as a detached process, polls for the handshake
   file, and then connects.
3. If the handshake is valid, it connects directly.

The handshake file holds:

```json
{
  "version": 1,
  "pid": 12345,
  "startedAt": 1781849488108,
  "extensionEndpoint": "ws://127.0.0.1:8081",
  "clientEndpoint": "ws://127.0.0.1:8082",
  "token": "<64 hex chars>",
  "portConfig": { "...": "..." }
}
```

The token is a 256-bit random secret generated when the broker starts. Every
client must present it in its `HELLO` frame; the broker rejects bad tokens. The
file is `chmod 0600` and the directory is `chmod 0700`, so only the running
user can read it. **The trust boundary is "same Unix user".**

`broker.lock` lives next to `broker.json`; it's an `O_CREAT|O_EXCL` lockfile
that prevents two brokers from racing to bind the same ports. If a thin client
finds a stale lock + dead pid, it sweeps both and lets a new broker take over.

## Tab leases — keeping two agents off the same tab

Every command targets a tab. The broker tracks "leases" — a tab id can be
leased to at most one session at a time.

Three ways a tab gets leased:

1. **Implicit, on active-tab.** If a session calls a tool with no `tabId`,
   the extension resolves the active tab and returns the resolved id in
   `_pageContext.tabId`. The broker observes that id and lazily binds the
   session to it. Subsequent active-tab calls from the same session keep
   targeting the bound tab even if the user switches focus.

2. **Explicit tabId on a command.** If this lane already holds the tab, the
   command runs there and the lane's default tab stays unchanged. If another
   lane of this session holds it, the broker returns `LANE_TAB_MISMATCH` and
   does not include that tab's title, URL, or origin. If another session holds
   it, the broker returns `TAB_LEASED_TO_OTHER_SESSION`. If nobody holds it and
   this lane already has a default, the broker returns `SESSION_TAB_MISMATCH`
   (call `lease_tab` to adopt it). If this lane has no default, the broker
   leases the tab and that lease becomes the default.

3. **Explicit, via `lease_tab` or `use_tab`.** `lease_tab` claims the tab for
   one lane and makes it that lane's default. `use_tab` only retargets the
   default onto a tab the lane already holds. A lease lasts until `release_tab`,
   the session ends, the user drags the tab out of its agent group, or the TTL
   (default 5 minutes) expires. Detach preserves ownership, including each
   lane's default, through the resume window.

Leases auto-refresh on every command that targets the leased tab. They also
auto-release when:

- The session sends a clean BYE, or its detached resume window expires.
- The lease TTL expires while attached (outstanding execution still drains).
- The extension reports `TARGET_TAB_NOT_FOUND` for the session's bound tab
  (i.e. the tab was closed in the browser).

## Agent lanes (2.56.0)

One Claude Code (or Cursor) session opens one BrowserCTRL MCP connection, so
every subagent shares one `sessionId`. Leases isolate sessions, not agents.
Lanes are sub-scopes inside that session.

- The lane name is an optional argument on every tab-targeted tool, on
  `lease_tab`, `release_tab`, and `use_tab`. It is 1–64 characters matching
  `[A-Za-z0-9 _.-]`. Omitted or empty is the **default lane** (what a
  single-agent client already had). Names are not trimmed.
- Each lane has its own set of leased tabs and its own default tab.
- A tab created with `lane` belongs to that lane. `create_tab` makes the new
  tab that lane's default. The previous tab stays leased.
- `lease_tab` and `use_tab` are the only ordinary ways to move a lane's
  default. An explicit `tabId` on `navigate`, `press_key`, `evaluate_script`,
  and the rest does not.
- A call with `lane` and no `tabId` uses that lane's default tab.
- A call with no `lane` uses the default lane.

### When a lane has a default tab

The default is the last tab that lane **created**, or the last tab it
**explicitly bound** with `lease_tab` or `use_tab`.

It is cleared when that tab is released, closed, lease-expired, reported
missing, or returned by the user (dragged out of the agent tab group). The
broker does not promote another held tab into the default.

If there is no default and the lane holds exactly one tab, an untargeted call
uses that tab and still does not crown it. If there is no default and the lane
holds more than one tab, the call fails with `TAB_AMBIGUOUS`.

### No silent guessing

`TAB_AMBIGUOUS` also fires for an untargeted call on the **default lane** when
the session holds tabs in two or more lanes, even if the default lane still
has a default. That is the failure that used to send one subagent's untargeted
call onto the other subagent's tab.

An untargeted call on a lane that holds nothing, while any other lane of the
same session holds a tab, is also `TAB_AMBIGUOUS`. It does not fall through to
the foreground tab.

The error lists only the caller lane's own tabs: `tabId`, `origin`, and a
short `title`. It tells the agent to pass `tabId` or `lane`. A session with
no leased tabs at all still uses today's active-tab fallback, including the
existing `EXPLICIT_TAB_REQUIRED` guard when another session is attached.

`list_lanes` and the caller's own `get_bridge_status` session show each lane,
its default tab id, and its tabs. The default lane's name in that list is `""`.
Other sessions stay redacted the same way as 2.55.1: no label, purpose, client
info, config, or lane page content.

Every tab-targeted result's `_pageContext` includes `tabId` and `lane` (empty
string for the default lane).

Headless providers use the same lane rules. They do not create Chrome tab groups.

### Tab groups

When the session's `tabGroups` config is on and the human has granted the
optional `tabGroups` permission, each **(session, lane, window)** gets one
Chrome or Edge tab group:

- The title is `BrowserCTRL · ` plus the lane name, or the session label when
  the tab is in the default lane.
- The color is stable for that session and lane.
- The group is created on the lane's first grouped tab. Later tabs that lane
  leases join it. Released tabs leave it. An empty group is removed.
- Tabs with no lease, pinned tabs, recording-scope tabs, and tabs already in a
  group are never moved.
- If the user drags a tab out of the group, BrowserCTRL does not put it back.
  The extension tells the broker, which releases that lease with the reason
  `user moved tab out of the agent group`.
- If the permission is missing or denied, or the browser has no tab-group API,
  grouping is skipped and badges stay. Commands still run.

## Session resilience

Unexpected client socket closure, stale heartbeat (45 seconds), and idle
retirement detach a session instead of destroying it. The broker retains its
provider binding, configuration, tab binding, leases, headless context, and
opaque handles for five minutes. Detached ownership remains exclusive,
including leases whose original TTL would expire during that window. A clean
BYE removes immediately. The extension side panel can list every session,
including a detached one and when its resume window ends, and can release that
session's leases or end it. Those `SESSION_ADMIN` operations are accepted only
from the current authenticated real extension socket. The extension forwards
them only from the side panel or options page during a fresh user gesture. MCP
clients and headless providers receive `FORBIDDEN`. Agents can still release
only their own leases with `release_tab`. Ending a session drops its leases,
tells a connected client `SESSION_ENDED` with `reason: "ended_by_user"`, and
invalidates the resume token. A later resume with that token fails with
`SESSION_ENDED_BY_USER`, and the MCP client starts a fresh session. The next
tool result says the user ended the session and its leases are gone.
`list_sessions` stays the agent view of other sessions. It cannot release or
end them. Grace expiry uses the normal teardown path, including
real-tab execution draining, emulation cleanup, and headless SESSION_CLOSE.

WELCOME supplies a private 32-byte hex resume token. The client keeps it only
in memory and sends resumeSessionId/resumeToken in reconnect HELLO. Successful
resume returns the same sessionId and resumed:true. Failed resume creates a
fresh session with resumed:false and resumeFailure.reason. The next MCP tool
result includes a one-time sessionReset notice explaining that prior bindings
and handles are gone. Internal discovery/status polling does not consume it.
Tokens are omitted from status, cached public welcomes, logs, and tool results.
Broker restarts and MCP process restarts cannot preserve the old session.

RESULT/ERROR frames completed during detach are queued in completion order by the
client requestId. The per-session outbox holds at most 128 entries and 8 MiB of
UTF-8 JSON; overflow drops oldest entries and increments a visible counter.
WELCOME precedes replay. The client keeps sent requests alive until their
original deadlines and does not replay commands with ambiguous delivery.
Requests issued during reconnection wait within their own deadlines. Expiry
without reconnect reports BROKER_DISCONNECTED; a healthy connection with no
result reports BROKER_TIMEOUT. Loss of the old session reports
BROKER_SESSION_RESET for its outstanding requests.

Reconnect attempts continue until the MCP process closes, with exponential
backoff and 50–100% jitter over a 250 ms base, capped at 10 seconds. Successful
resume restarts the 15-second keepalive. Obsolete sockets cannot change client
state. A broker sweep gap longer than three two-second intervals refreshes
session and connected-provider heartbeats and skips heartbeat eviction for that
tick, allowing recovery after sleep or event-loop suspension.

Command admission waits up to ten seconds for the same provider when it was
healthy in the preceding 60 seconds; it never chooses another provider. The
wait is bounded by a supplied command timeout and cancels on session removal.
A headless provider generation/context loss still requires explicit recovery;
client session resume does not recreate lost browser contexts.

Unbound sessions retire after ten minutes of inactivity; sessions with a bound
tab or headless context use 60 minutes. Pending work, configuration, sequences,
and live leases prevent idle retirement. Idle closure (4008) is resumable.
Heartbeats and status polling do not count as useful activity.

Broker JSON accepts sessionResumeGraceMs (default 300000), overridden by
BROWSERCTRL_SESSION_RESUME_GRACE_MS and clamped to 30000–1800000 ms.
sessionIdleBoundTimeoutMs / BROWSERCTRL_SESSION_IDLE_BOUND_TIMEOUT_MS sets the
bound-session idle limit (default 3600000 ms). Session summaries in
get_bridge_status/list_sessions expose state (attached/detached), detachedAt,
resumeDeadline, and outbox entries/bytes/dropped. Client get_bridge_status also
exposes reconnects (successful reconnect count), lastResumeAt, and
lastResumeResult (resumed plus any failure reason).

## MCP tools added for multi-session

- `lease_tab(tabId, ttlMs?, lane?)` — claim a tab for this session and make it
  that lane's default.
- `use_tab(tabId, lane?)` — point a lane's default at a tab that lane already holds.
- `release_tab(tabId?, lane?)` — drop a lease. With no tabId, releases that lane's default tab.
- `list_lanes()` — this session's lanes, their tabs, and which tab is the default.
- `list_sessions()` — see every other MCP session attached to the broker and
  every active lease. Useful when an agent gets `TAB_LEASED_TO_OTHER_SESSION`
  and you want to know who's holding the tab. It does not list other sessions' lane page content.
- `configure_session(label?, purpose?, agentId?, defaultLeaseTtlMs?, tabGroups?)` — make
  ownership legible to operators and peers, choose the default lease TTL, and
  optionally request Chrome tab grouping for this session's leased tabs.
  Grouping is off by default and requires a human popup permission gesture;
  setting `tabGroups` never opens a browser permission prompt.

When the optional permission is available, BrowserCTRL may group fresh,
unpinned, currently ungrouped leased tabs. The default lane keeps one group
per session and Chrome window, titled from the session label. A named lane
gets its own group in that window, titled from the lane name, with a color
stable for that lane. Human recording-scope tabs and tabs already in any group
are excluded. BrowserCTRL never moves tabs between windows or closes tabs for
this presentation. A tab the user drags out of an agent group is released, not
regrouped.

BrowserCTRL stores only the exact group ids and tabs it created or added in
browser-session storage. On lease release, session disconnect, or
`tabGroups: false`, it ungroups only those recorded members that are still in
that exact group; human-added members and tabs a human rearranged are left
alone. A browser restart clears that ownership record rather than adopting a
group by its label. If permission is unavailable or denied, per-tab **AG**
badges and ownership tooltips remain active. `list_tabs` reports each tab's
`windowId` and `groupId` for live inspection.

`get_bridge_status` now also returns `sessions[]` and `leases[]`, plus a
`session` block describing the *calling* session's bound tab.

## Wire protocol (broker ↔ MCP-server client)

JSON over WebSocket on `ws://127.0.0.1:8082` (configurable).

**Client → Broker:**

```json
{ "type": "HELLO",         "version": 1, "token": "...", "clientInfo": { "name": "...", "version": "..." }, "sessionConfig": { "label": "..." } }
{ "type": "COMMAND",       "requestId": "...", "action": "get_page_elements", "args": { "tabId": 42, "lane": "haiku" } }
{ "type": "LEASE_TAB",     "requestId": "...", "tabId": 42, "ttlMs": 300000, "lane": "haiku" }
{ "type": "USE_TAB",       "requestId": "...", "tabId": 42, "lane": "haiku" }
{ "type": "RELEASE_TAB",   "requestId": "...", "tabId": 42, "lane": "haiku" }
{ "type": "LIST_LANES",    "requestId": "..." }
{ "type": "STATUS_REQUEST","requestId": "..." }
{ "type": "LIST_SESSIONS", "requestId": "..." }
{ "type": "UPDATE_SESSION", "requestId": "...", "config": { "label": "research-agent", "agentId": "worker-2", "defaultLeaseTtlMs": 300000 } }
{ "type": "PING",          "ts": 1781849509240 }
{ "type": "BYE" }
```

**Broker → Client:**

```json
{ "type": "WELCOME",  "sessionId": "s-...", "broker": { "..." }, "extension": { "..." } }
{ "type": "AUTH_ERROR","code": "BAD_TOKEN", "message": "Invalid token." }
{ "type": "RESULT",    "requestId": "...", "payload": { "success": true, "_pageContext": { "tabId": 42, "..." }, "..." } }
{ "type": "ERROR",     "requestId": "...", "code": "...", "message": "..." }
{ "type": "STATUS",    "payload": { "..." } }
{ "type": "PONG",      "ts": 1781849509240 }
{ "type": "SESSION_TERMINATED", "reason": "..." }
```

`RESULT.payload` is the same JSON the browser extension produced — including
`_pageContext`, `success`, `code`, `error`, etc. The broker is a router; it
does not synthesize page content. (The MCP-server thin client is what wraps
page-sourced results in the "untrusted content" envelope before returning
them to the LLM — see `docs/security.md` C2.)

## Wire protocol (broker ↔ extension)

The extension speaks the
`CLIENT_HELLO` / `PING` / `PONG` / `STATUS` / `COMMAND` / `RESULT` /
`EXTENSION_STATUS` / `STATUS_REQUEST` protocol on the same default port
`127.0.0.1:8081`. The broker silently rewrites the `requestId` it sends down
to the extension so it can route the returned `RESULT` back to the right
session — sessions and the extension never see each other's request ids.

**COMMAND args envelope (v2.7.0):** the broker sends command args BOTH nested
under a dedicated `args` key and spread at top level, with the envelope
fields (`type`/`requestId`/`action`) written last so no arg can clobber
them. Extensions ≥2.7.0 read `data.args`; the top-level spread exists only
for older extensions and will be dropped in a future major. This replaced the
v1 flatten-and-delete shape, which silently ate args named like envelope
fields (found live: `start_recording`'s `name`). Never add an arg named
`type`, `requestId`, `action`, or `args` to any tool.

## Running the broker manually

Most users don't need to. To start one in the foreground for debugging:

```bash
./start.sh --foreground
# or:
node broker/index.js --foreground
```

To override ports:

```bash
node broker/index.js --extension-port 18081 --client-port 18082 --auto-fallback
```

To restart cleanly:

```bash
# find the broker pid
cat ~/.browserctrl/broker.json | grep '"pid"'
kill <pid>
# the next mcp-server invocation will respawn it
```

## What hasn't changed

- The browser extension. No new permissions, no protocol bump. The same
  `extension/` directory loads in Chromium, Firefox, and (wrapped) Safari.
- The MCP tool surface. Every v1 tool (`get_page_elements`, `click_element`,
  `type_text`, etc.) keeps the same name and schema. We added three new
  multi-session tools alongside.
- The quarantine envelope. Page-sourced tool results are still wrapped in the
  `==== BEGIN UNTRUSTED PAGE CONTENT ====` markers before the LLM sees them.
- The origin allowlist and destructive-action gate live in the extension and
  are unaffected.
