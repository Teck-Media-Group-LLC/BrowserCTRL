# BrowserCTRL 2.54 design: site plugins


Recommend a broker-owned plugin store and runner, with declarative element maps, checked action sequences, and approval through the extension UI. Start with `list_site_verbs` / `run_site_verb`; keep the catalog compatible with later named tools and native WebMCP tools.

This design is based on main at `447a887`. No files were changed. Paths below are relative to the BrowserCTRL repository unless prefixed with `prior-art/`.

**1. Current building blocks**

| Building block | Reuse | Gap |
|---|---|---|
| Automation definitions | Bounded action allowlist, guarded bindings, parameter substitution, before/after checks, and container-scoped targets. `broker/src/automation.js:7`, `:37`, `:88`, `:151`. | Targets combine exact constraints; they do not express alternative signals, ranking, named elements, or typed parameter contracts. |
| Automation execution | Definition preview and digest authorization; guards on start/resume; journals before dispatch; reconciliation instead of replaying uncertain writes. `broker/src/automation.js:299`, `:331`, `:471`, `:498`, `:521`. | Requires real-browser execution and exact URL bindings. It creates a separate automation session. `broker/src/automation.js:297`, `:351`; `broker/index.js:235`. |
| Target resolution | Finds one visible container and one element, rejects ambiguity, supports stable attributes and open shadow roots, returns a fresh handle. `extension/background.js:4145`, `:4207`, `:4235`, `:4253`. | All supplied constraints must match. No weighted alternatives or durable frame descriptor. Closed shadow roots remain unsupported. |
| Discovery and inspection | `find_elements` returns actionable IDs; scoped discovery rejects multiple containers. `mcp-server/index.js:680`; `extension/background.js:4266`. Inspection can read attributes from an existing handle. `extension/background.js:5142`, `:5170`. | No tool captures a portable descriptor directly from that handle. |
| Structural index | Per-document index with mutation revisions and checks for replaced or repurposed handles. It deliberately avoids caching authorization, values, labels, and visibility. `extension/page-index.js:1`, `:21`, `:53`, `:76`. | Plugin resolution needs descriptor-specific candidate caching and document identity in its runtime receipts. |
| Flow storage | Atomic saves, revision archives, recoverable deletion, separate automation-definition storage. `broker/src/flowStore.js:93`, `:137`, `:175`, `:187`, `:221`. `save_flow` already lets agents preserve learned procedures. `mcp-server/index.js:1576`. | Flow saves do not establish an extension-only activation boundary. Plugins need a separate store and approval ledger. |
| Teach mode | Records semantic targets and input events while redacting sensitive field values. `extension/recorder.js:181`, `:230`, `:266`. | Recordings can seed proposals, but recorded handles, values, and positional selectors must not become trusted plugin definitions automatically. |
| Side panel | Library, definition editor, parameter/tab setup, exact step previews, authorization, and run controls. `extension/sidepanel.js:13`, `:38`, `:50`, `:85`. | Needs a plugin review surface, element evidence, structured diffs, and approve/reject/disable controls. |
| Storage configuration | Broker-managed recording, flow, and automation folders; protected writes; changes take effect after restart. `broker/src/storageSettings.js:7`, `:29`, `:38`. | Add a `plugins` folder. |
| Site policy | Shared host/origin wildcard matching. Pasted URLs normalize to origins; paths do not narrow authorization. Empty lists currently mean allow-all. `broker/src/sitePatterns.js:11`, `:18`, `:42`. | Plugin scope must require a nonempty valid list, avoiding that empty-list behavior. |
| Secrets | Late substitution, broker-owned origin guards, and result masking. Stored-flow placeholders are restricted to supported typing arguments. `broker/src/secrets.js:115`, `:128`, `:164`, `:170`. | Plugin parameters and journals need equivalent restrictions and masking. |
| Provider discovery | Provider capability filtering and MCP `listChanged` support already exist. `mcp-server/src/providerTools.js:37`, `:50`; `mcp-server/index.js:1750`, `:2313`. | Notifications currently track provider/binding changes, not a site-plugin catalog revision. |

Automation-v1 already covers most **verb execution mechanics**: click, checkbox, select, type, keypress, waits, checks, parameters, and resolved action targets. Each action requires local after-checks. `broker/src/automation.js:7`, `:109`.

Three changes prevent direct reuse without an adapter:

- Portable definitions prohibit runtime IDs and frame arguments. Named elements must compile into fresh runtime handles and frames. `broker/src/automation.js:16`, `:71`.
- Exact URL binding blocks legitimate conversation navigation. Plugins need explicit site-bound navigation with record identity pinned for writes. `broker/src/automation.js:351`.
- The runner translates `sensitive: true` into `confirmSensitive: true` after run authorization. **Plugin activation must not trigger that translation.** `broker/src/automation.js:522`.

Prior-art reuse should be selective:

- Stable attribute priority, uniqueness checks, and generated-class rejection are useful. Positional paths should remain weak fallbacks. `prior-art/site-modifier-5.8.0/src/utils/selectorGenerator.ts:7`, `:46`, `:122`, `:139`.
- The older URL matcher distinguishes domain, exact URL, and wildcard URL matching. Retain BrowserCTRL’s existing origin semantics instead of introducing a second policy language. `prior-art/site-modifier-5.8.0/src/utils/urlMatcher.ts:33`; `broker/src/sitePatterns.js:11`.
- Reuse the picker’s overlay and captured-click interaction, excluding its rule application and editing machinery. `prior-art/site-modifier-5.8.0/src/content/picker.ts:61`, `:85`, `:231`.
- Reuse the rule schema’s separation of site metadata and ordered actions, excluding executable script/HTML fields. `prior-art/site-modifier-5.8.0/src/types/index.ts:24`, `:43`.
- ICToolkit identifies `[data-testid="composer-text-area"]` and focuses the composer before setting its value and dispatching input. Use the selector as discovery evidence and BrowserCTRL’s `type_text` for insertion. `prior-art/ICToolkit/content.js:96`. The prior-art README explicitly requires live verification. `prior-art/README.md:11`.

**2. Plugin schema**

Separate the portable **definition** from broker-owned **local state**. Proposal tools accept only `definition`; they cannot submit status, approval, provenance attestations, or history.

The following Draft 2020-12 schema defines v1. Semantic validation rules immediately below are also mandatory.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "BrowserCTRL site plugin v1",
  "type": "object",
  "required": ["definition", "local"],
  "additionalProperties": false,
  "properties": {
    "definition": { "$ref": "#/$defs/definition" },
    "local": { "$ref": "#/$defs/local", "readOnly": true }
  },
  "$defs": {
    "name": {
      "type": "string",
      "pattern": "^[a-z][a-z0-9_]{0,47}$"
    },
    "text": { "type": "string", "minLength": 1, "maxLength": 1000 },
    "value": {
      "oneOf": [
        { "type": "string", "maxLength": 20000 },
        { "type": "number" },
        { "type": "boolean" },
        {
          "type": "object",
          "required": ["param"],
          "additionalProperties": false,
          "properties": { "param": { "$ref": "#/$defs/name" } }
        }
      ]
    },
    "siteScope": {
      "type": "array",
      "minItems": 1,
      "maxItems": 20,
      "uniqueItems": true,
      "items": { "$ref": "#/$defs/text" }
    },
    "frame": {
      "oneOf": [
        {
          "type": "object",
          "required": ["kind"],
          "additionalProperties": false,
          "properties": { "kind": { "const": "top" } }
        },
        {
          "type": "object",
          "required": ["kind", "selector", "siteScope"],
          "additionalProperties": false,
          "properties": {
            "kind": { "const": "iframe" },
            "selector": { "$ref": "#/$defs/text" },
            "siteScope": { "$ref": "#/$defs/siteScope" }
          }
        }
      ]
    },
    "signal": {
      "type": "object",
      "properties": { "required": { "type": "boolean", "default": false } },
      "oneOf": [
        {
          "required": ["kind", "role", "name"],
          "properties": {
            "kind": { "const": "role_name" },
            "role": { "$ref": "#/$defs/text" },
            "name": { "$ref": "#/$defs/value" }
          }
        },
        {
          "required": ["kind", "value"],
          "properties": {
            "kind": { "enum": ["label", "text"] },
            "value": { "$ref": "#/$defs/value" }
          }
        },
        {
          "required": ["kind", "name", "value"],
          "properties": {
            "kind": { "const": "attribute" },
            "name": {
              "type": "string",
              "pattern": "^(data-(?!browserctrl)[A-Za-z0-9:_-]+|aria-[A-Za-z0-9:_-]+|id|name|type|autocomplete|title)$"
            },
            "value": { "$ref": "#/$defs/text" }
          }
        }
      ],
      "unevaluatedProperties": false
    },
    "element": {
      "type": "object",
      "required": ["description", "container", "signals"],
      "additionalProperties": false,
      "properties": {
        "description": { "$ref": "#/$defs/text" },
        "container": {
          "oneOf": [{ "type": "null" }, { "$ref": "#/$defs/name" }]
        },
        "frame": { "$ref": "#/$defs/frame" },
        "signals": {
          "type": "array",
          "minItems": 2,
          "maxItems": 10,
          "items": { "$ref": "#/$defs/signal" }
        },
        "cssFallback": { "$ref": "#/$defs/text" }
      }
    },
    "parameter": {
      "type": "object",
      "required": ["type", "description", "required", "sensitive", "allowSecret"],
      "additionalProperties": false,
      "properties": {
        "type": { "enum": ["string", "number", "integer", "boolean"] },
        "description": { "$ref": "#/$defs/text" },
        "required": { "type": "boolean" },
        "sensitive": { "type": "boolean" },
        "allowSecret": { "type": "boolean" },
        "default": { "type": ["string", "number", "boolean"] },
        "enum": {
          "type": "array",
          "minItems": 1,
          "maxItems": 50,
          "uniqueItems": true,
          "items": { "type": ["string", "number", "boolean"] }
        },
        "minLength": { "type": "integer", "minimum": 0 },
        "maxLength": { "type": "integer", "minimum": 1, "maximum": 20000 },
        "minimum": { "type": "number" },
        "maximum": { "type": "number" }
      }
    },
    "check": {
      "type": "object",
      "required": ["tool", "element", "path", "op"],
      "additionalProperties": false,
      "properties": {
        "tool": {
          "enum": [
            "resolve_target", "read_field_value",
            "get_page_text", "inspect_element"
          ]
        },
        "element": { "$ref": "#/$defs/name" },
        "path": {
          "type": "string",
          "pattern": "^[A-Za-z][A-Za-z0-9_.]{0,99}$"
        },
        "op": { "enum": ["equals", "includes", "excludes", "exists", "newIncludes"] },
        "value": { "$ref": "#/$defs/value" }
      },
      "allOf": [{
        "if": { "properties": { "op": { "const": "exists" } } },
        "then": { "not": { "required": ["value"] } },
        "else": { "required": ["value"] }
      }]
    },
    "checks": {
      "type": "array",
      "maxItems": 10,
      "items": { "$ref": "#/$defs/check" }
    },
    "nonemptyChecks": {
      "allOf": [{ "$ref": "#/$defs/checks" }, { "minItems": 1 }]
    },
    "call": {
      "oneOf": [
        {
          "properties": {
            "tool": { "const": "click_element" },
            "args": {
              "type": "object",
              "additionalProperties": false,
              "properties": {
                "inputMode": { "enum": ["trusted", "synthetic"] }
              }
            }
          }
        },
        {
          "properties": {
            "tool": { "const": "type_text" },
            "args": {
              "type": "object",
              "required": ["text", "mode"],
              "additionalProperties": false,
              "properties": {
                "text": { "$ref": "#/$defs/value" },
                "mode": { "enum": ["replace", "append"] },
                "inputMode": { "enum": ["trusted", "synthetic"] }
              }
            }
          }
        },
        {
          "properties": {
            "tool": { "const": "press_key" },
            "args": {
              "type": "object",
              "required": ["key"],
              "additionalProperties": false,
              "properties": {
                "key": { "$ref": "#/$defs/text" },
                "inputMode": { "enum": ["trusted", "synthetic"] }
              }
            }
          }
        },
        {
          "properties": {
            "tool": { "const": "set_checkbox" },
            "args": {
              "type": "object",
              "required": ["checked"],
              "additionalProperties": false,
              "properties": { "checked": { "$ref": "#/$defs/value" } }
            }
          }
        },
        {
          "properties": {
            "tool": { "const": "select_option" },
            "args": {
              "type": "object",
              "required": ["value"],
              "additionalProperties": false,
              "properties": { "value": { "$ref": "#/$defs/value" } }
            }
          }
        },
        {
          "properties": {
            "tool": { "const": "wait_for_text" },
            "args": {
              "type": "object",
              "required": ["text", "timeoutMs"],
              "additionalProperties": false,
              "properties": {
                "text": { "$ref": "#/$defs/value" },
                "timeoutMs": { "type": "integer", "minimum": 100, "maximum": 10000 }
              }
            }
          }
        },
        {
          "properties": {
            "tool": { "const": "wait_for_selector" },
            "args": {
              "type": "object",
              "required": ["timeoutMs"],
              "additionalProperties": false,
              "properties": {
                "timeoutMs": { "type": "integer", "minimum": 100, "maximum": 10000 }
              }
            }
          }
        }
      ]
    },
    "action": {
      "type": "object",
      "required": ["key", "tool", "element", "args", "sensitive", "after"],
      "properties": {
        "key": { "$ref": "#/$defs/name" },
        "element": { "$ref": "#/$defs/name" },
        "sensitive": { "type": "boolean" },
        "before": { "$ref": "#/$defs/checks" },
        "after": { "$ref": "#/$defs/nonemptyChecks" }
      },
      "allOf": [{ "$ref": "#/$defs/call" }],
      "unevaluatedProperties": false
    },
    "verify": {
      "type": "object",
      "required": ["key", "checks"],
      "additionalProperties": false,
      "properties": {
        "key": { "$ref": "#/$defs/name" },
        "checks": { "$ref": "#/$defs/nonemptyChecks" }
      }
    },
    "verb": {
      "type": "object",
      "required": [
        "description", "params", "sensitive",
        "identityElements", "guards", "steps", "postconditions"
      ],
      "additionalProperties": false,
      "properties": {
        "description": { "$ref": "#/$defs/text" },
        "params": {
          "type": "object",
          "maxProperties": 20,
          "propertyNames": { "$ref": "#/$defs/name" },
          "additionalProperties": { "$ref": "#/$defs/parameter" }
        },
        "sensitive": { "type": "boolean" },
        "identityElements": {
          "type": "array",
          "maxItems": 10,
          "uniqueItems": true,
          "items": { "$ref": "#/$defs/name" }
        },
        "guards": { "$ref": "#/$defs/checks" },
        "steps": {
          "type": "array",
          "minItems": 1,
          "maxItems": 64,
          "items": {
            "oneOf": [{ "$ref": "#/$defs/action" }, { "$ref": "#/$defs/verify" }]
          }
        },
        "postconditions": { "$ref": "#/$defs/nonemptyChecks" }
      }
    },
    "definition": {
      "type": "object",
      "required": [
        "format", "schemaVersion", "id", "version",
        "title", "siteScope", "ranking", "elements", "verbs"
      ],
      "additionalProperties": false,
      "properties": {
        "format": { "const": "browserctrl-site-plugin" },
        "schemaVersion": { "const": 1 },
        "id": { "type": "string", "pattern": "^[a-z][a-z0-9-]{1,63}$" },
        "version": { "type": "string", "pattern": "^[0-9]+\\.[0-9]+\\.[0-9]+$" },
        "title": { "$ref": "#/$defs/text" },
        "siteScope": { "$ref": "#/$defs/siteScope" },
        "ranking": { "const": "v1" },
        "elements": {
          "type": "object",
          "minProperties": 1,
          "maxProperties": 100,
          "propertyNames": { "$ref": "#/$defs/name" },
          "additionalProperties": { "$ref": "#/$defs/element" }
        },
        "verbs": {
          "type": "object",
          "minProperties": 1,
          "maxProperties": 50,
          "propertyNames": { "$ref": "#/$defs/name" },
          "additionalProperties": { "$ref": "#/$defs/verb" }
        }
      }
    },
    "approval": {
      "type": "object",
      "required": ["digest", "approvedAt", "channel", "receiptId"],
      "additionalProperties": false,
      "properties": {
        "digest": { "type": "string", "pattern": "^[a-f0-9]{64}$" },
        "approvedAt": { "type": "string", "format": "date-time" },
        "channel": { "const": "extension-ui" },
        "receiptId": { "type": "string", "minLength": 1, "maxLength": 100 }
      }
    },
    "local": {
      "type": "object",
      "required": ["revision", "status", "provenance", "approval", "revisionHistory"],
      "additionalProperties": false,
      "properties": {
        "revision": { "type": "integer", "minimum": 1 },
        "status": { "enum": ["proposed", "active", "disabled"] },
        "provenance": {
          "type": "object",
          "required": ["source", "createdAt"],
          "additionalProperties": false,
          "properties": {
            "source": { "enum": ["agent", "user", "import", "healing"] },
            "createdAt": { "type": "string", "format": "date-time" },
            "sessionId": { "type": "string", "maxLength": 100 },
            "parentRevision": { "type": "integer", "minimum": 1 },
            "observedOrigin": { "$ref": "#/$defs/text" },
            "reason": { "$ref": "#/$defs/text" }
          }
        },
        "approval": {
          "oneOf": [{ "type": "null" }, { "$ref": "#/$defs/approval" }]
        },
        "revisionHistory": {
          "type": "array",
          "items": {
            "type": "object",
            "required": ["revision", "at", "decision"],
            "additionalProperties": false,
            "properties": {
              "revision": { "type": "integer", "minimum": 1 },
              "at": { "type": "string", "format": "date-time" },
              "decision": {
                "enum": ["proposed", "approved", "rejected", "disabled", "superseded"]
              },
              "reason": { "$ref": "#/$defs/text" }
            }
          }
        }
      },
      "allOf": [{
        "if": { "properties": { "status": { "const": "active" } } },
        "then": { "properties": { "approval": { "$ref": "#/$defs/approval" } } }
      }]
    }
  }
}
```

Mandatory semantic validation:

- Enforce formats, 256 KB definition size, reference existence, unique step keys, and an acyclic container graph of depth ≤8.
- Normalize and validate site patterns with `sitePatterns.js`. Reject empty scope, filesystem entries, malformed origins, credentials, and universal patterns. Show normalized scope before approval.
- Frames resolve uniquely from their iframe selector. Children inherit their container’s frame; cross-frame containment is invalid.
- Attribute signals must pass stable-value heuristics. Reject ephemeral handles, session tokens, generated IDs, and sensitive values.
- Parameter references resolve once as typed values. They may occur in action data, expected check values, and literal text/name signals; never in site scope, CSS, attribute names, tool names, or result paths.
- Reject undeclared parameters and type-incompatible arguments. Restrict keypresses to supported control keys/chords; do not provide another arbitrary-text insertion channel.
- Validate check paths against each tool’s result contract; reject prototype-related path segments.
- `newIncludes` is a broker comparison over existing read results: the pre-action text must remain an exact prefix, and the appended suffix must contain the expected string. Truncated or non-append evidence fails closed. It is permitted only in after-checks/postconditions.
- Secret placeholders are permitted only in `type_text.args.text`, with an explicitly permitted parameter or reviewed literal template. They cannot appear in selectors, checks, metadata, defaults, or other actions.
- `sensitive` labels can strengthen authorization requirements; they cannot suppress runtime detection or grant approval.
- V1 rejects `evaluate_script`. A later extension can accept an audited, user-owned `scriptRef` pinned to its digest and executed through the existing site opt-in. Plugin files must never contain JavaScript source.

**Full Intercom example**

This is a complete **fixture-backed proposal**, not a verified live Intercom definition. Only the composer test-id comes from the supplied prior art. Other hooks and accessible labels illustrate what the capture flow must learn from the operator’s actual Intercom UI.

The fixture uses append-only reply/note logs and exact conversation titles. Production checks must reflect the observed UI.

```json
{
  "definition": {
    "format": "browserctrl-site-plugin",
    "schemaVersion": 1,
    "id": "intercom",
    "version": "1.0.0",
    "title": "Intercom conversations",
    "siteScope": ["https://app.intercom.com"],
    "ranking": "v1",
    "elements": {
      "inbox": {
        "description": "Inbox workspace",
        "container": null,
        "frame": {"kind": "top"},
        "signals": [
          {"kind": "role_name", "role": "region", "name": "Inbox"},
          {"kind": "attribute", "name": "data-testid", "value": "inbox"}
        ],
        "cssFallback": "[data-testid=\"inbox\"]"
      },
      "conversation_list": {
        "description": "Conversation results",
        "container": "inbox",
        "signals": [
          {"kind": "role_name", "role": "list", "name": "Conversations"},
          {"kind": "attribute", "name": "data-testid", "value": "conversation-list"}
        ],
        "cssFallback": "[data-testid=\"conversation-list\"]"
      },
      "search": {
        "description": "Conversation search field",
        "container": "inbox",
        "signals": [
          {"kind": "role_name", "role": "searchbox", "name": "Search conversations"},
          {"kind": "attribute", "name": "data-testid", "value": "conversation-search"}
        ],
        "cssFallback": "[data-testid=\"conversation-search\"]"
      },
      "conversation_result": {
        "description": "Exactly named conversation result",
        "container": "conversation_list",
        "signals": [
          {"kind": "role_name", "role": "link", "name": {"param": "query"}, "required": true},
          {"kind": "attribute", "name": "data-testid", "value": "conversation-row"},
          {"kind": "text", "value": {"param": "query"}}
        ],
        "cssFallback": "a[data-testid=\"conversation-row\"]"
      },
      "conversation": {
        "description": "Currently open conversation",
        "container": "inbox",
        "signals": [
          {"kind": "role_name", "role": "region", "name": "Conversation"},
          {"kind": "attribute", "name": "data-testid", "value": "conversation"}
        ],
        "cssFallback": "[data-testid=\"conversation\"]"
      },
      "conversation_identity": {
        "description": "Stable conversation identity shown in its header",
        "container": "conversation",
        "signals": [
          {"kind": "label", "value": "Conversation identity"},
          {"kind": "attribute", "name": "data-testid", "value": "conversation-identity"}
        ],
        "cssFallback": "[data-testid=\"conversation-identity\"]"
      },
      "composer": {
        "description": "Message composer shared by reply and note modes",
        "container": "conversation",
        "signals": [
          {"kind": "role_name", "role": "textbox", "name": "Message"},
          {"kind": "label", "value": "Message"},
          {"kind": "attribute", "name": "data-testid", "value": "composer-text-area"}
        ],
        "cssFallback": "[data-testid=\"composer-text-area\"]"
      },
      "mode_menu": {
        "description": "Message type button displaying Reply or Note",
        "container": "conversation",
        "signals": [
          {"kind": "role_name", "role": "button", "name": "Message type"},
          {"kind": "attribute", "name": "data-testid", "value": "composer-mode"}
        ],
        "cssFallback": "[data-testid=\"composer-mode\"]"
      },
      "reply_mode": {
        "description": "Reply option in the message type menu",
        "container": "conversation",
        "signals": [
          {"kind": "role_name", "role": "menuitem", "name": "Reply", "required": true},
          {"kind": "attribute", "name": "data-testid", "value": "composer-mode-reply"}
        ],
        "cssFallback": "[data-testid=\"composer-mode-reply\"]"
      },
      "note_mode": {
        "description": "Internal note option",
        "container": "conversation",
        "signals": [
          {"kind": "role_name", "role": "menuitem", "name": "Note", "required": true},
          {"kind": "attribute", "name": "data-testid", "value": "composer-mode-note"}
        ],
        "cssFallback": "[data-testid=\"composer-mode-note\"]"
      },
      "send": {
        "description": "Send customer reply",
        "container": "conversation",
        "signals": [
          {"kind": "role_name", "role": "button", "name": "Send", "required": true},
          {"kind": "text", "value": "Send"},
          {"kind": "attribute", "name": "data-testid", "value": "composer-send"}
        ],
        "cssFallback": "button[data-testid=\"composer-send\"]"
      },
      "note_send": {
        "description": "Add internal note",
        "container": "conversation",
        "signals": [
          {"kind": "role_name", "role": "button", "name": "Add note", "required": true},
          {"kind": "attribute", "name": "data-testid", "value": "composer-add-note"}
        ],
        "cssFallback": "button[data-testid=\"composer-add-note\"]"
      },
      "reply_log": {
        "description": "Persisted replies, excluding the composer",
        "container": "conversation",
        "signals": [
          {"kind": "role_name", "role": "log", "name": "Replies"},
          {"kind": "attribute", "name": "data-testid", "value": "reply-log"}
        ],
        "cssFallback": "[data-testid=\"reply-log\"]"
      },
      "note_log": {
        "description": "Persisted internal notes, excluding the composer",
        "container": "conversation",
        "signals": [
          {"kind": "role_name", "role": "log", "name": "Internal notes"},
          {"kind": "attribute", "name": "data-testid", "value": "note-log"}
        ],
        "cssFallback": "[data-testid=\"note-log\"]"
      }
    },
    "verbs": {
      "reply": {
        "description": "Send a customer reply in the current conversation.",
        "params": {
          "text": {
            "type": "string",
            "description": "Reply body",
            "required": true,
            "sensitive": true,
            "allowSecret": false,
            "minLength": 1,
            "maxLength": 20000
          }
        },
        "sensitive": true,
        "identityElements": ["conversation_identity"],
        "guards": [
          {"tool": "read_field_value", "element": "composer", "path": "value", "op": "equals", "value": ""}
        ],
        "steps": [
          {
            "key": "open_mode", "tool": "click_element", "element": "mode_menu",
            "args": {}, "sensitive": false,
            "after": [{"tool": "resolve_target", "element": "reply_mode", "path": "unique", "op": "equals", "value": true}]
          },
          {
            "key": "select_reply", "tool": "click_element", "element": "reply_mode",
            "args": {}, "sensitive": false,
            "after": [{"tool": "read_field_value", "element": "mode_menu", "path": "value", "op": "equals", "value": "Reply"}]
          },
          {
            "key": "type_reply", "tool": "type_text", "element": "composer",
            "args": {"text": {"param": "text"}, "mode": "replace"}, "sensitive": false,
            "after": [{"tool": "read_field_value", "element": "composer", "path": "value", "op": "equals", "value": {"param": "text"}}]
          },
          {
            "key": "send_reply", "tool": "click_element", "element": "send",
            "args": {}, "sensitive": true,
            "before": [
              {"tool": "read_field_value", "element": "mode_menu", "path": "value", "op": "equals", "value": "Reply"},
              {"tool": "read_field_value", "element": "composer", "path": "value", "op": "equals", "value": {"param": "text"}}
            ],
            "after": [
              {"tool": "get_page_text", "element": "reply_log", "path": "text", "op": "newIncludes", "value": {"param": "text"}},
              {"tool": "read_field_value", "element": "composer", "path": "value", "op": "equals", "value": ""}
            ]
          },
          {
            "key": "verify_reply",
            "checks": [{"tool": "read_field_value", "element": "mode_menu", "path": "value", "op": "equals", "value": "Reply"}]
          }
        ],
        "postconditions": [
          {"tool": "get_page_text", "element": "reply_log", "path": "text", "op": "newIncludes", "value": {"param": "text"}},
          {"tool": "read_field_value", "element": "composer", "path": "value", "op": "equals", "value": ""}
        ]
      },
      "add_note": {
        "description": "Add an internal note to the current conversation.",
        "params": {
          "text": {
            "type": "string",
            "description": "Internal note body",
            "required": true,
            "sensitive": true,
            "allowSecret": false,
            "minLength": 1,
            "maxLength": 20000
          }
        },
        "sensitive": true,
        "identityElements": ["conversation_identity"],
        "guards": [
          {"tool": "read_field_value", "element": "composer", "path": "value", "op": "equals", "value": ""}
        ],
        "steps": [
          {
            "key": "open_mode", "tool": "click_element", "element": "mode_menu",
            "args": {}, "sensitive": false,
            "after": [{"tool": "resolve_target", "element": "note_mode", "path": "unique", "op": "equals", "value": true}]
          },
          {
            "key": "select_note", "tool": "click_element", "element": "note_mode",
            "args": {}, "sensitive": false,
            "after": [{"tool": "read_field_value", "element": "mode_menu", "path": "value", "op": "equals", "value": "Note"}]
          },
          {
            "key": "type_note", "tool": "type_text", "element": "composer",
            "args": {"text": {"param": "text"}, "mode": "replace"}, "sensitive": false,
            "after": [{"tool": "read_field_value", "element": "composer", "path": "value", "op": "equals", "value": {"param": "text"}}]
          },
          {
            "key": "save_note", "tool": "click_element", "element": "note_send",
            "args": {}, "sensitive": true,
            "before": [
              {"tool": "read_field_value", "element": "mode_menu", "path": "value", "op": "equals", "value": "Note"},
              {"tool": "read_field_value", "element": "composer", "path": "value", "op": "equals", "value": {"param": "text"}}
            ],
            "after": [
              {"tool": "get_page_text", "element": "note_log", "path": "text", "op": "newIncludes", "value": {"param": "text"}},
              {"tool": "read_field_value", "element": "composer", "path": "value", "op": "equals", "value": ""}
            ]
          },
          {
            "key": "verify_note",
            "checks": [{"tool": "read_field_value", "element": "mode_menu", "path": "value", "op": "equals", "value": "Note"}]
          }
        ],
        "postconditions": [
          {"tool": "get_page_text", "element": "note_log", "path": "text", "op": "newIncludes", "value": {"param": "text"}},
          {"tool": "read_field_value", "element": "composer", "path": "value", "op": "equals", "value": ""}
        ]
      },
      "open_conversation": {
        "description": "Search and open one exactly named conversation.",
        "params": {
          "query": {
            "type": "string",
            "description": "Exact accessible conversation result name",
            "required": true,
            "sensitive": true,
            "allowSecret": false,
            "minLength": 1,
            "maxLength": 240
          }
        },
        "sensitive": false,
        "identityElements": [],
        "guards": [
          {"tool": "resolve_target", "element": "conversation_list", "path": "unique", "op": "equals", "value": true}
        ],
        "steps": [
          {
            "key": "search_conversation", "tool": "type_text", "element": "search",
            "args": {"text": {"param": "query"}, "mode": "replace"}, "sensitive": false,
            "after": [{"tool": "read_field_value", "element": "search", "path": "value", "op": "equals", "value": {"param": "query"}}]
          },
          {
            "key": "open_result", "tool": "click_element", "element": "conversation_result",
            "args": {}, "sensitive": false,
            "after": [{"tool": "read_field_value", "element": "conversation_identity", "path": "value", "op": "equals", "value": {"param": "query"}}]
          }
        ],
        "postconditions": [
          {"tool": "read_field_value", "element": "conversation_identity", "path": "value", "op": "equals", "value": {"param": "query"}}
        ]
      }
    }
  },
  "local": {
    "revision": 1,
    "status": "proposed",
    "provenance": {
      "source": "agent",
      "createdAt": "2026-10-08T12:00:00Z",
      "sessionId": "example-session",
      "observedOrigin": "https://app.intercom.com",
      "reason": "Fixture-backed example; live descriptors require capture."
    },
    "approval": null,
    "revisionHistory": [
      {"revision": 1, "at": "2026-10-08T12:00:00Z", "decision": "proposed"}
    ]
  }
}
```

`open_conversation(query)` deliberately stops on partial or duplicate matches. The agent can inspect results and supply an exact result name without storing a “first match” rule.

**3. Resolution algorithm**

Extend `resolve_target` with a versioned descriptor form while retaining the existing exact-target behavior.

1. **Authorize and bind.** Verify active revision/digest, explicit tab, session/provider binding, plugin site scope, and frame scope. Independently apply normal origin policy.
2. **Resolve frame and container.** Resolve the declared frame uniquely, then recursively resolve containers. Never broaden to another frame or a global search.
3. **Enumerate candidates.** Use the structural index and open shadow roots within that scope. Require complete enumeration; retain bounded node/container limits.
4. **Evaluate literal signals.** Normalize whitespace for names, labels, and text. Attribute comparisons remain exact. `required` signals are hard constraints.
5. **Rank evidence using fixed `v1` weights:**

| Independent signal family | Points |
|---|---:|
| Stable attribute | 50 |
| Role plus accessible name | 40 |
| Associated label | 30 |
| Exact visible text | 25 |
| CSS fallback | 10 |

Cap the score at 100. Multiple attributes do not multiply the attribute-family score. Correlated evidence—such as `aria-label`, accessible name, and label derived from that same attribute—counts once. CSS duplicating a test-id adds no independent evidence.

Accept only when:

- score ≥70;
- at least two independent non-CSS families agree;
- a stable attribute or role/name anchor supports the candidate;
- runner-up margin ≥20;
- no conflicting strong signals identify different candidates;
- the action’s required state—visible, enabled, editable, or appropriate control type—is satisfied.

These are deterministic evidence thresholds, not probabilities. Multiple plausible candidates return `ELEMENT_AMBIGUOUS`; conflicting signals return `ELEMENT_SIGNAL_CONFLICT`. CSS alone never authorizes an action.

**Caching:** cache candidate enumeration per provider/context/tab/document/frame, descriptor digest, bound parameters, and index revision. Re-read semantics and actionability before each use. Invalidate on navigation, frame replacement, DOM mutation, context reset, revision change, or disconnected nodes. Preserve the current index’s rule that authorization and field values are never cached. `extension/page-index.js:1`, `:53`, `:81`.

For mutations, validate document identity, plugin scope, and handle freshness again inside the provider immediately before dispatch. A broker-side check followed by an awaited action is insufficient against navigation races.

**Healing:** return bounded, masked candidate evidence and the failing descriptor. The agent rediscovers the element and proposes a replacement. No automatic descriptor mutation, fallback widening, or replay of an uncertain write. A post-dispatch failure enters `needs_review`; healing cannot prove whether that write occurred.

**4. Agent authoring flow**

| MCP tool | Contract |
|---|---|
| `list_site_plugins` / `get_site_plugin` | Read definitions, revision status, and review summaries. |
| `propose_site_plugin(definition, baseRevision?)` | Validate and create an immutable proposal. Existing plugins require compare-and-swap against `baseRevision`. |
| `propose_site_element(pluginId, name, tabId, elementId, frameId?, baseRevision, reason)` | Capture a descriptor from a fresh found element and propose an updated revision. |
| `propose_site_verb(pluginId, name, verb, baseRevision, reason)` | Validate references, parameters, steps, and checks; propose an updated revision. |
| `test_site_verb(pluginId, revision, verb, params, tabId)` | Read-only plan validation and currently reachable target resolution. |
| `list_site_verbs(tabId)` | Return relevant, active, runnable verbs and their parameter schemas. |
| `run_site_verb(...)` | Execute an approved revision on an explicit session tab. |

Typical flow:

1. Agent finds the composer using existing discovery.
2. `propose_site_element` resolves that exact handle in the same document/frame.
3. Trusted capture code reads role/name, label sources, stable attributes, container ancestry, and a CSS fallback.
4. Broker records observed origin/document evidence, masks sensitive data, and creates a proposal.
5. Agent captures send/mode/list controls, proposes verbs, and tests the plan.
6. User reviews and approves in the extension.
7. Agent discovers and runs the approved verb next time.

Capture must verify that the descriptor resolves back to the original node. Omit field contents, customer text, and unrelated attributes by default. Accessibility-only handles that lack enough portable DOM evidence return `CAPTURE_INSUFFICIENT_EVIDENCE`.

The optional **Pick element** button uses the same capture path. Its overlay consumes the selection click, supports Escape, and submits a proposal. Selection never constitutes activation. The prior picker already provides overlay installation and captured-click handling. `prior-art/site-modifier-5.8.0/src/content/picker.ts:61`, `:231`.

**Dry run limitations:** never click, type, focus, navigate, execute scripts, or invoke native tools. Report future controls as `deferred_until_step`, rather than pretending to simulate a menu opening. Postconditions are structurally checked but marked untested. Target discovery may assign BrowserCTRL’s existing internal handle attribute, as current resolution does. `extension/background.js:4257`.

**5. User approval UX**

Add a **Site plugins** tab to the side panel:

- **Scope:** normalized origins/hosts, wildcard coverage, frame origins, and “covers every path on this origin.”
- **Elements:** named descriptor, all signals, required constraints, container/frame hierarchy, CSS fallback, and recent resolution evidence.
- **Verbs:** parameter types, exact action arguments, guards, identity pins, before/after checks, final postconditions, and sensitive steps.
- **Updates:** structured before/after diff, affected verbs, scope changes, and signals weakened or removed.
- **Provenance:** proposing session, source, observation time, parent revision, reason, and dry-run limitations.

Use plain text rendering for page-derived descriptions; the current panel’s helper already uses `textContent`. `extension/sidepanel.js:5`.

**Approve** activates exactly the displayed definition digest. **Reject** archives the proposal without replacing an active revision. **Disable** revokes the active pointer and prevents subsequent steps from starting. Previously dispatched work may finish. Re-enabling and restoring require UI approval of an exact revision.

**Choose broker-side approval storage**, with the extension as its sole approval authority:

- Definitions and state live in the broker store.
- Approval uses a dedicated `SITE_PLUGIN_ADMIN` transport, accepted only from the current authenticated real extension connection.
- The extension accepts approval messages only from its allowlisted side-panel/options URLs, with a trusted UI interaction and a short-lived review nonce bound to revision/digest.
- MCP clients and headless providers have no approval operation. Reject forged approval fields and unexpected administration messages.
- Broker creates the receipt, timestamp, and active pointer; definitions cannot create them.

The current scripts switch uses an options confirmation and `scriptsAcknowledgedAt` stored in extension storage. That establishes local UI intent but does not bind approval to immutable content. `extension/options.js:227`, `:238`; `extension/background.js:249`.

The existing extension-page sender check and authenticated extension transport are useful foundations. They need explicit provider and operation restrictions for plugins. `extension/background.js:11678`; `broker/src/extensionLink.js:179`, `:207`, `:305`.

“Agents cannot forge approval” applies to the BrowserCTRL tool/transport boundary. Arbitrary same-account filesystem access is outside the repository’s existing trust boundary; its handshake documentation says so explicitly. `broker/src/handshake.js:4`. Protect against changed definition files by rechecking their approved digest; do not claim protection against a hostile process rewriting the entire application and ledger.

**6. Exposure, execution, and headless sessions**

**Exposure:** start with the generic pair. Return qualified catalog names such as `intercom.reply`; reserve MCP aliases such as `site_intercom_reply` for optional later exposure.

This avoids choosing one global “current site” across several tabs. `list_site_verbs(tabId)` filters against the explicit tab’s observed origin, active revisions, and effective provider capabilities. Authoring tools remain broker-local; runnable verbs require every constituent action and resolver capability.

Use 2.53 notifications when provider changes alter runner availability. Add a catalog revision to status/notifier state. If optional named tools are enabled later, include the selected session tab’s site and exposed-tool digest in that notification key. The current notifier only considers provider, binding revision, and capabilities. `mcp-server/src/providerTools.js:50`.

**Execution:** broker-side, sharing automation journaling/check machinery and dispatching through the normal command path. `executeAutomationCommand` already routes broker automation calls through command, lease, and recording checks. `broker/src/clientLink.js:313`.

The plugin runner must:

- use the requesting session/context and its existing lease;
- pin revision, parameter binding, provider/context generation, tab, document, origin, and declared identity values;
- serialize runs per tab and hold session execution admission for the run;
- recheck activation, scope, identity, and gates before each mutation;
- compile element references into fresh IDs; read tools receive runtime IDs or generated scoped selectors;
- require successful after-checks and final postconditions;
- persist before dispatch and reconcile uncertain actions without replay;
- never derive `confirmSensitive` from plugin activation or `sensitive: true`.

Identity-pinned verbs stop if the conversation/account changes. Navigation verbs may move within approved site scope, but link destinations must be checked before clicking and scope rechecked afterward.

Illustrative result:

```json
{
  "success": true,
  "runId": "run-123",
  "pluginId": "intercom",
  "revision": 3,
  "verb": "reply",
  "state": "completed",
  "completedSteps": 5,
  "verified": true,
  "effects": ["typed_text", "sent_reply"]
}
```

Illustrative failure:

```json
{
  "success": false,
  "code": "ELEMENT_AMBIGUOUS",
  "state": "blocked",
  "runId": "run-123",
  "stepKey": "send_reply",
  "element": "send",
  "dispatched": false,
  "healingAllowed": true,
  "diagnostic": {
    "candidateCount": 2,
    "candidates": []
  }
}
```

After a dispatched action, return `state: "needs_review"`, `dispatched: true`, and `uncertainAction`; do not offer an automatic retry. Provide `get_site_verb_run` and pause/cancel controls for longer runs. Mask parameters, diagnostics, and journal events; page-derived evidence retains the MCP untrusted-content envelope. The current server already distinguishes page-sourced results from trusted bridge state. `mcp-server/index.js:11`, `:1550`.

**Headless:** initially expose catalog/authoring storage operations, but report Intercom verbs unavailable. The current provider advertises DOM actions but omits `resolve_target`, and the automation runner rejects non-real providers. `headless-provider/index.js:19`; `broker/src/automation.js:297`.

Later execution requires resolver/capture parity and plugin gate enforcement against the effective headless context. Do not switch providers or create a new browser context silently. Plugin approval remains installation-local and independent of the in-progress profile slice.

**WebMCP:** reserve a common catalog record:

```text
name, title, inputSchema, source, origin, revision, effects, availability
```

Chrome’s current API uses `document.modelContext`, with registration, discovery, invocation, and tool-change events; HTML forms can also declare tools. Keep browser-specific discovery behind a capability adapter. [Chrome imperative API](https://developer.chrome.com/docs/ai/webmcp/imperative-api), [Chrome declarative API](https://developer.chrome.com/docs/ai/webmcp/declarative-api).

Prefer a relevant native tool in discovery, while keeping its `source: "webmcp"` visible. Native tool metadata is page-authored: require user approval of origin/name/schema and applicable execution consent. **Never silently replace an approved local verb with a same-named native tool**, and never fall back to local sending after an uncertain native invocation.

**7. Storage and sharing**

Add configurable `plugins`, defaulting to `~/.browserctrl/site-plugins`:

```text
site-plugins/
  definitions/<id>/<revision>.json
  proposals/<proposal-id>.json
  state/<id>.json
  runs/<run-id>.json
```

Keep immutable definition revisions, an atomic active pointer, approval receipts, and decision history. Reuse protected directory/file modes and atomic replacement patterns from flow/storage writes. `broker/src/flowStore.js:149`; `broker/src/storageSettings.js:29`.

Portable bundle:

```json
{
  "format": "browserctrl-site-plugin-bundle",
  "bundleVersion": 1,
  "digest": "<SHA-256 of canonical definition JSON>",
  "definition": {}
}
```

Export only definitions. Exclude approval state, local history, sessions, tab/frame IDs, observed customer data, run parameters, and secrets. Review literals before sharing.

Imports always create proposals. Ignore or reject supplied local approval metadata. Digest verifies integrity, not authorship—the existing automation bundle already makes that distinction. `broker/src/automation.js:551`, `:558`.

Use three separate versions:

- `schemaVersion`: parser contract;
- `version`: author-facing semantic version;
- broker `revision`: monotonically increasing local revision.

Updates require `baseRevision`; concurrent stale proposals cannot overwrite newer work. Active content stays unchanged while an update awaits approval. Restores also land as proposals.

**8. Security analysis**

| Threat | Mitigation |
|---|---|
| Page prompt injection induces a malicious proposal | Treat observed text and native metadata as untrusted. Agent tools can only propose. Review displays actual scope, descriptors, arguments, checks, and effects; page instructions never authorize activation. |
| Declarative verb exfiltrates data | V1 has no fetch, network, arbitrary navigation, filesystem, output-to-input binding, loops, or scripts. Parameters supply action data; read results cannot feed later writes. Display literal destinations and recipient identity. |
| Sending sensitive text through an allowed site | Origin policy cannot determine whether a recipient is appropriate. Mark communications consequential, preview bound conversation and parameters, and require operation consent. Do not represent masking as exfiltration prevention. |
| Typing a secret into another site/frame | Preserve late substitution and actual-target frame-origin checks; additionally bind plugin scope/document and parameter permission. Existing guards check the targeted document’s URL. `extension/background.js:9881`; `broker/src/sitePatterns.js:69`. |
| Plugin-update hijack | Immutable revisions, compare-and-swap proposals, structured diffs, exact digest approval, no inherited approval, no automatic updates. Check active pointer/digest before every next action. |
| Ambiguous or repurposed control | Scoped enumeration, independent evidence thresholds, conflict rejection, mutation invalidation, and immediate handle/document revalidation. Existing handles already detect repurposing. `extension/page-index.js:81`. |
| Wrong conversation or draft loss | Pin conversation identity; require empty composer before replacement; verify reply/note mode and body immediately before send. |
| Pause, recording, or origin-policy bypass | Dispatch every action through normal gates and repeat plugin checks inside the provider. Existing extension checks enforce pause, recording protection, and frame-aware origin policy. `extension/background.js:9437`, `:9724`, `:9749`, `:9870`. |
| Activation interpreted as sensitive consent | Separate plugin approval from run approval. Preserve fresh sensitive-action requirements; never synthesize confirmation from the definition. Existing gate distinguishes ask/ask-once/bypass. `extension/background.js:10070`. |
| JavaScript escape hatch | V1 disallows it. Future audited references require independent script opt-in and actual frame/site permission. Existing script gates check both enablement and site scope. `extension/background.js:9447`, `:11169`. |
| Duplicate send after timeout/restart | Journal before dispatch; inspect postconditions; uncertain writes require reconciliation. Never restart a verb automatically after healing. |
| Portable bundle leaks customer data | Definition-only exports; capture omits field values/customer text; sensitive runtime parameters omitted from durable journals. Reconciliation after restart may require resupplying parameters. |
| Native tool spoofs a trusted verb | Distinct source/origin identity, reviewed schema fingerprint, no silent substitution, outputs quarantined, no automatic fallback after invocation. |
| Oversized or malicious schema | Closed object schemas, fixed tools/checks, bounded sizes/depth/steps, safe IDs/paths, no regex selectors or recursive execution. |

**9. Implementation slices**

LOC estimates include implementation and focused offline tests.

| Slice | Scope and files | Rough LOC | Offline acceptance |
|---|---|---:|---|
| **1 — Intercom end to end** | New `broker/src/sitePluginSchema.js`, `sitePluginStore.js`, `sitePluginRunner.js`; extend `broker/index.js`, `clientLink.js`, `extensionLink.js`, `storageSettings.js`, `extension/background.js`, `extension/sidepanel.*`, `mcp-server/index.js`, `providerTools.js`. Add local Intercom fixture. | 2,400–3,300 | Agent captures found handles, proposes the full plugin, and receives non-mutating test results. MCP cannot activate it. UI approval enables catalog discovery and all three fixture verbs. Wrong mode/record/origin, ambiguity, recording protection, pause, unapproved revision, and sensitive confirmation block correctly. Interrupted send is never repeated. |
| **2 — Repair and sharing** | Extend store/schema/UI; new descriptor-capture helper and picker module; plugin import/export/history tools; options storage setting; fixture drift tests. | 1,000–1,500 | DOM drift produces a repair proposal. Active revision remains unchanged until approval. Stale concurrent updates fail. Picker captures without page action. Imports with forged active metadata remain proposed. Export excludes receipts, runtime values, and private evidence. |
| **3 — Headless parity** | Shared resolver policy; `headless-provider/src/elements.js`, `executor.js`, `index.js`; broker runner/session admission; provider filtering and notification tests. | 1,200–1,800 | Same fixture outcomes in isolated contexts. Missing capability blocks before mutation. Cross-context handles fail. Scope, pause, sensitive, and secret guards pass parity tests. Provider/context changes invalidate runs and update discovery. No dependency on automatic profile creation. |
| **4 — Native WebMCP adapter** | New extension adapter/catalog module; broker native-tool approval records; MCP catalog/notifier integration; fixture pages exposing native tools. | 700–1,100 | Feature absence is harmless. Native tools appear with source/origin/schema. Approved native tools receive discovery preference. Schema changes require review. Cross-origin tools require explicit permission. Invocation failure never causes an automatic local send. |

Slice 1 must include multi-signal resolution, descriptor capture from an existing ID, real UI activation, generic execution, and crash reconciliation. A schema/store-only slice would not deliver the requested value.

Offline acceptance establishes implementation behavior. Live Intercom descriptor capture and supervised verification are still needed before presenting an Intercom bundle as production-ready.

**10. Open decisions for the operator**

| Decision | Recommendation |
|---|---|
| Generic runner or per-site MCP tools? | Generic pair initially. Offer bounded named-tool exposure later using the same catalog and notification machinery. |
| Approval granularity? | Whole immutable plugin revision, with affected-element/verb diffs. Partial activation introduces dependency and review complexity. |
| Sensitive communications consent? | Activation approves the reusable procedure. Sending remains a separately authorized operation; show the bound conversation and body preview. |
| Account-specific restrictions? | Start with origin scope plus runtime account/record identity pins. Add optional reviewed workspace eligibility checks when users need account-specific plugins. |
| JavaScript-dependent verbs? | Exclude from v1. Later permit only audited user-owned references with independent site script opt-in. |
| What stays active during healing? | Preserve the last approved revision while the repair is proposed. Block the failed run; never continue it with unapproved descriptors. |
| Native WebMCP preference? | Prefer reviewed native tools in discovery. Require explicit source selection; do not rewrite existing approved verbs automatically. |
| Meaning of `open_conversation(query)`? | Search text, then require one exact accessible result name. Return candidates for refinement when ambiguous. |
| Scope of the approval guarantee? | Enforce through BrowserCTRL APIs and extension UI, within the existing same-account trust boundary. Stronger protection against arbitrary local agent code requires a separate privilege boundary. |
**11. Ratified decisions (operator, 2026-10-08)**

| Decision | Ruling |
|---|---|
| Generic runner or per-site MCP tools | **Generic pair first:** `list_site_verbs(tabId)` and `run_site_verb`. Named per-site tools may be added later on the same catalog. |
| Sensitive-communications consent | **Plugin approval covers the verb's send steps.** Approving an exact plugin revision authorizes its runs, so no per-run confirmation is needed. Every runtime guard still applies: identity pins, empty-composer guard, before/after checks, postconditions, origin policy, pause, recording protection and secret guards. The extension's destructive-action gate still applies to any control its patterns match, according to the user's gate mode. Plugin approval never synthesizes `confirmSensitive` for those gate matches. |
| Approval granularity | Whole immutable plugin revision, with element and verb diffs (recommendation accepted). |
| Account-specific restrictions | Origin scope plus runtime identity pins in v1 (accepted). |
| JavaScript-dependent verbs | Excluded from v1 (accepted). |
| What stays active during healing | The last approved revision; the failed run is blocked (accepted). |
| Native WebMCP preference | Prefer reviewed native tools in discovery, with no silent replacement (accepted). |
| `open_conversation(query)` | Exact single match; return candidates when ambiguous (accepted). |
| Delivery | One PR per slice, in the order of section 9. Implementation lanes use codex `gpt-6.1-sol` (high) or `gpt-6-astra` (low/medium), with Claude review and tests before merge. |
