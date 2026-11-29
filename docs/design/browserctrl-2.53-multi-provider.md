# BrowserCTRL 2.53.0 design: multiple browsers, headless sessions, profiles


Recommend a provider registry with explicit session binding, provider-scoped ownership, and authenticated result routing. Keep `real` as the default. Add headless lifecycle configuration separately from ordinary session metadata.

Use genuine persistent browser contexts for named profiles, exclusively leased to one session. Use named storageState snapshots when concurrent sessions need copies of the same login state.

## 1. Current state

References below are repository-relative `file:line`. This was a read-only inspection; no files changed or tests ran.

| Area | Current behavior and single-provider assumptions |
|---|---|
| Provider connection | `BrokerState` has one socket, metadata object, status object, and heartbeat history. Attaching a newer socket replaces the previous connection. `broker/src/state.js:62`, `broker/src/state.js:94`. |
| Authentication and identity | Providers authenticate through `CLIENT_HELLO` using the extension pairing token. Missing provider metadata defaults to `webextension`. The authenticated socket becomes the singleton; subsequent messages are accepted only from that socket. `broker/src/extensionLink.js:164`, `broker/src/extensionLink.js:195`, `broker/src/extensionLink.js:218`. |
| Sessions | Each client session has an ID, socket, sanitized configuration, activity timestamps, and one bound tab. Configuration currently accepts descriptive metadata, lease TTL, and tab grouping—not browser selection. `broker/src/state.js:35`, `broker/src/state.js:155`. |
| Leases and tab IDs | Leases are keyed by bare integer tab ID. Explicit targeting leases or rejects the tab; subsequent commands use the binding. Active-tab fallback is blocked whenever another session or foreign lease exists, across the entire broker. `broker/src/state.js:258`, `broker/src/state.js:394`, `broker/src/clientLink.js:320`. |
| Command routing | Commands pass through action translation, recording checks, lease resolution, and a singleton reachability gate. They carry `args`, legacy flattened arguments, `brokerSession`, and `recordingIsolation`. Secret substitution happens immediately before sending to the singleton socket. `broker/src/clientLink.js:226`, `broker/src/clientLink.js:362`, `broker/src/clientLink.js:397`, `broker/src/extensionLink.js:54`. |
| Result routing | A random broker request ID maps to the originating session and its request ID. The active provider echoes that ID; results are masked and resolved. Pending records contain no provider identity. `broker/src/state.js:462`, `broker/src/extensionLink.js:258`. |
| Disconnects | Disconnecting the singleton fails **all** pending requests. Session removal retains draining leases until outstanding command deadlines, then fails that session’s requests. `broker/src/state.js:142`, `broker/src/state.js:190`. |
| Recording isolation | Snapshots derive from all leases and pending requests, including unresolved tab creation. Human recording reservations come from singleton extension status. `broker/src/state.js:594`, `broker/src/state.js:640`. |
| Emulation cleanup | Explicit lease release and client disconnect send tracked, best-effort `CLEAR_EMULATION` commands using singleton status and routing. Those cleanup commands have no `brokerSession`; today’s headless executor requires one. Lease expiry itself only deletes expired leases. `broker/src/clientLink.js:163`, `broker/src/clientLink.js:545`, `broker/src/clientLink.js:773`, `broker/src/state.js:384`, `headless-provider/src/executor.js:133`. |
| Status | Bridge status exposes one execution provider plus global sessions, leases, recording isolation, and emulations. Provider STATUS pushes and client broadcasts reuse this global picture. The sweeper watches only singleton extension state. `broker/src/state.js:676`, `broker/src/extensionLink.js:31`, `broker/src/clientLink.js:580`, `broker/src/clientLink.js:801`, `broker/index.js:159`. |
| Automations | Broker automations create independent sessions and bind bare tab IDs without provider selection. This is another implicit real/single-provider path. `broker/index.js:104`. |
| Headless runtime | One installed Chrome/Chromium process serves isolated contexts. Contexts disable downloads and block service workers. Tab IDs increment from 1; page resolution verifies session ownership. Broker STATUS session lists trigger context reconciliation. `headless-provider/index.js:71`, `headless-provider/src/contextManager.js:11`, `headless-provider/src/contextManager.js:27`, `headless-provider/src/contextManager.js:60`, `headless-provider/index.js:137`. |
| Discovery | Headless advertises an explicit tool allowlist. MCP filtering reads legacy `welcome.extension` metadata. **Correction to the supplied context:** `tools/list` also fetches fresh status on every call; filtering is not exclusively connect-time. MCP advertises no tool-list change capability. `headless-provider/index.js:17`, `mcp-server/src/providerTools.js:22`, `mcp-server/index.js:1742`, `mcp-server/index.js:2292`. |
| Session reconnect | `BrokerClient` remembers configuration for HELLO, but currently merges updates before the broker accepts them. Transactional browser configuration must correct that behavior. `mcp-server/src/brokerClient.js:180`, `mcp-server/src/brokerClient.js:364`. |

The table covers the singleton assumptions in broker state, transport, command admission, cleanup, status, automation wiring, headless reconciliation, and MCP discovery.

## 2. Multi-provider design

### State model

```ts
providers: Map<ProviderId, {
  id, type, executionMode,
  socket, connectionGeneration,
  meta, status, lastHeartbeatAt, disconnectedAt,
  capabilities, capabilityRevision,
  managedChildId?
}>

sessions: Map<SessionId, {
  ...existing,
  browserSelector: "real" | "headless" | ProviderId,
  providerId,
  bindingRevision,
  lifecycle: "ready" | "configuring" | "provider_lost",
  executionContextId?,
  contextConfig,             // sanitized public configuration
  privateContextConfig      // never included in summaries
}>

ownership: Map<ProviderId, {
  leases: Map<NativeTabId, Lease>,
  recordingEpoch,
  recordingRevision
}>

pendingRequests: Map<RequestId, {
  ...existing,
  providerId,
  connectionGeneration,
  bindingRevision,
  executionContextId?,
  intendedNativeTabId
}>
```

Keep singleton methods/properties as compatibility adapters to provider `real`, including the existing numeric `state.leases` view. New production routing must always pass an explicit provider. This preserves existing real-browser tests while avoiding a permanent second routing implementation.

### Registration and identity

Retain the existing endpoint, authentication gate, and message names.

Extend `CLIENT_HELLO.provider` with:

```json
{
  "protocolVersion": 2,
  "providerId": "headless-local",
  "providerType": "playwright",
  "executionMode": "headless",
  "features": {
    "sessionLifecycle": true,
    "sessionCapabilities": true
  },
  "engines": {
    "chromium": { "installed": true },
    "firefox": { "installed": false },
    "webkit": { "installed": true }
  }
}
```

Rules:

- Legacy webextension registration maps to reserved ID `real`; its replacement behavior remains unchanged.
- Explicit additional webextension IDs can be supported later without changing the registry.
- Playwright providers cannot claim `real`. Validate IDs with a restricted name grammar.
- A legacy headless provider receives an ID derived from its authenticated client ID. It remains usable for default ephemeral sessions; advanced configuration requires lifecycle support.
- Duplicate live Playwright IDs return `PROVIDER_ID_IN_USE`. Never silently evict another provider.
- Each accepted socket gets a broker-generated connection generation. Registration identity is immutable for that socket; re-HELLO may refresh capabilities only.
- Send an additive registration acknowledgement to v2 providers. Legacy providers continue receiving familiar STATUS messages.

The shared pairing token remains a same-account trust boundary, not isolation from malicious processes running as that account; that is already the documented model. `broker/src/handshake.js:4`.

### Session selection and switching

Extend `configure_session`:

```json
{
  "browser": "headless",
  "engine": "chromium",
  "profile": "stg-admin",
  "storageState": null,
  "proxy": {
    "server": "http://proxy.example:3128",
    "usernameSecret": "stg-proxy-user",
    "passwordSecret": "stg-proxy-password"
  },
  "resetContext": false
}
```

`profile` and `storageState` are mutually exclusive. Headless-only fields are rejected on `real`.

Selection rules:

1. New sessions default to `real`, even when only headless is online.
2. `headless` selects a healthy compatible provider deterministically: configured preferred provider, otherwise least assigned sessions, then ID.
3. An explicit ID selects exactly that provider.
4. Resolve once and pin. Never fail over an existing session’s commands automatically.

Browser, engine, profile, imported state, and proxy changes are transactional:

- Serialize configuration against command admission.
- Reject with `SESSION_BUSY` while commands or composite sequences are running.
- An existing headless context requires `resetContext:true` before replacement; this explicitly closes its pages.
- Prepare the target context, then release old ownership and commit the binding.
- Failed preparation preserves the old binding and configuration.
- Do not close real-browser tabs during switching.
- Successful responses include `providerId`, `bindingRevision`, effective capabilities, and invalidation of previous tab handles.
- `BrokerClient` caches only accepted configuration; nullable fields explicitly clear previous values.

A lost headless context requires explicit reset/reconfiguration. Reconnection must not silently pretend that a discarded context or login state survived.

### Wire changes and command routing

Preserve legacy command fields. Add broker-controlled fields after argument spreading:

```json
{
  "type": "COMMAND",
  "requestId": "r-...",
  "action": "CLICK",
  "args": { "tabId": 12 },
  "brokerSession": {
    "sessionId": "s-...",
    "providerId": "headless-local",
    "bindingRevision": 3,
    "executionContextId": "ctx-..."
  }
}
```

Add v2 control actions, using normal tracked COMMAND/RESULT exchange:

- `SESSION_OPEN`: immutable context configuration; returns context ID and effective capabilities.
- `SESSION_CLOSE`: idempotent context teardown.
- `EXPORT_STORAGE_STATE`: writes a named snapshot; returns metadata only.

For every command, resolve the session binding, enforce capabilities, translate tab handles, and capture provider/generation/binding on the pending record **before sending**. Revalidate after asynchronous work such as upload-path resolution.

For every RESULT, require the receiving socket’s provider and generation to match the pending record **before masking, resolving, leasing, or binding**. Ignore late, foreign, or duplicate results. Never trust a result-supplied provider ID.

### Tab IDs and ownership

Internal identity is `(providerId, nativeTabId)`. Headless tab lifetime additionally belongs to an execution context.

For MCP:

- Keep positive integer tab IDs for `real`, preserving current clients.
- Return opaque string tab handles for headless, mapped to provider, connection generation, context, and native ID.
- Extend tab-targeting schemas to integer-or-string; reject integers for headless sessions.
- Reject foreign or stale handles before any provider command.
- Rewrite known tab-bearing result fields, including `tabs[].id`, `tabs[].tabId`, `tabId`, `closedTabId`, and `_pageContext.tabId`. Do not recursively rewrite arbitrary page data.
- Provider wire messages continue using native integer IDs.

This prevents a saved headless tab `1` from accidentally targeting real tab `1` after switching.

Scope real-browser lease conflicts and active-tab fallback to the selected provider. Headless fallback is safe only within the provider’s verified session context. `lease_tab` must validate ownership, not merely reserve an arbitrary number.

### Status, recording, cleanup, and disconnects

**Status:** Generate recipient-specific projections:

- MCP status contains its binding and effective capabilities.
- Provider directory entries contain health and capability summaries, never other providers’ tabs, URLs, profile names, or proxy credentials.
- `list_sessions`, leases, and emulation details are restricted to the selected provider; headless tab details are further restricted to the requesting session.
- Provider STATUS contains only sessions and native-tab ownership assigned to that provider.
- Preserve legacy `extension` status for the real-provider projection.
- Broadcast on registration, capability changes, binding changes, and health transitions—not only aggregate online/offline changes.

**Recording:** Keep human teach-mode recording real-browser-only in 2.53. Scope recording epochs, revisions, reservations, pending creates, and ownership snapshots per webextension provider. Headless requests must neither suppress nor acquire ownership in a real recording.

**Cleanup:** Centralize lease release events covering explicit release, session close, TTL expiry, idle sweep, and switching. Route `CLEAR_EMULATION` using the old provider/generation/context captured on the released lease, never the session’s new binding. Supply session identity for headless cleanup. Preserve draining ownership while commands may still execute; teardown closes the entire headless context. Real extension auto-clear deadlines remain the disconnected fallback.

**Disconnect:** Fail only the disconnected provider generation’s pending requests. Mark its sessions unavailable; never route them elsewhere. Invalidate headless handles. Retain real draining leases conservatively until their deadlines. Heartbeat expiry triggers the same admission failure without affecting healthy providers.

Provider-side session reconciliation remains a safety net; explicit lifecycle messages become authoritative. Reconciliation and context creation must be serialized to avoid closing a just-created context using an older STATUS snapshot.

### MCP discovery and enforcement

Compute tools from:

```text
selected MCP tool profile
∩ (broker-local tools + selected provider’s effective session tools)
```

Always retain `configure_session`, `get_bridge_status`, and session controls.

- Update `providerTools.js` to prefer session capabilities, with legacy fallback.
- Advertise `tools.listChanged:true`; emit `notifications/tools/list_changed` after committed switches or capability changes.
- Refresh on each `tools/list`, as today.
- Enforce availability at broker dispatch too; filtering is not authorization.
- Keep lifecycle/configuration calls out of `run_sequence`; validate each sequence step against the pinned binding.
- Separate broker-local flow storage from execution capabilities. Hidden storage operations are not necessarily missing provider implementations.

## 3. Headless lifecycle and security

### Profiles: persistent contexts with exclusive ownership

Choose `launchPersistentContext` for `profile:"stg-admin"`:

```text
$BROWSERCTRL_HOME/profiles/stg-admin/
  profile.json
  user-data/
```

Bind the profile to its engine and launch family. Reject incompatible reuse with `PROFILE_ENGINE_MISMATCH`.

A persistent context owns its browser process; browsers do not support simultaneously launching the same user-data directory. [Playwright BrowserType](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context).

| Choice | Benefit | Cost |
|---|---|---|
| Persistent context—recommended for `profile` | Browser-managed persistence beyond exported login snapshots; no automatic snapshot writeback protocol | One process per active profile; larger disk footprint; exclusive use |
| storageState-backed contexts | Shared browser process; smaller files; concurrent independent copies | Snapshot coverage is limited; automatic writeback introduces lost-update conflicts |

Enforce `PROFILE_IN_USE` across **all** providers on the broker. Add an exclusive filesystem lock for accidental second-process access. Do not reclaim a lock until the owning browser process is proven stopped; provider socket loss alone is insufficient.

Two sessions needing the same login should import the same named snapshot into separate ephemeral contexts. These copies remain isolated locally, but may still act as the same server-side account.

Keep profiles until explicit operator deletion. Close idle browser processes without deleting profile data. Publish disk-use diagnostics and configurable creation limits; do not silently purge credentials.

### Named login-state export/import

Provide:

```text
export_storage_state { name, overwrite:false, includeIndexedDB:false }
configure_session { browser:"headless", storageState:"stg-admin-login" }
```

Store raw Playwright-compatible JSON at:

```text
$BROWSERCTRL_HOME/storage-states/<name>.json
```

Export current context state locally; return only name, size, timestamp, and included storage categories. Never return cookie values or JSON contents through MCP, broker status, or logs.

Import occurs only when creating a fresh context. Do not mutate a running session’s authentication state. Cookies and localStorage are included; IndexedDB is an explicit option. Do not promise sessionStorage persistence or a complete browser-profile clone. [StorageState API](https://playwright.dev/docs/api/class-browsercontext#browser-context-storage-state), [authentication limitations](https://playwright.dev/docs/auth).

**No real-browser export or import.** Reject before contacting the extension; add no cookies permission. The ADR remains operator-owned and explicitly objects to credential extraction, especially HttpOnly cookies. `docs/adr-storage-read.md:3`, `docs/adr-storage-read.md:39`, `docs/adr-storage-read.md:101`.

This is a narrowly scoped headless credential-persistence feature, not implementation of the ADR’s proposed real-browser storage reader.

Security requirements:

- Accept names only: for example `[a-z0-9][a-z0-9_-]{0,63}`. No arbitrary paths, separators, traversal, or symlinks.
- Use owner-only directories (`0700`), credential files (`0600`), and provider umask `077`; enforce equivalent owner-only ACLs on Windows.
- Validate existing directory ownership and permissions.
- Validate imported JSON structure, size, and supported fields before browser creation.
- Write via exclusive temporary files and atomic publication. Default no-overwrite must remain race-safe.
- Keep credentials out of command-line arguments and error payloads.
- Refuse uploads of BrowserCTRL credential stores, handshake/token files, and profile data.
- These files are plaintext credentials protected by filesystem access, not encryption.

### Proxy

Apply proxy configuration at context creation; persistent profiles receive it through persistent launch options. Playwright supports context-level proxy settings. [Browser.newContext](https://playwright.dev/docs/api/class-browser#browser-new-context).

Prefer secret references for username/password. Validate proxy protocol and address; disallow embedded URL credentials. Resolve secrets only on the private provider path and omit them from status.

Proxy changes require context reset. Proxy failure must not trigger a direct-connection retry. Document proxy configuration as browser traffic routing, not a complete network isolation guarantee.

### Engines

Maintain a lazy browser pool per launch specification for ephemeral contexts; persistent profiles own separate processes.

- Support `chromium`, `firefox`, and `webkit`.
- Default Chromium preserves installed Chrome discovery. Operator executable overrides remain operator configuration, never MCP paths.
- Explicit Firefox/WebKit use Playwright-managed builds; do not substitute system browsers or another engine.
- Report executable presence separately from successful launch health.
- Inspect the installed package’s `browserType.executablePath()` and executable accessibility; actual launch remains the final check for platform dependencies.
- Return `ENGINE_NOT_INSTALLED` or `ENGINE_LAUNCH_FAILED`, naming the engine and giving an installation/remediation hint.
- Never download browsers automatically.
- Derive session tools from engine and policy; Chromium-only PDF or CDP functionality must not be advertised for other engines.

Playwright browser binaries are version-coupled; installation instructions must use the provider’s installed Playwright version. [Playwright browsers](https://playwright.dev/docs/browsers).

### On-demand spawning

Choose broker startup configuration:

```json
{ "headless": { "autoStart": false } }
```

Allow `BROWSERCTRL_HEADLESS_AUTOSTART=1` as an environment override. It is operator-controlled startup policy, never writable through `configure_session`. JSON suits persistent services; the env override supports existing launcher deployments.

When no compatible provider exists:

1. Return `HEADLESS_NOT_CONNECTED` if disabled.
2. Otherwise enter one shared startup promise; simultaneous sessions must not spawn duplicate providers.
3. Spawn `process.execPath` with the repository’s fixed headless entry point, `shell:false`, the same resolved home and handshake, and a reserved managed provider ID.
4. Await authenticated registration and session preparation with bounded startup deadlines.
5. Return explicit missing-package, startup-timeout, or launch errors; preserve the old session binding.

Supervise only broker-owned children. Stop them on broker shutdown, close contexts first, and bound crash retries. Do not terminate manually started providers. Once a session is established, provider crashes require explicit recovery rather than automatic command replay.

## 4. Headless tool gaps and priority

The current allowlist is `headless-provider/index.js:17`; filtering is `mcp-server/src/providerTools.js:28`. The following MCP tools are absent from headless discovery:

| Group | Missing tools |
|---|---|
| Discovery/extraction | `scan_container_elements`, `scan_products`, `extract_page_facts`, `resolve_target`, `get_computed_style`, `diagnose_page`, `read_accessibility_tree`, `list_frames`, `inspect_layout` |
| Interaction/capture/waits | `drag_coordinates`, `capture_marked`, `capture_element`, `fill_form`, `highlight_element`, `wait_for_attribute`, `wait_for_value`, `wait_for_style_match`, `wait_for_count_stable`, `wait_for_idle` |
| Diagnostics/emulation | `read_console`, `read_network`, `record_network`, `set_viewport_emulation`, `clear_viewport_emulation`, `set_media_emulation`, `clear_media_emulation`, `set_environment_emulation`, `clear_environment_emulation`, `set_network_rules`, `clear_network_rules` |
| Files/script/dialogs | `upload_file`, `list_downloads`, `wait_for_download`, `save_pdf`, `evaluate_script`, `handle_dialog` |
| Recording/human/media | `start_recording`, `stop_recording`, `include_recording_tab`, `exclude_recording_tab`, `list_recordings`, `read_recording`, `read_recording_screenshot`, `delete_recording`, `recording_diagnostics`, `request_human_handoff`, `wait_for_user_action`, `media_control`, `detect_interruptions`, `handle_interruption`, `query_action` |
| Orchestration/broker-local | `run_sequence`, `list_secrets`, `list_flows`, `get_flow`, `save_flow`, `delete_flow`, `list_flow_revisions`, `restore_flow_revision`, `automation`, `export_automation`, `import_automation`, `manage_storage` |

Definitions: `mcp-server/index.js:216`, `:255`, `:696`, `:755`, `:916`, `:1144`, `:1215`, `:1298`, `:1344`, `:1413`, `:1490`, `:1554`. The last row includes broker/MCP implementations hidden by filtering; it must not be treated as entirely missing execution code.

Recommended order:

| Rank | Addition | Playwright implementation and security requirements |
|---|---|---|
| 1—ship | `fill_form` | Resolve targets with existing semantics; use `locator.fill`, `selectOption`, `setChecked`. Preserve sensitive-action checks, ambiguity errors, and partial-progress results; no implicit submit. [Locator API](https://playwright.dev/docs/api/class-locator) |
| 2—ship | `handle_dialog` | Register page dialog listeners at page creation; `accept`/`dismiss`, dismissal default. Report `DIALOG_OPEN` without waiting behind the blocked initiating command. Bound dialog lifetime; treat text as untrusted. [Page events](https://playwright.dev/docs/api/class-page#page-event-dialog) |
| 3—ship | `read_console`, `read_network` | Per-session bounded event buffers for console/pageerror and request/response/failure. Redact credentials and URL secrets; omit bodies by default. Separate `record_network`/HAR work. [Page API](https://playwright.dev/docs/api/class-page) |
| 4—next | `save_pdf` | Chromium `page.pdf`; preserve existing content-addressed evidence output and size cap. No arbitrary destination or PDF bytes in tool results. [Page.pdf](https://playwright.dev/docs/api/class-page#page-pdf); existing contract: `mcp-server/index.js:1374`. |
| 5—next | Downloads | Page download events and `download.saveAs`; enable acceptance explicitly, use session-owned artifact directories, sanitize filenames, bound retention/size, never execute files. [Download API](https://playwright.dev/docs/api/class-download) |
| 6—next | `upload_file` | `locator.setInputFiles` and file-chooser handling. Require independent headless upload opt-in and operator folder allowlists. Existing broker validation checks file existence/size, not authorization: `broker/src/uploadPaths.js:4`. |
| 7—defer default enablement | `evaluate_script` | Page/frame `evaluate`; JSON/size limits and enforceable timeout recovery. Recommend **off by default even for throwaway contexts**: they can acquire credentials and perform destructive actions. Use a separate operator headless script policy; do not reuse or weaken extension options. Existing rationale: `docs/security.md:199`. [Page.evaluate](https://playwright.dev/docs/api/class-page#page-evaluate) |
| 8—later | Environment/network emulation | `setViewportSize`, `emulateMedia`, context geolocation/permissions/offline, `route`/`unroute`. Some settings require context recreation; CDP features are Chromium-only. Reject unsupported subfields. Fulfilled responses can inject scripts and need corresponding policy. [Context API](https://playwright.dev/docs/api/class-browsercontext), [Page API](https://playwright.dev/docs/api/class-page) |
| 9—split | Flows/sequences | Expose broker-local flow storage independently; execute MCP sequences through existing supported tools. Defer headless automation runs: current runner creates a different session, which cannot inherit another headless context’s tabs. Recording remains real-only. `broker/index.js:104`, `mcp-server/index.js:1962`, `mcp-server/index.js:1980`. |

## 5. Implementation slices

Estimates include implementation, tests, and documentation.

| Slice | Scope and files | Rough LOC | Offline acceptance and risks |
|---|---|---:|---|
| **1. Broker multi-provider core** | Registry, socket generations, session binding through broker protocol, provider-scoped leases/status/recording, result validation, cleanup, automation pinned explicitly to `real`. Touch `broker/src/state.js`, `extensionLink.js`, `clientLink.js`, `broker/index.js`; add registry tests. | 1,400–2,000 | Existing broker and extension tests pass unchanged; extension files untouched. Fake real + two headless sockets coexist with colliding native tab IDs. Wrong-provider results cannot resolve requests. One disconnect leaves others running. Status/recording never crosses providers. Preserve singleton compatibility adapters. Main risk: missed global ownership/status path. |
| **2. Session API and headless lifecycle** | MCP schemas, opaque headless handles, dynamic filtering/notifications, transactional config, v2 open/close, engine pools, proxy, supervised opt-in spawn. Touch `mcp-server/index.js`, `src/providerTools.js`, `src/brokerClient.js`, headless entry/context/discovery modules, broker config; add supervisor module. | 1,500–2,200 | Fake browser types/spawner verify one startup under concurrency, engine errors, proxy placement, rollback, close races, stale handles, capability changes, and failed config not cached. Test old extension wire unchanged. Risk: shutdown and asynchronous binding races. |
| **3. Profiles and storageState** | Profile locks, confined stores, export tool/import config, credentials redaction, crash recovery. Add headless profile/state-store modules; extend broker lifecycle and MCP schemas; update security/ADR documentation. | 900–1,400 | Temporary-directory tests cover traversal/symlink rejection, modes, atomic no-overwrite, corrupt state, cross-provider profile exclusion, engine mismatch, credential-free results, and real-provider refusal. Fake contexts verify API options and close ordering. Risk: orphan browser locks and platform filesystem differences. |
| **4. Focused headless parity** | Ship ranks 1–3; separate bounded buffers/dialog manager; provider capability declarations and docs. Touch executor/elements, new diagnostics module, provider tools tests and local fixtures. | 800–1,200 | Mock tests plus localhost fixtures verify partial form failure, dialog resolution without deadlock, sensitive checks, buffer limits/redaction, and no cross-session events. No external sites required. Risk: dialog concurrency and result-contract drift. |

Browser mocks establish routing and lifecycle correctness. Before release, run localhost-only smoke tests with installed Chromium, Firefox, and WebKit; mocks cannot prove launch compatibility, proxy behavior, or persistent login fidelity.

## 6. Open operator decisions

| Decision | Recommendation |
|---|---|
| Persistent-profile semantics | Genuine persistent context, exclusive single-session ownership; snapshots for concurrent copies. |
| Automatic headless startup | Disabled by default; broker JSON setting with env override. |
| Real-browser credential export | Exclude completely from 2.53; leave the ADR’s real-browser decision separate. |
| Arbitrary JavaScript in ephemeral headless | Keep off by default; independent operator policy. Ephemeral storage is not an authorization boundary. |
| Provider switching with existing headless pages | Require `resetContext:true`; never silently discard pages. |
| Profile/state access between agents | Treat names as resources shared within the existing same-account broker trust boundary. Strong per-agent credential ACLs would require authenticated agent identities, not caller-supplied labels. |
| Headless tool scope for 2.53 | Ship form filling, dialogs, and bounded console/network reads. Defer broader emulation and automation execution. |
| Legacy headless-only deployment default | Keep `real` default as approved; document migration to explicit headless selection. Do not silently reinterpret “real” when the extension is absent. |
## 7. Ratified decisions (operator, 2026-10-07)

| Decision | Ruling |
|---|---|
| JavaScript in ephemeral headless | Off by default, behind a separate headless script policy, independent of the extension's options. |
| Automatic headless startup | Off by default. Enabled by broker config `{ "headless": { "autoStart": true } }` or `BROWSERCTRL_HEADLESS_AUTOSTART=1`. |
| Persistent-profile semantics | Genuine persistent context, used by one session at a time (`PROFILE_IN_USE`). Named storageState snapshots cover concurrent copies. |
| Delivery | One PR per slice in the order of section 5. The version becomes 2.53.0 with the final slice. |
| Real-browser credential export | Excluded (recommendation accepted). |
| Switching with existing headless pages | Requires `resetContext: true` (recommendation accepted). |
