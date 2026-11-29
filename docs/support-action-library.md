# Support Action Library (Intercom)

This document defines a lightweight, reviewable library format for routing
Intercom messages to the right support action and response.

## Goal

- Classify an incoming support message by intent.
- Select a canonical **action** (what agent/system should do).
- Attach a safe, versioned **playbook** (text templates + optional flow to run).

## Library format (JSON)

```json
{
  "version": "1.0.0",
  "name": "intercom-support-actions",
  "lastUpdated": "2026-07-31",
  "actions": [
    {
      "id": "string",               // stable action key
      "title": "Human-readable label",
      "summary": "1-line reason this action exists",
      "priority": "high|medium|low",
      "tags": ["billing", "refund", "shipping"],
      "matchers": {
        "subjectRegex": [".*refund.*", ".*charge.*"],
        "bodyRegex": [".*not.*received.*", ".*wrong.*order.*"]
      },
      "confidence": {
        "keywordBoost": 0.4,
        "negativeSignals": ["spam", "joke", "marketing"]
      },
      "response": {
        "tone": "empathetic|neutral|apologetic",
        "shortReply": "Fallback response for quick send",
        "fullReply": "Expanded reply for agent edit",
        "forbid": ["refund_without_verification"]
      },
      "workflow": {
        "flowName": "intercom-refund-verification",
        "params": ["conversationUrl", "customerEmail"]
      }
    }
  ]
}
```

### Notes

- `matchers` are optional; at least one of `subjectRegex` or `bodyRegex` should be present.
- Use **many short regexes** rather than one giant expression.
- Keep negative signals for de-noising (`not_a_bug`, `spam`, `already_resolved`).
- Set `forbid` guards if sensitive actions must always require human approval.
- `workflow.flowName` points to a BrowserCTRL flow (optional but preferred for repeatability).

## Starter action set

Below is a pragmatic starter set you can expand:

1. `billing.refund_request`
   - Detect: `refund`, `charge`, `billed`, `double charge`, `money back`, `invoice`
   - Action:
     - add an internal ticket
     - run verification flow on order number
     - draft empathetic refund-policy response
   - Guard: requires order confirmation before payout actions.

2. `shipping.delivery_issue`
   - Detect: `order status`, `tracking`, `not delivered`, `late`, `delayed`, `package`
   - Action:
     - check shipment status
     - send status-update draft
     - if delayed > SLA, escalate.

3. `account.security_or_login`
   - Detect: `login`, `password`, `reset`, `suspicious login`, `hack`
   - Action:
     - force account-auth flow checklist
     - offer secure reset process
     - avoid sharing raw credentials.

4. `cancellation.request`
   - Detect: `cancel`, `cancel order`, `cancel subscription`, `pause`, `downgrade`
   - Action:
     - collect confirmation
     - run cancellation flow
     - send policy-aligned confirmation draft.

5. `generic.unsure`
   - Catch-all if confidence below threshold
   - Action:
     - ask 2 clarifying questions first.

## Suggested runtime flow

1. Parse incoming Intercom message title + body.
2. Score every library action:
   - +0.35 per subject regex hit
   - +0.45 per body regex hit
   - +0.15 per tag/keyword overlap
   - -0.25 per negative signal
3. Pick highest score ≥ 0.60.
4. Open the mapped flow with extracted params (`conversationUrl`, `customerEmail`, etc.).
5. Generate draft response from `shortReply` or `fullReply`.
6. Attach action report (`actionId`, score, matched patterns, notes).

## Quick test procedure

Use one Intercom message at a time:
- If action is `billing.refund_request` with strong confidence, run the refund
  playbook.
- If action is `generic.unsure`, do not automate — ask customer for context.

## What I can add next

If you send one or more real Intercom examples, I can generate:
- concrete regex entries for each category,
- canned message drafts per tone,
- and flow arguments for your existing BrowserCTRL flows.
