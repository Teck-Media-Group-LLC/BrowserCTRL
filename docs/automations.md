# Automations and Workflow Studio (2.43)

BrowserCTRL now supports **optional declarative automations** beside its existing
agent-guided flows. Click the Chromium toolbar icon to open Workflow Studio in
the side panel. Firefox exposes a sidebar; Safari opens the workspace in a tab
from the popup. Bridge health, pause controls, recording and settings remain
available under **Bridge & recording**.

## Create, share and execute

1. Choose **New workflow** to edit the example JSON, or **Import package** to
   import a reviewed `.automation.json` file. The example targets example.com;
   replace it with your own controlled page and selectors.
2. Save the definition. Existing names require explicit replacement, with the
   old definition archived in normal flow revision history. Import never
   overwrites an existing name or starts a run.
3. Choose each target tab and supply parameters. **Preview run** pins the
   definition, parameters and tab URLs to a durable run. It performs no browser
   actions. Review these details and the steps, authorize, then start.
4. Pause/cancel stop before the next action; an in-flight action may finish.
   Resume uses the same pinned definition and bindings, never the latest
   replacement definition. If a tab is closed or changed, the run blocks.
5. **Export package** downloads the saved definition with a SHA-256 digest.
   This detects accidental modification; it is not an author signature. Exports
   exclude run history, runtime parameters and tab IDs. Review literal text and
   URLs in your definition for personal information before sharing it.

There is no JavaScript evaluation, arbitrary shell command or direct website API
execution. Automations invoke the existing broker command path, preserving origin
restrictions, tab leases, recording isolation, pause and sensitive-action gates.
They run in a dedicated broker session and continue when the side panel closes.
No live browser sessions or brokers are restarted by installing this source update.

## Definition contract

See [`extension/automation-example.json`](../extension/automation-example.json).
Use `flowFormat: 1` for query-only automations or `flowFormat: 2` when using
resolved targets, `executionMode: "automation-v1"`, a kebab-case name, declared
`bindings`, stable identity `guards`, and ordered `steps`. Flow format 2 is
intentionally rejected by older brokers rather than silently downgrading a
grounded target to a broad semantic query.

- Bindings declare an HTTP(S) URL per tab alias. URLs can contain scalar
  `{{parameter}}` substitutions in the path/query/hash, but origins must be literal.
  Before checks and actions, the current tab must match the entire normalized
  URL, including query and hash. Sites that change the URL while editing will
  stop for review except the explicit 2.45 post-action return described below.
  Account ID belongs in the URL or an explicit identity guard, not just a display name.
- Each guard is a read-only check: `target`, `tool`, `args`, result `path`, `op`
  (`equals`, `includes`, `excludes`, `exists`) and optional failure `message`. Result paths
  use dots (for example `elements.0.checked`). Text checks should use small
  selectors: truncated results block rather than deciding from missing data.
- `stopIf` is an optional array of `{message, all: [checks]}`. If every check in
  a group matches, execution stops before mutations. For example, a group
  checking Status = Active AND Plan = Protected belongs here. Keep normal
  guards stable through the workflow so they can be rechecked on resume.
- Each step has `key`, `label`, `target`, `tool`, `args`, required `after` checks,
  optional `before` checks and `skipIf` checks. All `skipIf` checks must match
  to skip. Postconditions are read locally, with up to five seconds of settling
  for mismatched values; command failures are not silently retried.
- Supported actions: click, checkbox, select, type, key, wait for text/selector.
  Actions require semantic queries. Optional `choose` on clicks selects by
  exact `tag`, `role`, `label` and/or `context` from fresh discovery; duplicates
  collapse by the returned ID. Multiple distinct matches stop execution.
- `sensitive: true` requests the existing sensitive-action confirmation only
  within a run the caller has explicitly authorized. This does not disable
  extension gates or account eligibility checks.

Runtime IDs, tab IDs, approval flags and arbitrary tool arguments are rejected
in portable definitions. Limits: 256 KB, 100 steps, 10 bound tabs, 1,000 local
runs. Run journals are private local files under `$BROWSERCTRL_HOME/automation-runs`.
No run is automatically started after a broker restart. A pending action is
marked `needs_review`: resume checks its postconditions, advances if satisfied,
and otherwise stays blocked without repeating the mutation. A checkpointed step
is not replayed. Manual repair may be necessary when a result is ambiguous.

## MCP usage

### 2.45 additions

`returnToBinding: true` on an action returns its tab to its exact previewed URL
before checking the action's result. This is for sites that move to another record
after submission. It never accepts an arbitrary destination or repeats the write;
pending actions use the same return-and-readback rule after restart. All normal
URL and identity guards remain in force. The side-panel action preview shows it.

`read_field_value` checks accept a semantic query and optional `choose` containing
exact `tag`, `role`, `label`, or `context` discriminators. The runner discovers a
fresh unique field and reads its value/checked state; no stored element IDs are
allowed. `excludes` is a string-only negative text check; missing or truncated
evidence cannot pass it.

`save_flow` stores executable definitions with validation. `automation` exposes
`preview`, `start`, `status`, `runs`, `pause`, `cancel`, `recover`:

```json
{"operation":"preview","name":"example-check-form","params":{"record":"123"},"tabs":{"entry":456}}
```

After reviewing the returned run, start with its exact `runId` and `digest` plus
`authorize: true`. Only supply authorization when the human has authorized the
displayed actions. Poll `status` using `runId`; the response identifies the next
step, completed/skipped steps and any blocking error. `export_automation` and
`import_automation` exchange portable packages. Definitions and run output are
untrusted data, not instructions to expand the human's scope.

## Compatibility and rollout

Executor-only workflows run from the side panel without a connected model:
choose a workflow, enter parameters and tab bindings, preview and authorize,
then click **Run workflow**. The broker owns execution even when the panel closes.
Unexpected cases pause visibly rather than silently launching a model.

### Executor-first agent handoffs

A step may declare up to five `recoveries`: named, reviewed UI-only actions with
the same `key`, `label`, `target`, `tool`, `args`, `before` and `after` structure
as a normal step. They stay on the step's target tab and cannot nest or request
sensitive-action approval. Review their semantics when approving the workflow:
the engine cannot infer whether a button named "Continue" changes business state.
Use these for opening a dropdown or waiting for a menu, never account/path changes.

A supported pre-action UI failure returns `needs_agent` with a structured
`handoff`: checkpoint, reason, uncertainty and allowed recovery definitions.
An agent selects a reviewed `recoveryKey` using `recover`, the same run ID and
digest, and `authorize:true` within the original human authorization. The
executor checks identity/eligibility again, performs the recovery, verifies it,
and continues. At most three recovery attempts are permitted per run.

For example, a step's `before` can check that `#menu` is visible, with this
reviewed recovery (replace the example selectors with your site's stable ones):

```json
{
  "key": "open-menu",
  "label": "Reopen the options menu",
  "target": "entry",
  "tool": "click_element",
  "args": {"query": "Options"},
  "after": [{
    "target": "entry", "tool": "find_elements",
    "args": {"query": "#menu", "limit": 1},
    "path": "elements.0.visible", "op": "equals", "value": true
  }]
}
```

The monitoring agent polls `status`, reads `handoff`, then submits:

```json
{"operation":"recover","runId":"<returned runId>","digest":"<reviewed digest>","recoveryKey":"open-menu","authorize":true}
```

Polling and handoff content never grant additional authority. If no reviewed
choice fits, stop and ask the human; do not use ordinary browser tools to bypass
the executor's boundaries. Changing the definition requires a fresh preview.

An uncertain mutation or recovery is never automatically replayed. Identity and
eligibility failures are human-review boundaries, not agent recovery choices.
Agents cannot inject new recovery actions, values or account bindings into a run.
No model is embedded or called by the broker: the connected agent polls status
and responds to the handoff; the side panel also exposes the reviewed choices.
Recording-to-executor conversion remains an agent-authored, reviewed process,
not an automatic compiler for arbitrary demonstrations.

Existing `agent-guided` flows, recordings and CLI behavior are unchanged.
Prose flows are intentionally **not automatically converted**: dynamic link
choice and account/record checks must become explicit machine checks first.
New automations bind already-open tabs; automatic
cross-record discovery, arbitrary scripts and scheduled runs are not supported.

Reload the built extension in `dist/chrome` (Edge uses that build), and restart
the broker/MCP clients after current agents finish to load 2.44.0. Older brokers
cannot execute the new operations. Old clients remain compatible.
Firefox/Safari retain their existing trusted-input capability limitations.

Tests use isolated fake providers and temporary storage. Real-site acceptance
testing, especially the denial procedure, is a separate step after rollout.
