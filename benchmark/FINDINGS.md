# Benchmark findings

## 2026-08-12 — first live diagnostic

Configuration:

- BrowserCTRL 2.35.0
- Chrome, headed WebExtension provider on macOS
- `browseruse-agent-bench` LexBench-Browser task 29
- Upstream commit `6a0b310928c54fd6fa5a68a37d51bd912d671739`
- Codex CLI 0.147.0-alpha.6.5, default configured model
- One run; this is diagnostic evidence, not a publishable success-rate claim

Outcome:

- Task completed successfully.
- Final answer correctly identified Christopher Nolan; Cillian Murphy, Emily
  Blunt, and Matt Damon; an 8.2/10 rating; and 4.6K user reviews.
- End-to-end agent time: 90,586 ms.
- BrowserCTRL tool calls: 10.
- Input tokens: 448,559, of which 404,480 were cached.
- Uncached input tokens: 44,079.
- Output tokens: 1,308.
- Total tokens: 449,867.
- Full MCP tool-definition payload: 99,527 bytes across 63 tools.
- Compact CLI schema payload: 72,548 bytes across the same 63 tools.
- Combined serialized results from the ten tool calls: 38,264 bytes.

Observed inefficiencies:

1. The first semantic `type_and_submit` selected a wrapper `div` instead of the
   nested text input and returned `NOT_EDITABLE`. Recovery required
   `find_elements` followed by exact-id `type_text`.
2. A semantic click on the top search result selected the `li` container. It
   reported success but stayed on the results page, costing a second click.
3. The second semantic click was ambiguous because duplicate title links were
   exposed. Recovery required choosing an opaque candidate id.
4. `get_page_text` requested 30,000 characters for four facts. The response and
   large MCP tool schemas are repeatedly present in the model context. The full
   schema alone is 99,527 bytes, while all ten serialized results total 38,264
   bytes. Re-sending that schema and the accumulating trajectory is consistent
   with the high 448,559 input-token total despite only ten calls.
5. The first runner revision passed `--json` as though it were a global CLI
   flag when collecting final screenshot evidence. BrowserCTRL correctly
   rejected it as an unknown tool argument. The runner now uses the supported
   single-JSON-object argument form.

Highest-value improvement targets for later production changes:

- Prefer the editable descendant when a semantic query resolves to a wrapper
  with a single editable control.
- Prefer an actionable descendant link/button over a non-actionable result
  container when labels are equivalent.
- Collapse duplicate semantic links that point to the same destination.
- Add compact, field-oriented page extraction so agents do not need a 30,000
  character page read for a handful of facts.
- Measure tool-schema tokens separately from page-result tokens in the next
  harness iteration.

## 2026-08-12 — focused improvements and retest

Changes tested:

- Semantic typing no longer treats a `role=combobox` wrapper as editable when
  its nested input is the actual field.
- Semantic clicks promote a relevant native link/button from a matching result
  row and collapse the containing row from the logical result set.
- Destination deduplication ignores URL fragments and common tracking-only
  query parameters such as `ref_` and `utm_*`.
- The benchmark MCP process uses the opt-in `standard` tool profile and
  `compact` schema mode. The advertised schema fell from 99,527 bytes across
  63 tools to 47,797 bytes across 41 tools (52.0% fewer bytes).
- Regression coverage was expanded for all four targeting cases.

Verification:

- BrowserCTRL self-test: 40 passed, 0 failed (previously 36 controls).
- A targeted live IMDb check ranked the 2023 title link at 80 versus 40 for
  unrelated Oppenheimer people/results, recommended direct clicking, and
  navigated to `tt15398776` in one click.
- Final end-to-end LexBench-Browser task 29 run completed successfully with the
  same correct answer and captured final screenshot evidence.

Before/after (one diagnostic run each, so agent variance still applies):

| Metric | Baseline | Final | Change |
| --- | ---: | ---: | ---: |
| End-to-end time | 90,586 ms | 47,518 ms | -47.5% |
| BrowserCTRL calls | 10 | 6 | -40.0% |
| Total tokens | 449,867 | 246,515 | -45.2% |
| Uncached input tokens | 44,079 | 34,320 | -22.1% |
| Output tokens | 1,308 | 739 | -43.5% |
| Advertised MCP schema | 99,527 bytes / 63 tools | 47,797 bytes / 41 tools | -52.0% bytes |

Final result artifact:

- `benchmark/results/LexBench-Browser/All/browserctrl-codex/20260812T181732Z/tasks/29/result.json`

Remaining opportunity:

- The final agent still requested a 30,000-character page read to extract four
  facts. A compact field-oriented extraction primitive, or stronger guidance
  toward structured/section-limited reads, is the clearest next optimization.
- Repeat the benchmark over multiple tasks and seeds before treating the
  single-task deltas above as a general performance claim.

## 2026-08-12 — right-click and scroll regression benchmark

Configuration:

- Broker/MCP 2.37.1 with Chrome extension 2.37.0 on macOS. This is explicitly
  a mixed-version diagnostic: Chrome had not yet reloaded the 2.37.1 query
  matcher, so the result is not labelled as final 2.37.1 evidence.
- `browseruse-agent-bench` LexBench-Browser task 29 at upstream commit
  `6a0b310928c54fd6fa5a68a37d51bd912d671739`.
- Standard BrowserCTRL tool profile with compact schemas; one live run with the
  default configured Codex model.

Outcome:

- Task completed successfully with the correct director, top-three cast,
  8.2/10 rating, and 4.6K user-review count.
- End-to-end agent time: 41,882 ms.
- BrowserCTRL tool calls: 7.
- Input tokens: 202,682, of which 178,176 were cached.
- Uncached input tokens: 24,506.
- Output tokens: 766.
- Total tokens: 203,448.
- All seven actions used tab `1780156583`; no cross-session/tab drift was
  observed.
- The agent used `extract_page_facts` and stopped without a full page-text
  read or reviews-page detour.

Compared with the original 2.35.0 diagnostic:

| Metric | Original | This run | Change |
| --- | ---: | ---: | ---: |
| End-to-end time | 90,586 ms | 41,882 ms | -53.8% |
| BrowserCTRL calls | 10 | 7 | -30.0% |
| Total tokens | 449,867 | 203,448 | -54.8% |
| Uncached input tokens | 44,079 | 24,506 | -44.4% |
| Output tokens | 1,308 | 766 | -41.4% |

Interpretation:

- This is the fastest task-29 run recorded so far, but it is not the lowest-call
  sample (5 calls at 44,921 ms) or lowest-token sample (170,766 tokens at
  48,585 ms). That spread is agent-path variance, so no general speed claim is
  made from this one run.
- The action path was sensible but spent two discovery calls: one to identify
  the search field and one to identify the title result. The direct compound
  `type_and_submit` and compact fact extractor then avoided recovery calls.
- The runner now records broker and extension versions separately so future
  mixed-version runs cannot be mistaken for fully synchronized release data.

Result artifact:

- `benchmark/results/LexBench-Browser/All/browserctrl-codex/20260812T195457Z/tasks/29/result.json`

## 2026-08-12 — synchronized 2.37.1 benchmark

Configuration:

- Broker, MCP server, and Chrome extension all reported 2.37.1.
- Same LexBench-Browser task 29, upstream commit, compact standard tool
  profile, default configured Codex model, and live diagnostic methodology as
  the prior runs.

Outcome:

- Correct answer: Christopher Nolan; Cillian Murphy, Emily Blunt, and Matt
  Damon; 8.2/10; 4.6K user reviews.
- End-to-end agent time: 37,314 ms, the fastest recorded sample so far.
- BrowserCTRL calls: 8.
- Total tokens: 195,940 (195,304 input, 160,768 cached input, 34,536
  uncached input, and 636 output).
- All actions stayed on tab `1780156586`.
- The run manifest independently recorded broker and extension version 2.37.1.

Compared with the original 2.35.0 diagnostic:

| Metric | Original | Synchronized 2.37.1 | Change |
| --- | ---: | ---: | ---: |
| End-to-end time | 90,586 ms | 37,314 ms | -58.8% |
| BrowserCTRL calls | 10 | 8 | -20.0% |
| Total tokens | 449,867 | 195,940 | -56.4% |
| Output tokens | 1,308 | 636 | -51.4% |

Trace-based improvement findings:

- The agent correctly configured its session, used one tab, and stopped after
  `extract_page_facts`; there was no broad text read or review-page detour.
- It still used `find_elements` before both `type_and_submit` and
  `click_element`, although both actions resolve semantic queries directly.
  Compact action descriptions were strengthened after this run to recommend a
  direct query-first attempt and reserve discovery for ambiguity.
- The pre-benchmark regression gate exposed that natural-language term
  relaxation broadened anchored regex queries. The matcher was changed to
  disable relaxation whenever regex syntax is present, preserving exact intent
  while retaining order-independent matching for plain-language movie titles.
- Trusted right-click coverage was added in addition to the existing semantic
  and coordinate synthetic context-menu tests.

Result artifact:

- `benchmark/results/LexBench-Browser/All/browserctrl-codex/20260812T201919Z/tasks/29/result.json`

## 2026-08-12 — 2.37.2 regression and travel scenario

Regression and repeatable benchmark:

- Chrome, broker, and MCP synchronized on 2.37.2.
- Browser self-test: 55 passed, 0 failed, including page/container scrolling
  and semantic/coordinate/trusted right-click paths.
- LexBench task 29 completed correctly in 40,077 ms with 10 calls and 205,340
  tokens. The trace used one leased tab, but model variance added an unnecessary
  snapshot and page-text read; stronger descriptions alone did not reliably
  eliminate exploratory calls.

Travel scenario benchmark:

- Added reusable `--scenario` support and the versioned
  `scenarios/belize-january-2027.json` multi-site case.
- Mechanical run: 227,553 ms, 52 calls, 2,695,441 tokens, with browser actions
  spread across three tabs created and leased by the same session.
- Manual accuracy audit: failed. Flights and hotels were grounded, and rental
  prices were honestly labelled estimates, but the final answer supplied three
  excursion prices without visiting any excursion vendor. It also chose one
  week without proving flexible-date cheapest status.
- The scenario now requires at least five January date-window samples, a
  visited source URL for every live quote, and a final trace-to-price audit.
- Follow-up BrowserCTRL research sampled five weeks and found January 19–26 at
  $487 round trip, lower than sampled alternatives of $639, $531, $512, and
  $522. Hotel quotes were refreshed for the corrected dates. Excursions and
  car prices in the itinerary are explicitly classified as current “from”
  prices or planning indicators when exact January inventory was unavailable.

Artifacts:

- `benchmark/results/BrowserCTRL-Travel-Scenarios/All/browserctrl-codex/20260812T204757Z/tasks/belize-january-2027/result.json`
- `benchmark/results/BrowserCTRL-Travel-Scenarios/All/browserctrl-codex/20260812T204757Z/tasks/belize-january-2027/accuracy-audit.json`
- `benchmark/results/BrowserCTRL-Travel-Scenarios/All/browserctrl-codex/20260812T204757Z/Belize_Itinerary_January_2027.docx`

## 2026-08-12 — 2.37.3 baseline and 2.37.4 compact result retest

Benchmark instrumentation now stores an evidence-rich BrowserCTRL tool trace:
per-call status, error code, response size, page context, final URL, tool
counts, and visited origins. The runner also accepts repeated `--task-id`
arguments so non-consecutive read-only tasks can share one pinned run.

Synchronized 2.37.3 baseline results:

- IMDb task 29: correct, 35,726 ms, 5 calls, 155,173 tokens, 24,130 bytes of
  tool results. This tied the lowest recorded call count and set the lowest
  token total for the task at the time of the run.
- Dropbox task 43: accurate current-plan mapping, 59,426 ms, 9 calls, 264,214
  tokens, 30,438 tool-result bytes.

The trace showed repeated candidate diagnostics dominating semantic discovery.
In compact schema mode, 2.37.4 now retains actionable candidate evidence while
removing geometry, label-source diagnostics, and repeated exact-id prose.

Controlled IMDb retest (same correct answer and same 5-tool path):

| Metric | 2.37.3 | 2.37.4 MCP | Change |
| --- | ---: | ---: | ---: |
| `find_elements` result | 10,855 B | 5,245 B | -51.7% |
| All tool results | 24,130 B | 16,325 B | -32.3% |
| Total tokens | 155,173 | 150,507 | -3.0% |
| End-to-end | 35,726 ms | 43,003 ms | +20.4% |

The wall-time increase is treated as live-site/model variance, not a speed
regression claim. The tool-result reduction is deterministic and directly
measured.

A Dropbox retest exposed why environment success is not accuracy: the agent
finished faster with fewer tokens but quoted annual-billing prices as monthly
without applying the monthly toggle. Benchmark prompt v2 now requires explicit
verification of filters, sorting, dates, and billing state. New `summary.json`
files keep accuracy marked `not_evaluated` until an evaluator or evidence audit
judges it.

Prompt v2 corrected the Dropbox failure in two follow-up runs: both explicitly
selected the monthly control, verified `?billing=monthly`, reported $11.99,
$18, and $30, and labelled the obsolete Professional/Business plan names as
unverified mappings. Accuracy cost 17–18 calls because the stale taxonomy
triggered multiple validation detours. Task 43 is therefore classified as an
`accuracy-stress` case and excluded from speed claims.

Cross-site stable samples:

- Zotero task 103: accurate six-method documentation summary, 63,454 ms, 10
  calls, 278,104 tokens. One direct semantic click returned a bounded
  `AMBIGUOUS_MATCH` and recovered through its supplied exact id. The dominant
  output was a 17,723-byte full guide containing unrelated later editing
  sections.
- Hacker News task 151: accurate visible-front-page ranking, 24,886 ms, 3
  calls, 80,054 tokens, 6,482 tool-result bytes, and no failed calls. This is a
  useful small read-only baseline that does not require form interaction.

BrowserCTRL 2.37.6 adds `get_page_text` outline mode and bounded
`startHeading`/`endBeforeHeading` reading to address the Zotero trace. The
versioned fixture adds deterministic outline and range assertions. Static
checks pass; live extension verification requires reloading the generated
Chrome payload because the connected worker still reports 2.37.3.

Two repeated Hacker News task-151 diagnostics exercised the repeat aggregator:
25,194–26,308 ms (mean 25,751; population σ 557 ms), exactly two calls per
run, 79,413–79,628 tokens, identical 5,633-byte tool output, and zero tool
failures. Final screenshots were pinned to and verified against each trace's
exact tab id. These runs explicitly allowed the 2.37.6 broker / 2.37.3
extension mismatch and are diagnostics, not synchronized release evidence.

The Safari 2.37.6 host app then passed a clean converter rebuild, Xcode compile,
embedded-extension validation, ad-hoc signing, and deep signature verification.
All critical bundled resources matched `dist/safari` byte-for-byte. This audit
found the converter's native 1.0 version default; BrowserCTRL 2.37.7 now passes
the manifest version and an encoded numeric build to every Xcode target and
fails packaging on any host/appex/manifest version or payload mismatch.

## 2026-08-13 — 2.39.0 isolated headless provider and live Chrome validation

BrowserCTRL 2.39.0 promotes headless mode from an architectural contract to a
working installed-Chrome execution provider. Each broker session owns a
separate ephemeral browser context and tab namespace; topology reconciliation
destroys the context when its session ends. Common executable discovery is
implemented for macOS, Linux, and Windows, with an explicit path override.

The provider now supports semantic scan/find/inspect, semantic and coordinate
click, typing/submission, field reads, page-owned right-click menus, hover/key/
select/checkbox input, selector/text/load waits, navigation, tabs, page and
container scrolling, outline/range text reads, snapshots, and viewport PNGs.
Real-Chrome fixtures verified `isTrusted:true` for typing, left click, and
right-click. Both semantic and coordinate clicks on a fixture labelled
"Delete account" were rejected until `confirmSensitive` was set. Unsupported
tools are omitted from MCP discovery via the provider's exact `supportedTools`
list and still fail explicitly if called directly.

Headless benchmark results:

- Hacker News task 151, before scroll support: 30,375 ms, 4 calls, one
  `CAPABILITY_UNAVAILABLE`, 127,441 tokens, and valid in-session screenshot.
- After scroll support: 38,980 ms, 3 calls, zero failures, 103,483 tokens.
- After provider-aware tool discovery: 47,600 ms, 3 calls, zero failures,
  81,149 tokens. Relative to the prior clean sample this is 21.6% fewer total
  tokens; wall-time movement is treated as model/site variance.
- IMDb task 29 exercised honest blocking behavior: IMDb returned 403 in the
  isolated runtime, so all requested facts were labelled unverified. The run
  completed in 42,958 ms with 6 successful calls, 134,143 tokens, and a valid
  screenshot. This is failure-handling evidence, not an accuracy pass.

Dropbox task 43 then verified the mutation tier against a live pricing UI. The
agent selected monthly billing, verified `?billing=monthly`, reported $11.99,
$18, and $30, and correctly explained the current Standard/Advanced taxonomy.
All 18 tool calls succeeded. Its broad 200-element scan contributed 73,415 of
117,201 tool-result bytes, so compact schema mode was extended to scan results.
A follow-up accurate run used 17 calls with zero failures and changed:

| Metric | Before compact scan | After | Change |
| --- | ---: | ---: | ---: |
| Tool-result bytes | 117,201 | 41,709 | -64.4% |
| Total tokens | 540,433 | 458,192 | -15.2% |
| End-to-end | 104,212 ms | 107,675 ms | +3.3% |

The action path differed by one call and did not repeat the broad scan, so the
end-to-end and token deltas are diagnostic rather than a controlled causal
claim. Deterministic unit coverage separately proves scan compaction retains
the actionable id, label, role, link, control state, and visibility fields
while removing geometry and repeated diagnostics.

Release validation:

- Chrome extension and broker synchronized at 2.39.0 after a Computer Use
  reload and broker restart; the live fixture suite passed 57/57.
- Headless installed-Chrome and broker/MCP integration smokes passed.
- Cross-browser target generation and manifest verification passed for Chrome,
  Firefox, and Safari.
- Safari host app built, embedded-extension validated, ad-hoc signed, and
  passed payload/version checks at 2.39.0 (build 2039000).
- The portable macOS broker app built and signed at 2.39.0.

The final synchronized headed-Chrome task-151 release sample completed in
36,592 ms with 4 calls, zero failures, 127,996 tokens, and an in-session
1280×720 screenshot pinned to trace tab `1780156689`. Its manifest independently
recorded the WebExtension provider plus broker and extension version 2.39.0,
so this is strict release evidence rather than a mixed-version diagnostic.
