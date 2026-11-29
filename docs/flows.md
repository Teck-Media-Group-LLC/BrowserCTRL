# Flows: reusable, shareable browser-workflow memory

A **flow** is a captured, parameterized browser workflow stored as data — not
code — so that *any* agent driving BrowserCTRL can replay it without rediscovering
the site. Flows exist because of a measured fact: the first drive of a real
site (apple.com configurator, 2026-07-18) spent most of its wall-clock on
*discovery* — finding controls, learning gate ordering, working out the page's
idioms. A replay armed with that knowledge ran the same segment in 42s instead
of ~5 minutes. Flow files persist exactly that knowledge.

## Where flows live

Flows are DATA owned by the bridge server, not repo content (v2.15.0). The
broker stores them behind an edition-selected backend
(`$BROWSERCTRL_HOME/config.json`, default standalone; see
`broker/src/flowStore.js`), and every agent reads/writes them through four MCP
tools: `list_flows`, `get_flow`, `save_flow`, `delete_flow` (delete sits
behind the sensitive-action gate).

Standalone storage is revisioned. Replacing, restoring, or deleting a flow
archives the prior definition under `$BROWSERCTRL_HOME/flows/.history/`; deletion
removes the active flow but keeps a recoverable snapshot. Agents use
`list_flow_revisions` and `restore_flow_revision`. Users can view, delete, and
restore flows from the extension's **Settings → Flow memory** section.

1. **Standalone edition** — flows live on the broker's machine under
   `$BROWSERCTRL_HOME/flows/*.flow.json` (0600). Fully offline; no external
   dependencies. This is the default.
2. **CentralCtrl edition** — flows live in CentralCtrl as FLOW-kind knowledge
   artifacts: the durable shared memory any connected agent/device can search
   (tag `flow`), fetch, and replay. Backend activates once the server-side
   custom-kind unlock deploys; config contract:
   `{ "edition": "centralctrl", "centralctrl": { "endpoint", "tokenFile",
   "projectKey" } }`. Until then, connected workspaces publish flows manually
   as kind RESEARCH + tag `flow` (the retrieval contract is the tag).

## Format (flowFormat 1)

```json
{
  "flowFormat": 1,
  "name": "site-goal-in-kebab-case",
  "description": "One paragraph: what this flow accomplishes and where it stops.",
  "origin": "https://www.example.com",
  "startUrl": "https://www.example.com/entry-point",
  "browserctrlMinVersion": "2.11.1",
  "params": {
    "config_query": {
      "description": "What this parameter selects",
      "example": "36GB memory, 512GB storage",
      "required": true
    }
  },
  "steps": [
    { "tool": "create_tab", "args": { "url": "{{startUrl}}" }, "saveAs": "tab" },
    { "tool": "wait_for_load", "args": {} },
    { "tool": "click_element", "args": { "query": "{{config_query}}" },
      "expect": { "urlChanged": true }, "note": "why this step exists" },
    { "tool": "click_element", "args": { "query": "Add to Bag" },
      "sensitive": true, "note": "mutates a cart — runner stops here unless --complete" }
  ],
  "lessons": [
    "Free-text field: page idioms the next agent should know before improvising."
  ],
  "capturedAt": "2026-07-18",
  "verifiedAt": "2026-07-18",
  "verifiedBy": "session/agent identifier"
}
```

For inbox/CRM actions that operate on whatever record the user currently has
open, use a current-tab entry instead of `startUrl`:

```json
{
  "origin": "https://app.intercom.com",
  "entry": { "mode": "current-tab", "urlPattern": "/conversation/:recordId" },
  "ticketType": "viewer-refund-request"
}
```

The runner resolves the active tab at the flow origin, or the caller can pin
the target with `--tab-id`. It saves that tab as the named target `entry`.
Current-tab flows may open an owned sidecar with `create_tab` or
`create_tab_and_wait` when the step has `saveAs`; later steps address either tab
with `target`. The runner closes owned sidecars on completion/failure while
leaving `entry` open. `ticketType` is classification metadata chosen by the
teaching agent from page state and the user's intent; it is not inferred from
one URL.

```json
[
  { "tool": "create_tab_and_wait", "args": { "url": "{{adminUrl}}" }, "saveAs": "admin" },
  { "tool": "click_element", "target": "admin", "args": { "query": "Settings" } },
  { "tool": "close_tab", "target": "admin", "args": {} },
  { "tool": "click_element", "target": "entry", "args": { "query": "Add note" } }
]
```

Rules:

- **Steps use `query` targeting, never raw element ids** — ids are
  session-scoped and die on navigation. Queries are the stable currency of a
  flow (v2.11+ resolves them in-step, gate-safe, ambiguity fails closed).
- **`markMatch` (visual step, computer-use tier, v2.27+)** — for DOM-thin
  *visual* pages where a `query` won't resolve: the runner calls
  `capture_marked`, requires exactly one numbered mark whose label matches the
  `markMatch` regex, and injects its id into the step. Zero or multiple matches
  stop the flow; the runner never picks the first candidate. Still replayable
  (keys on the mark LABEL, not a coordinate or a session id) and
  screenshot-anchored; drift = the label no longer appears among the marks.
  Optional `grid: true` / `maxMarks`; the runner defaults to 60 marks and the
  bridge accepts at most 150. Marks are top-document only: an iframe-targeted
  visual step fails rather than grounding a top-page mark and acting in a
  different frame. Use `query`/an exact id with the same frame target there.
  Use `query` first; reach for `markMatch` only when the DOM layer is thin.
- **`{{param}}` substitution** applies to any string value in `args`.
  `{{startUrl}}` and `{{origin}}` are always available. The runner injects the
  created `tabId` into every subsequent step automatically (`saveAs: "tab"`).
  Substitution also applies to `expect` and `markMatch` values. Any unresolved
  placeholder in an executed step stops the flow before its action runs.
- **Named tabs** — `saveAs: "name"` stores the tab returned by a creation step;
  `target: "name"` explicitly routes later steps to it. In current-tab flows,
  `target: "entry"` always means the supplied/original tab, so `entry` is a
  reserved name and `saveAs: "entry"` is rejected. Sidecar creation
  without `saveAs` fails closed so the original tab cannot be lost. `saveAs`
  is rejected on non-creation steps. A step may use either `target` or an
  explicit `args.tabId`; if both are present they must resolve to the same tab.
  If a flow closes its current implicit tab
  and no named tab remains, later tab-targeted steps fail closed instead of
  falling back to an unrelated active user tab.
- **`expect`** (optional, per step) accepts only `{ "urlChanged": true }`,
  nonempty `{ "urlIncludes": "…" }`, and nonempty `{ "textVisible": "…" }`;
  unsupported keys and types fail preflight. `urlChanged` needs explicit true
  action evidence or a verified before/after URL difference — a nonempty URL
  does not count. For late SPA routes, the runner waits for 400ms of mutation
  quiet (up to 5000ms) and rechecks a snapshot. `textVisible` waits up to
  8000ms and must return parsed `success: true`. Checkpoints retain a step's
  `frameId`/`frameSelector`, so iframe postconditions stay in the document the
  step targeted. Flows are verified replays, not blind macros.
- **`sensitive: true`** marks steps with side effects beyond navigation
  (cart adds, submissions). The reference runner STOPS before the first
  sensitive step unless invoked with `--complete`. BrowserCTRL's own
  destructive-verb gate still applies on top — a flow can never bypass it.
- **`lessons`** is for the human/agent reader: page idioms, ordering
  constraints, known failure modes. Replay code ignores it; agents improvising
  after drift should read it first.
- **Drift handling**: when a step's query stops matching (NO_MATCH /
  AMBIGUOUS_MATCH), the runner reports the failing step and candidates, then
  stops. The repairing agent should fix the flow file/artifact and bump
  `verifiedAt` — flows are living documents with an owner-of-record per edit.

## Replay contract (any agent, any harness)

1. Fetch flow (repo file or CentralCtrl artifact fenced JSON).
2. Substitute params; refuse to run if a `required` param is missing.
3. Execute steps in order through BrowserCTRL tools; pass the created `tabId`
   explicitly on every step (multi-session safety: never rely on active-tab).
4. Check each step's `expect` before proceeding; on failure, stop and surface
   the step index, the error, and the flow's `lessons`.
5. Stop before `sensitive` steps unless the human explicitly asked for
   completion.
6. After a successful full replay, update `verifiedAt` (and re-publish the
   artifact) so the store reflects freshness.

## From a stopped recording to persistent flow memory

`stop_recording` writes the recorder's raw event stream to extension storage.
Read it with `read_recording --recordingId <id>`, replace record-specific values
with flow parameters, then use `save_flow` to persist the parameterized flow in
the bridge's flow memory. It remains reusable after the recording is no longer
needed: inspect it with `list_flows` or `get_flow --name <name>`, then replay by
the saved name. For the recorded Google smoke path, the name is
`google-toy-search-smoke-20260919`.

## Reference runner

`tools/run-flow.mjs` implements the contract over MCP stdio. It takes a file
path or a flow NAME (resolved from the bridge's flow store via `get_flow`):

```bash
node tools/run-flow.mjs apple-mac-studio-add-to-bag \
  --param config_query="36GB memory, 512GB storage"        # stops before Add to Bag
node tools/run-flow.mjs <flow-name|flow.json> --param ... --complete   # runs sensitive steps too
node tools/run-flow.mjs close-viewer-refund --tab-id 123456 --complete
node tools/run-flow.mjs google-toy-search-smoke-20260919
```
