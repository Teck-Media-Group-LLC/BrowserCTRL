# Security Policy

## Reporting a vulnerability

Email **security@teckmedia.us** with a description, affected version
(`get_bridge_status` reports broker, extension, and MCP-server versions), and
reproduction steps. Please do not open a public issue for anything exploitable.

Expect an acknowledgement within a few business days. This is a small project —
we will tell you honestly whether and when we can fix something rather than
leaving a report unanswered.

If you would like credit in the fix, say so and name how you want to be listed.

## What is in scope

BrowserCTRL hands an AI agent control of a real, logged-in browser, so the
interesting boundaries are:

- **The broker's two WebSocket endpoints.** Both bind to `127.0.0.1`. The
  MCP-client endpoint and the extension endpoint are separately
  token-authenticated from `~/.browserctrl/broker.json`. Anything that bypasses
  pairing, forges results, or lets a non-extension client receive commands is
  in scope.
- **The origin allowlist**, and anything that lets an action, navigation, or
  screenshot reach an origin the allowlist would have refused.
- **The sensitive-action gate** — the `confirmSensitive` path, gate modes, and
  approval scope.
- **Tab leases**, and anything that lets one MCP session act on a tab leased by
  another.
- **The quarantine envelope**, and any page-sourced content that reaches an
  agent without it.
- **Teach-mode recordings and captures** on disk under `~/.browserctrl/`.

## Known limitations — please do not report these as new

We would rather state these plainly than have you spend time rediscovering them.

- **The destructive-verb gate is a heuristic warning layer, not a security
  boundary.** It matches English label vocabulary. It does not understand form
  semantics, and an unlabelled or creatively-labelled destructive control can
  pass it.
- **Origin allowlist wildcards are substring globs.** `https://example.com*`
  also matches `https://example.com.attacker.example`. Use exact origins for
  anything that matters.
- **Allow all websites permits every site except the block list.** A fresh
  install, and an older install whose allow list was empty, use that mode.
  Only these websites with an empty allow list permits nothing. The block list
  wins over the allow list. Configure it before pointing an agent at anything
  sensitive.
- **The headless provider has no website access policy.** Sites the extension
  would refuse are still reachable in a headless session.
- **Page tools return raw field values,** including password inputs. There is
  no central output redaction yet. A prompt injection that persuades an agent
  to inspect a credential field can put that value in the transcript.
- **Teach-mode recording captures only explicitly included human tabs while
  active.** Agent-leased, in-flight, and ownership-uncertain tabs are excluded;
  recording screenshots on included tabs are deliberately unredacted.
- **Stored recordings are not origin-filtered at read time.**
- **The quarantine envelope is model guidance, not enforcement.** It marks
  page-sourced content as untrusted data; it cannot make a model obey that.

These are tracked and we would welcome fixes. What we want reports about is
anything *outside* this list — especially a way to defeat pairing, leases, or
the allowlist as designed.

## Threat model

[`docs/security.md`](docs/security.md) is the real document: threats, what is
mitigated, what is explicitly not, and why. Read it before wiring BrowserCTRL
to anything that matters.

The one-line version: **treat every page as hostile input.** Indirect prompt
injection from page content is the primary threat, and no amount of bridge
hardening removes it — it is a property of pointing a language model at the
open web.

## Supported versions

Only the latest release on `main` receives fixes.
