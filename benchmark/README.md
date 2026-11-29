# BrowserCTRL benchmark

This directory connects BrowserCTRL to the open-source
[`browseruse-agent-bench`](https://github.com/lexmount/browseruse-agent-bench)
task corpus and result format. The upstream repository is Apache-2.0 licensed
and pinned by commit in `upstream.json` so runs remain reproducible.

The benchmark deliberately keeps the browser interface under test unchanged:
Codex receives only the local `mcp-server/index.js` BrowserCTRL server. It does
not receive Playwright MCP, a web-search tool, or another browser controller.
Benchmark runs opt into BrowserCTRL's `standard` tool profile and compact tool
schema mode so the model is not charged for unrelated diagnostics, teach-mode,
flow-administration, and network-recording definitions.

## What is measured

- task outcome and final answer;
- BrowserCTRL MCP tool-call count;
- end-to-end wall time;
- exact Codex input, cached-input, output, and total tokens;
- optional estimated USD cost when explicit model rates are supplied;
- final Chrome screenshot evidence when capture succeeds;
- the BrowserCTRL version, execution provider, OS, Node version, task source,
  and exact upstream benchmark commit.

Initial runs are labelled `live-diagnostic`. Do not publish a success-rate
claim from one run. A publishable comparison needs a pinned model, repeated
runs, the same task subset and evaluator, and failure review.

## Run

Requirements: Node 18+, Git, an authenticated `codex` CLI, and a paired
BrowserCTRL extension in Chrome.

```bash
cd benchmark
npm run setup
npm run smoke
```

The smoke command runs LexBench-Browser task 29, a read-only, no-login IMDb
information task. Results are written under:

```text
benchmark/results/LexBench-Browser/All/browserctrl-codex/<timestamp>/
```

Run another task or a short consecutive slice:

```bash
node run.mjs --task-id 17
node run.mjs --task-id 29 --task-id 43 --task-id 103
node run.mjs --task-set stable-readonly
node repeat.mjs --runs 3 --task-id 151
node run.mjs --task-id 29 --count 3 --timeout 900
node run.mjs --task-id 29 --model <pinned-model-id>
node run.mjs --scenario scenarios/belize-january-2027.json --timeout 1800
```

For an API-billed model, pin the model and provide all three current rates.
Rates are explicit because prices change and subscription-authenticated Codex
runs do not necessarily map to per-token API spend:

```bash
node run.mjs --task-id 29 --model <model-id> \
  --input-usd-per-million <rate> \
  --cached-input-usd-per-million <rate> \
  --output-usd-per-million <rate>
```

The same values may be set with `BROWSERCTRL_BENCH_INPUT_USD_PER_M`,
`BROWSERCTRL_BENCH_CACHED_INPUT_USD_PER_M`, and
`BROWSERCTRL_BENCH_OUTPUT_USD_PER_M`.

The runner refuses tasks marked `login_required`. Review every selected task
before increasing `--count`; the upstream corpus targets live websites and may
contain tasks with state changes or anti-bot challenges.

Named sets live in `task-sets.json`. `stable-readonly` spans IMDb structured
facts, Zotero documentation synthesis, and a Hacker News ranked list.
`accuracy-stress` currently contains the stale Dropbox plan-taxonomy task; it
is useful for grounding checks but intentionally excluded from speed claims.

The preflight requires the broker and Chrome extension to report the same
BrowserCTRL version. Use `--allow-mixed-versions` only for explicitly labelled
diagnostic runs; synchronized versions are required for comparison evidence.
Final screenshot capture is pinned to the last tab id in the tool trace rather
than whichever browser tab happens to be active after the agent exits.

Use `repeat.mjs` for variance-aware measurements. Each trial remains an
independent upstream-compatible run; the wrapper writes a separate aggregate
with per-task min, median, mean, p95, max, and population standard deviation
for time, steps, tokens, and tool-result bytes.

Custom scenario JSON files support multi-site, real-world workflows while
retaining the same version, trace, timing, token, screenshot, and result
artifacts. They must define `id`, `query`, `starting_url`, and an explicit
`allowed_sites` list. Keep scenarios read-only unless the user has separately
authorized external state changes.

`env_status: "success"` means the browser-agent process completed; it is not
an accuracy judgment. Multi-site scenario results require a manual evidence
audit before publication. In particular, confirm that every claimed live
quote is supported by page content from a vendor actually visited in the tool
trace, and that superlatives such as “cheapest” reflect the required comparison
set rather than a single arbitrary search.

Each task also writes `browserctrl-tool-trace.json`. It records each tool's
arguments, success/error status, response size, page context, final URL, and a
summary of tool counts and visited origins. This is the authoritative evidence
for detecting hidden recovery calls, oversized responses, and unsupported
cross-site claims; `action_history` remains a compact upstream-compatible list.
The run root writes `summary.json` with timing, call, token, and result-byte
statistics. Its accuracy status deliberately remains `not_evaluated` until an
upstream evaluator or evidence audit judges the answers; process completion is
never promoted to an accuracy claim.

The run manifest records a prompt version. Prompt v2 requires the agent to
apply and verify requested filters, sort order, date range, and billing state
before quoting values—a guard added after a pricing run confused annual rates
with monthly-billing rates.

## Official upstream evaluation

Each task folder contains the upstream-compatible `result.json` and
`trajectory/` layout. This lets the results be evaluated with the upstream
framework rather than inventing a local success metric. Evaluator setup is
kept separate because it requires Python 3.11+, additional packages, and an
evaluation-model credential.
