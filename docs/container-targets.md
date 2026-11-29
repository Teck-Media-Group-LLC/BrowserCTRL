# Container-scoped targets (2.48)

`resolve_target` is read-only target discovery. It does not click, modify CRM
records, choose an account, or start a workflow. Existing search/actions and
saved flows/automations are unchanged.

Example descriptor (fixture, not a verified Intercom selector):

```json
{
  "container": {
    "role": "article",
    "contains": ["Check Account Flags", "Account ID: {{accountId}}"]
  },
  "element": {
    "role": "link",
    "name": "Open in HubSpot",
    "destinationHost": "app.hubspot.com"
  }
}
```

An agent substitutes the human-selected account ID, then calls `resolve_target`
with `target` and an explicit `tabId`. Containers require a CSS selector or role;
`name` is optional. Names, labels, roles, tags, hostnames, and `attributes`
match exactly. `attributes` is for stable DOM evidence such as
`data-selenium-test` or `aria-label`, not runtime handles or dynamic classes.
`contains` uses normalized literal substrings, never regular expressions.
Element constraints are conjunctive, within the selected container only.

Separate matching containers or multiple target elements return an ambiguity
error. Nested matching wrappers reduce to the smallest matching container.
There is no best-score choice or page-wide fallback. Hidden/aria-hidden text
does not establish a container match; disabled or inert targets are rejected.
The result provides a unique fresh handle, destination, counts, and timing,
not permission to act. A failed resolution includes a bounded diagnostic with
the requested descriptor, scoped counts, and compact visible candidates. The
target map is reusable; handles are never portable.

This first implementation builds a bounded fresh DOM index per call (25,000
nodes / 256 candidate containers). It supports open shadow DOM target discovery,
but does not pierce closed shadows. Frame targeting uses the normal explicit
frame mechanism. It does not claim full browser accessibility-name computation.
Container text checks currently cover their visible light-DOM descendants.

The automation runner uses `step.resolve.target` for an exact portable target.
Set `step.resolve.preflight: true` only for a control that is already visible
before the run starts; that read-only check occurs before any business write.
Every declared target is resolved again immediately before its action. Do not
preflight dialog or picker controls that appear only after an opener; declare
them without `preflight` so their first check is just-in-time. Do not use a
previously resolved handle as a durable locator.

Validation: `node tools/container-target-self-test.mjs` uses a temporary headless
browser with synthetic pages only. Live Intercom and HubSpot acceptance requires
reloading `dist/chrome` (Edge/Chrome) and restarting broker/MCP when Hermes is idle.
No live browser restart or CRM changes are part of this prototype build.
