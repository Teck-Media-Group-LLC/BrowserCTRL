import { createHash } from 'node:crypto';
import { normalizeSitePattern } from './sitePatterns.js';

// Ratified v1 schema; local state is never accepted by definition APIs.
const schema = {
  "$defs": {
    "name": {
      "type": "string",
      "pattern": "^[a-z][a-z0-9_]{0,47}$"
    },
    "text": {
      "type": "string",
      "minLength": 1,
      "maxLength": 1000
    },
    "value": {
      "oneOf": [
        {
          "type": "string",
          "maxLength": 20000
        },
        {
          "type": "number"
        },
        {
          "type": "boolean"
        },
        {
          "type": "object",
          "required": [
            "param"
          ],
          "additionalProperties": false,
          "properties": {
            "param": {
              "$ref": "#/$defs/name"
            }
          }
        }
      ]
    },
    "siteScope": {
      "type": "array",
      "minItems": 1,
      "maxItems": 20,
      "uniqueItems": true,
      "items": {
        "$ref": "#/$defs/text"
      }
    },
    "frame": {
      "oneOf": [
        {
          "type": "object",
          "required": [
            "kind"
          ],
          "additionalProperties": false,
          "properties": {
            "kind": {
              "const": "top"
            }
          }
        },
        {
          "type": "object",
          "required": [
            "kind",
            "selector",
            "siteScope"
          ],
          "additionalProperties": false,
          "properties": {
            "kind": {
              "const": "iframe"
            },
            "selector": {
              "$ref": "#/$defs/text"
            },
            "siteScope": {
              "$ref": "#/$defs/siteScope"
            }
          }
        }
      ]
    },
    "signal": {
      "type": "object",
      "properties": {
        "required": {
          "type": "boolean",
          "default": false
        }
      },
      "oneOf": [
        {
          "required": [
            "kind",
            "role",
            "name"
          ],
          "properties": {
            "kind": {
              "const": "role_name"
            },
            "role": {
              "$ref": "#/$defs/text"
            },
            "name": {
              "$ref": "#/$defs/value"
            }
          }
        },
        {
          "required": [
            "kind",
            "value"
          ],
          "properties": {
            "kind": {
              "enum": [
                "label",
                "text"
              ]
            },
            "value": {
              "$ref": "#/$defs/value"
            }
          }
        },
        {
          "required": [
            "kind",
            "name",
            "value"
          ],
          "properties": {
            "kind": {
              "const": "attribute"
            },
            "name": {
              "type": "string",
              "pattern": "^(data-(?!browserctrl)[A-Za-z0-9:_-]+|aria-[A-Za-z0-9:_-]+|id|name|type|autocomplete|title|role)$"
            },
            "value": {
              "$ref": "#/$defs/text"
            }
          }
        },
        {
          "required": [
            "kind",
            "role"
          ],
          "properties": {
            "kind": {
              "const": "structural"
            },
            "role": {
              "enum": [
                "textbox",
                "button",
                "combobox",
                "searchbox",
                "menuitem",
                "menuitemradio",
                "option",
                "link"
              ]
            },
            "editable": {
              "type": "boolean"
            },
            "haspopup": {
              "enum": [
                "menu",
                "listbox",
                "tree",
                "grid",
                "dialog",
                "true"
              ]
            }
          }
        }
      ],
      "unevaluatedProperties": false
    },
    "element": {
      "type": "object",
      "required": [
        "description",
        "container",
        "signals"
      ],
      "additionalProperties": false,
      "properties": {
        "description": {
          "$ref": "#/$defs/text"
        },
        "container": {
          "oneOf": [
            {
              "type": "null"
            },
            {
              "$ref": "#/$defs/name"
            }
          ]
        },
        "frame": {
          "$ref": "#/$defs/frame"
        },
        "anchor": {
          "type": "boolean"
        },
        "signals": {
          "type": "array",
          "minItems": 1,
          "maxItems": 10,
          "items": {
            "$ref": "#/$defs/signal"
          }
        },
        "cssFallback": {
          "$ref": "#/$defs/text"
        }
      }
    },
    "parameter": {
      "type": "object",
      "required": [
        "type",
        "description",
        "required",
        "sensitive",
        "allowSecret"
      ],
      "additionalProperties": false,
      "properties": {
        "type": {
          "enum": [
            "string",
            "number",
            "integer",
            "boolean"
          ]
        },
        "description": {
          "$ref": "#/$defs/text"
        },
        "required": {
          "type": "boolean"
        },
        "sensitive": {
          "type": "boolean"
        },
        "allowSecret": {
          "type": "boolean"
        },
        "default": {
          "type": [
            "string",
            "number",
            "boolean"
          ]
        },
        "enum": {
          "type": "array",
          "minItems": 1,
          "maxItems": 50,
          "uniqueItems": true,
          "items": {
            "type": [
              "string",
              "number",
              "boolean"
            ]
          }
        },
        "minLength": {
          "type": "integer",
          "minimum": 0
        },
        "maxLength": {
          "type": "integer",
          "minimum": 1,
          "maximum": 20000
        },
        "minimum": {
          "type": "number"
        },
        "maximum": {
          "type": "number"
        }
      }
    },
    "check": {
      "type": "object",
      "required": [
        "tool",
        "element",
        "path",
        "op"
      ],
      "additionalProperties": false,
      "properties": {
        "tool": {
          "enum": [
            "resolve_target",
            "read_field_value",
            "get_page_text",
            "inspect_element"
          ]
        },
        "element": {
          "$ref": "#/$defs/name"
        },
        "path": {
          "type": "string",
          "pattern": "^[A-Za-z][A-Za-z0-9_.]{0,99}$"
        },
        "op": {
          "enum": [
            "equals",
            "includes",
            "excludes",
            "exists",
            "newIncludes"
          ]
        },
        "value": {
          "$ref": "#/$defs/value"
        }
      },
      "allOf": [
        {
          "if": {
            "properties": {
              "op": {
                "const": "exists"
              }
            }
          },
          "then": {
            "not": {
              "required": [
                "value"
              ]
            }
          },
          "else": {
            "required": [
              "value"
            ]
          }
        }
      ]
    },
    "checks": {
      "type": "array",
      "maxItems": 10,
      "items": {
        "$ref": "#/$defs/check"
      }
    },
    "nonemptyChecks": {
      "allOf": [
        {
          "$ref": "#/$defs/checks"
        },
        {
          "minItems": 1
        }
      ]
    },
    "call": {
      "oneOf": [
        {
          "properties": {
            "tool": {
              "const": "click_element"
            },
            "args": {
              "type": "object",
              "additionalProperties": false,
              "properties": {
                "inputMode": {
                  "enum": [
                    "trusted",
                    "synthetic"
                  ]
                }
              }
            }
          }
        },
        {
          "properties": {
            "tool": {
              "const": "type_text"
            },
            "args": {
              "type": "object",
              "required": [
                "text",
                "mode"
              ],
              "additionalProperties": false,
              "properties": {
                "text": {
                  "$ref": "#/$defs/value"
                },
                "mode": {
                  "enum": [
                    "replace",
                    "append"
                  ]
                },
                "inputMode": {
                  "enum": [
                    "trusted",
                    "synthetic"
                  ]
                }
              }
            }
          }
        },
        {
          "properties": {
            "tool": {
              "const": "press_key"
            },
            "args": {
              "type": "object",
              "required": [
                "key"
              ],
              "additionalProperties": false,
              "properties": {
                "key": {
                  "$ref": "#/$defs/text"
                },
                "inputMode": {
                  "enum": [
                    "trusted",
                    "synthetic"
                  ]
                }
              }
            }
          }
        },
        {
          "properties": {
            "tool": {
              "const": "set_checkbox"
            },
            "args": {
              "type": "object",
              "required": [
                "checked"
              ],
              "additionalProperties": false,
              "properties": {
                "checked": {
                  "$ref": "#/$defs/value"
                }
              }
            }
          }
        },
        {
          "properties": {
            "tool": {
              "const": "select_option"
            },
            "args": {
              "type": "object",
              "required": [
                "value"
              ],
              "additionalProperties": false,
              "properties": {
                "value": {
                  "$ref": "#/$defs/value"
                }
              }
            }
          }
        },
        {
          "properties": {
            "tool": {
              "const": "wait_for_text"
            },
            "args": {
              "type": "object",
              "required": [
                "text",
                "timeoutMs"
              ],
              "additionalProperties": false,
              "properties": {
                "text": {
                  "$ref": "#/$defs/value"
                },
                "timeoutMs": {
                  "type": "integer",
                  "minimum": 100,
                  "maximum": 10000
                }
              }
            }
          }
        },
        {
          "properties": {
            "tool": {
              "const": "wait_for_selector"
            },
            "args": {
              "type": "object",
              "required": [
                "timeoutMs"
              ],
              "additionalProperties": false,
              "properties": {
                "timeoutMs": {
                  "type": "integer",
                  "minimum": 100,
                  "maximum": 10000
                }
              }
            }
          }
        }
      ]
    },
    "action": {
      "type": "object",
      "required": [
        "key",
        "tool",
        "element",
        "args",
        "sensitive",
        "after"
      ],
      "properties": {
        "key": {
          "$ref": "#/$defs/name"
        },
        "element": {
          "$ref": "#/$defs/name"
        },
        "sensitive": {
          "type": "boolean"
        },
        "before": {
          "$ref": "#/$defs/checks"
        },
        "after": {
          "$ref": "#/$defs/nonemptyChecks"
        },
        "waitMs": {
          "type": "integer",
          "minimum": 100,
          "maximum": 10000
        },
        "optional": {
          "type": "boolean"
        },
        "when": {
          "type": "object",
          "required": [
            "element",
            "state"
          ],
          "additionalProperties": false,
          "properties": {
            "element": {
              "$ref": "#/$defs/name"
            },
            "state": {
              "enum": [
                "visible",
                "absent"
              ]
            }
          }
        }
      },
      "allOf": [
        {
          "$ref": "#/$defs/call"
        }
      ],
      "unevaluatedProperties": false
    },
    "verify": {
      "type": "object",
      "required": [
        "key",
        "checks"
      ],
      "additionalProperties": false,
      "properties": {
        "key": {
          "$ref": "#/$defs/name"
        },
        "checks": {
          "$ref": "#/$defs/nonemptyChecks"
        },
        "waitMs": {
          "type": "integer",
          "minimum": 100,
          "maximum": 10000
        },
        "optional": {
          "type": "boolean"
        },
        "when": {
          "type": "object",
          "required": [
            "element",
            "state"
          ],
          "additionalProperties": false,
          "properties": {
            "element": {
              "$ref": "#/$defs/name"
            },
            "state": {
              "enum": [
                "visible",
                "absent"
              ]
            }
          }
        }
      }
    },
    "verb": {
      "type": "object",
      "required": [
        "description",
        "params",
        "sensitive",
        "identityElements",
        "guards",
        "steps",
        "postconditions"
      ],
      "additionalProperties": false,
      "properties": {
        "description": {
          "$ref": "#/$defs/text"
        },
        "params": {
          "type": "object",
          "maxProperties": 20,
          "propertyNames": {
            "$ref": "#/$defs/name"
          },
          "additionalProperties": {
            "$ref": "#/$defs/parameter"
          }
        },
        "sensitive": {
          "type": "boolean"
        },
        "identityElements": {
          "type": "array",
          "maxItems": 10,
          "uniqueItems": true,
          "items": {
            "$ref": "#/$defs/name"
          }
        },
        "guards": {
          "$ref": "#/$defs/checks"
        },
        "steps": {
          "type": "array",
          "minItems": 1,
          "maxItems": 64,
          "items": {
            "oneOf": [
              {
                "$ref": "#/$defs/action"
              },
              {
                "$ref": "#/$defs/verify"
              }
            ]
          }
        },
        "postconditions": {
          "$ref": "#/$defs/nonemptyChecks"
        }
      }
    },
    "definition": {
      "type": "object",
      "required": [
        "format",
        "schemaVersion",
        "id",
        "version",
        "title",
        "siteScope",
        "ranking",
        "elements",
        "verbs"
      ],
      "additionalProperties": false,
      "properties": {
        "format": {
          "const": "browserctrl-site-plugin"
        },
        "schemaVersion": {
          "const": 1
        },
        "id": {
          "type": "string",
          "pattern": "^[a-z][a-z0-9-]{1,63}$"
        },
        "version": {
          "type": "string",
          "pattern": "^[0-9]+\\.[0-9]+\\.[0-9]+$"
        },
        "title": {
          "$ref": "#/$defs/text"
        },
        "siteScope": {
          "$ref": "#/$defs/siteScope"
        },
        "ranking": {
          "const": "v1"
        },
        "elements": {
          "type": "object",
          "minProperties": 1,
          "maxProperties": 100,
          "propertyNames": {
            "$ref": "#/$defs/name"
          },
          "additionalProperties": {
            "$ref": "#/$defs/element"
          }
        },
        "verbs": {
          "type": "object",
          "minProperties": 1,
          "maxProperties": 50,
          "propertyNames": {
            "$ref": "#/$defs/name"
          },
          "additionalProperties": {
            "$ref": "#/$defs/verb"
          }
        }
      }
    }
  }
};

export const pluginError = (code, message) => Object.assign(new Error(message), { code });
const ensure = (ok, message) => { if (!ok) throw pluginError('INVALID_SITE_PLUGIN', message); };
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const same = (a, b) => canonicalJSON(a) === canonicalJSON(b);
export function canonicalJSON(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`;
  if (object(value)) return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJSON(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
export const definitionDigest = definition => createHash('sha256').update(canonicalJSON(definition)).digest('hex');

// Small, dependency-free evaluator for the vocabulary used by the v1 schema.
// Return evaluated property names so allOf/oneOf obey unevaluatedProperties.
function validate(s, value, at = 'definition') {
  if (s.$ref) return validate(schema.$defs[s.$ref.split('/').at(-1)], value, at);
  const evaluated = new Set(Object.keys(s.properties || {}));
  if (s.type) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    ensure(types.some(t => t === 'object' ? object(value) : t === 'array' ? Array.isArray(value) : t === 'null' ? value === null : t === 'integer' ? Number.isInteger(value) : typeof value === t && (t !== 'number' || Number.isFinite(value))), `${at}: invalid type`);
  }
  if (s.const !== undefined) ensure(same(value, s.const), `${at}: invalid constant`);
  if (s.enum) ensure(s.enum.some(v => same(value, v)), `${at}: invalid enum`);
  if (typeof value === 'string') {
    ensure(value.length >= (s.minLength || 0) && value.length <= (s.maxLength ?? Infinity), `${at}: invalid length`);
    if (s.pattern) ensure(new RegExp(s.pattern).test(value), `${at}: invalid pattern`);
  }
  if (typeof value === 'number') ensure(value >= (s.minimum ?? -Infinity) && value <= (s.maximum ?? Infinity), `${at}: invalid range`);
  if (Array.isArray(value)) {
    ensure(value.length >= (s.minItems || 0) && value.length <= (s.maxItems ?? Infinity), `${at}: invalid array size`);
    if (s.uniqueItems) ensure(new Set(value.map(canonicalJSON)).size === value.length, `${at}: duplicate items`);
    if (s.items) value.forEach((v, i) => validate(s.items, v, `${at}[${i}]`));
  }
  if (object(value)) {
    ensure(Object.keys(value).length >= (s.minProperties || 0) && Object.keys(value).length <= (s.maxProperties ?? Infinity), `${at}: invalid object size`);
    for (const k of s.required || []) ensure(Object.hasOwn(value, k), `${at}: missing ${k}`);
    for (const [k, v] of Object.entries(value)) {
      if (s.propertyNames) validate(s.propertyNames, k, at);
      if (s.properties?.[k]) validate(s.properties[k], v, `${at}.${k}`);
      else if (s.additionalProperties === false) ensure(false, `${at}: unexpected ${k}`);
      else if (object(s.additionalProperties)) validate(s.additionalProperties, v, `${at}.${k}`);
    }
  }
  for (const sub of s.allOf || []) for (const k of validate(sub, value, at)) evaluated.add(k);
  if (s.oneOf) {
    const matches = [];
    for (const sub of s.oneOf) { try { matches.push(validate(sub, value, at)); } catch {} }
    ensure(matches.length === 1, `${at}: expected one schema alternative`);
    for (const k of matches[0]) evaluated.add(k);
  }
  const matches = sub => { try { validate(sub, value, at); return true; } catch { return false; } };
  if (s.if) validate(matches(s.if) ? s.then || {} : s.else || {}, value, at);
  if (s.not) ensure(!matches(s.not), `${at}: forbidden value`);
  if (s.unevaluatedProperties === false && object(value)) ensure(Object.keys(value).every(k => evaluated.has(k)), `${at}: unexpected property`);
  return evaluated;
}
export function normalizePluginScope(values) {
  ensure(Array.isArray(values) && values.length > 0 && values.length <= 20, 'Scope needs 1–20 entries.');
  const normalized = values.map(raw => {
    ensure(typeof raw === 'string' && raw.length <= 1000 && !/[{}\s]/.test(raw.trim()), 'Invalid scope.');
    let normalized = normalizeSitePattern(raw);
    if (/^https?:\/\//i.test(raw)) {
      let url; try { url = new URL(raw); } catch { ensure(false, 'Malformed origin.'); }
      ensure(/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(url.hostname) || /^\[[a-f0-9:]+\]$/.test(url.hostname), 'Malformed origin host.');
      ensure(!url.username && !url.password && (!url.hostname.includes('*') || /^\*\.[a-z0-9.-]+$/.test(url.hostname)), 'Credentials or wildcard URL are invalid. Use wildcard hosts.');
    } else ensure(normalized && /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?::[0-9]{1,5})?$/.test(normalized), 'Malformed host scope.');
    if (!/^https?:\/\//.test(normalized) && /:\d+$/.test(normalized)) ensure(Number(normalized.split(':').at(-1)) <= 65535, 'Invalid scope port.');
    ensure(normalized && !['*', '*.*', 'http:*', 'https:*'].includes(normalized), 'Universal scopes are forbidden.');
    return normalized;
  });
  ensure(new Set(normalized).size === normalized.length, 'Duplicate normalized scope.');
  return normalized;
}
const secret = text => typeof text === 'string' && /\{\{\s*(?:secret|totp)\s*:/i.test(text);
export function stableAttribute(name, value) {
  return !/browserctrl|token|session|password|secret|authorization/i.test(name) &&
    !/(?:@|\{\{|\bBearer\b|eyJ[A-Za-z0-9_-]+\.|[a-f0-9]{16,}|[0-9a-f]{8}-[0-9a-f-]{27,}|(?:^|[-_:])\d{4,}(?:$|[-_:])|^(?:react|ember|scoped|radix|headlessui|mui|css)[-_:]|:[rR][a-z0-9]+:)/i.test(value) &&
    !(/[A-Z]/.test(value) && /[a-z]/.test(value) && /\d/.test(value) && /^[A-Za-z0-9_+/=-]{24,}$/.test(value));
}
export const CHECK_PATHS = {
  resolve_target: { success: 'boolean', unique: 'boolean', score: 'number', elementId: 'string', documentId: 'string', frameId: 'integer' },
  read_field_value: { success: 'boolean', id: 'string', value: 'string', checked: 'boolean', tag: 'string' },
  get_page_text: { success: 'boolean', text: 'string', truncated: 'boolean', totalChars: 'integer', totalCharsExact: 'boolean' },
  inspect_element: { success: 'boolean', id: 'string', tag: 'string', innerText: 'string', value: 'string', checked: 'boolean', visible: 'boolean', inViewport: 'boolean', disabled: 'boolean', 'geometry.x': 'number', 'geometry.y': 'number', 'geometry.width': 'number', 'geometry.height': 'number', 'style.display': 'string', 'style.visibility': 'string', 'style.opacity': 'string', 'style.pointerEvents': 'string', 'style.zIndex': 'string' }
};
function pathType(tool, p) {
  ensure(!p.split('.').some(k => ['__proto__', 'constructor', 'prototype'].includes(k)), 'Unsafe result path.');
  if (tool === 'inspect_element' && /^attributes\.(?:data-(?!browserctrl)[A-Za-z0-9:_-]+|aria-[A-Za-z0-9:_-]+|id|name|type|autocomplete|title)$/.test(p)) return 'string';
  ensure(CHECK_PATHS[tool]?.[p], `Unsupported ${tool} result path ${p}.`);
  return CHECK_PATHS[tool][p];
}
export function validateParameterValue(p, v) {
  ensure(p.type === 'integer' ? Number.isInteger(v) : typeof v === p.type && (p.type !== 'number' || Number.isFinite(v)), 'Parameter type mismatch.');
  if (typeof v === 'string') ensure(v.length >= (p.minLength || 0) && v.length <= (p.maxLength ?? 20000), 'Parameter length mismatch.');
  if (typeof v === 'number') ensure(v >= (p.minimum ?? -Infinity) && v <= (p.maximum ?? Infinity), 'Parameter range mismatch.');
  if (p.enum) ensure(p.enum.some(x => same(x, v)), 'Parameter enum mismatch.');
}
export function bindParameters(verb, input = {}) {
  ensure(object(input) && Object.keys(input).every(k => Object.hasOwn(verb.params, k)), 'Undeclared parameter.');
  const bound = {};
  for (const [k, p] of Object.entries(verb.params)) {
    const v = Object.hasOwn(input, k) ? input[k] : p.default;
    ensure(v !== undefined || !p.required, `Missing parameter ${k}.`);
    if (v !== undefined) { validateParameterValue(p, v); ensure(!secret(v) || p.allowSecret, 'Parameter cannot contain a secret.'); bound[k] = v; }
  }
  return bound;
}
export function bindValue(value, params) {
  if (object(value) && Object.keys(value).length === 1 && Object.hasOwn(value, 'param')) {
    ensure(Object.hasOwn(params, value.param), `Unbound parameter ${value.param}.`); return params[value.param];
  }
  if (Array.isArray(value)) return value.map(v => bindValue(v, params));
  if (object(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, bindValue(v, params)]));
  return value;
}
export function validateSitePlugin(input) {
  let json; try { json = JSON.stringify(input); } catch { ensure(false, 'Definition must be JSON.'); }
  ensure(json && Buffer.byteLength(json) <= 256 * 1024, 'Definition exceeds 256 KB.');
  function safe(value, depth = 0, location = '') {
    ensure(depth <= 20, 'Definition exceeds maximum depth.');
    if (typeof value === 'string' && value.includes('{{')) {
      ensure(/\.args\.text$/.test(location) && !value.replace(/\{\{(?:secret|totp):[a-zA-Z0-9_.-]{1,64}\}\}/g, '').includes('{{'), 'Only valid secret templates in typing text are allowed.');
    }
    if (!value || typeof value !== 'object') { ensure(value === null || ['string', 'number', 'boolean'].includes(typeof value), 'Only JSON values are allowed.'); return; }
    for (const [k, v] of Object.entries(value)) { ensure(!['__proto__', 'prototype', 'constructor'].includes(k), 'Unsafe property.'); safe(v, depth + 1, `${location}.${k}`); }
  }
  safe(input);
  validate(schema.$defs.definition, input);
  const d = JSON.parse(json); d.siteScope = normalizePluginScope(d.siteScope);
  const frameFor = (name, chain = []) => {
    ensure(Object.hasOwn(d.elements, name), `Unknown element ${name}.`);
    ensure(!chain.includes(name) && chain.length <= 8, 'Container graph cycles or exceeds depth 8.');
    const e = d.elements[name];
    const parent = e.container === null ? null : frameFor(e.container, [...chain, name]);
    if (e.frame?.kind === 'iframe') e.frame.siteScope = normalizePluginScope(e.frame.siteScope);
    ensure(!parent || !e.frame || same(parent, e.frame), 'Cross-frame containment is invalid.');
    return e.frame || parent || { kind: 'top' };
  };
  const automationNames = new Set(['data-testid', 'data-test', 'data-qa', 'data-cy']);
  const referencedContainers = new Set(Object.values(d.elements).map(element => element.container).filter(container => typeof container === 'string'));
  for (const [name, e] of Object.entries(d.elements)) {
    frameFor(name);
    const automation = e.signals.filter(signal => signal.kind === 'attribute' && typeof signal.name === 'string' && typeof signal.value === 'string' && automationNames.has(signal.name));
    if (e.signals.length < 2) ensure(automation.length === 1 && e.signals.length === 1 && (e.anchor === true || referencedContainers.has(name)), 'An element needs two signals unless it is an automation-id anchor.');
    if (e.anchor === true) ensure(automation.length >= 1, 'An anchor requires an automation id.');
    for (const s of e.signals) {
      if (s.kind === 'attribute') ensure(stableAttribute(s.name, s.value), 'Attribute is unstable or sensitive.');
      if (s.kind === 'structural') ensure(e.container !== null, 'Structural evidence requires a container.');
    }
  }
  for (const v of Object.values(d.verbs)) {
    for (const p of Object.values(v.params)) {
      ensure(p.type === 'string' || (p.minLength === undefined && p.maxLength === undefined), 'Length bounds require string.');
      ensure(['number', 'integer'].includes(p.type) || (p.minimum === undefined && p.maximum === undefined), 'Numeric bounds require number.');
      ensure(!p.allowSecret || p.type === 'string', 'Secrets require string parameters.');
      ensure((p.minLength || 0) <= (p.maxLength ?? 20000) && (p.minimum ?? -Infinity) <= (p.maximum ?? Infinity), 'Invalid parameter bounds.');
      for (const x of p.enum || []) validateParameterValue({ ...p, enum: undefined }, x);
      if (p.default !== undefined) validateParameterValue(p, p.default);
    }
    const valueType = (x, type, where) => {
      const p = object(x) ? v.params[x.param] : null;
      if (object(x)) ensure(p, 'Undeclared parameter reference.');
      const actual = p?.type || (type === 'integer' && Number.isInteger(x) ? 'integer' : typeof x);
      ensure(actual === type || (type === 'number' && actual === 'integer'), `Incompatible ${where} type.`);
      if (p?.allowSecret) ensure(where === 'typing', 'Secret parameters may only bind typing text.');
    };
    const used = new Set();
    const use = name => { frameFor(name); used.add(name); let parent = d.elements[name].container; while (parent !== null) { used.add(parent); parent = d.elements[parent].container; } };
    v.identityElements.forEach(use);
    const checks = (list, phase) => list.forEach(c => {
      use(c.element); const t = pathType(c.tool, c.path);
      if (c.op !== 'exists') valueType(c.value, ['includes', 'excludes', 'newIncludes'].includes(c.op) ? 'string' : t, 'check');
      if (['includes', 'excludes', 'newIncludes'].includes(c.op)) ensure(t === 'string', 'String comparison requires a text path.');
      if (c.op === 'newIncludes') ensure(['after', 'postconditions'].includes(phase) && ['get_page_text', 'read_field_value', 'inspect_element'].includes(c.tool), 'newIncludes only belongs in after checks/postconditions on text reads.');
    });
    checks(v.guards, 'guards'); checks(v.postconditions, 'postconditions');
    const keys = new Set();
    let optionalSteps = 0;
    for (const s of v.steps) {
      ensure(!keys.has(s.key), 'Duplicate step key.'); keys.add(s.key);
      if (s.optional === true) {
        optionalSteps += 1;
        ensure(s.when && (s.when.state === 'visible' || s.when.state === 'absent'), 'Optional steps require a visible or absent condition.');
        use(s.when.element);
      } else ensure(!s.when, 'A condition requires optional: true.');
      if (s.checks) { checks(s.checks, 'verify'); continue; }
      use(s.element); checks(s.before || [], 'before'); checks(s.after, 'after');
      if (s.tool === 'type_text') valueType(s.args.text, 'string', 'typing');
      if (s.tool === 'select_option') valueType(s.args.value, 'string', 'selection');
      if (s.tool === 'set_checkbox') valueType(s.args.checked, 'boolean', 'checkbox');
      if (s.tool === 'wait_for_text') valueType(s.args.text, 'string', 'wait');
      if (s.tool === 'press_key') ensure(/^(?:(?:Control|Ctrl|Alt|Shift|Meta)\+)*(?:Enter|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Space|F[1-9]|F1[0-2]|[acvxz])$/.test(s.args.key) && (!/^[acvxz]$/.test(s.args.key)), 'Unsupported control key/chord.');
    }
    ensure(optionalSteps <= 8, 'A verb can have at most 8 optional steps.');
    for (const name of used) for (const s of d.elements[name].signals) {
      if (s.kind === 'role_name') valueType(s.name, 'string', 'signal');
      if (['text', 'label'].includes(s.kind)) valueType(s.value, 'string', 'signal');
    }
  }
  // Even unused descriptors must refer to a declared string parameter somewhere.
  for (const e of Object.values(d.elements)) for (const s of e.signals) for (const x of [s.name, s.value]) if (object(x)) ensure(Object.values(d.verbs).some(v => v.params[x.param]?.type === 'string' && !v.params[x.param].allowSecret), 'Undeclared descriptor parameter.');
  return d;
}
