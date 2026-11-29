#!/usr/bin/env node
// Fast regression checks for the CLI-only model surface. These validate that
// schema guidance is visible without a registered MCP integration and that
// placeholder ids fail locally before any browser action is dispatched.

import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'browserctrl.mjs');
const FIXTURE = path.join(HERE, 'cli-self-test-fixture.mjs');
let passed = 0;
let failed = 0;

function run(args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
}

function ok(condition, label) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label}`);
  }
}

const help = run(['--help']);
ok(help.status === 0 && /JSON object/.test(help.stdout), '--help succeeds and documents JSON-object input');

const tools = run(['tools']);
ok(tools.status === 0, 'tools exits successfully');
ok(/^type_text\s+.*--query.*--submit.*--waitForNavigation/m.test(tools.stdout), 'tools exposes important type_text arguments');
ok(/PREFER `query`/.test(tools.stdout), 'tools exposes query-first guidance');
ok(/^type_and_submit\s+.*--query\*.*--text\*/m.test(tools.stdout), 'tools exposes dedicated query-only compound action');
ok(/^create_tab_and_wait\s+.*--url\*/m.test(tools.stdout), 'tools exposes atomic tab creation and load wait');
ok(/^navigate_and_wait\s+.*--historyAction/m.test(tools.stdout), 'tools exposes atomic history navigation');

const compact = run(['tools', '--compact-json']);
let compactSchemas = null;
try { compactSchemas = JSON.parse(compact.stdout); } catch {}
ok(compact.status === 0 && Array.isArray(compactSchemas) && compactSchemas.length > 40, 'compact schema discovery returns all tools in one JSON response');
ok(compactSchemas?.find((tool) => tool.name === 'type_and_submit')?.arguments?.query?.required === true,
  'compact schema marks required arguments and includes examples');

const filteredSummary = run(['tools', '--query', 'type_and_submit', '--limit', '1']);
ok(filteredSummary.status === 0 && /^type_and_submit\b/m.test(filteredSummary.stdout), 'filtered summary ranks an exact tool-name match first');
const filteredCompact = run(['tools', '--query', 'type_and_submit', '--limit', '1', '--compact-json']);
let filteredCompactSchemas = null;
try { filteredCompactSchemas = JSON.parse(filteredCompact.stdout); } catch {}
ok(filteredCompact.status === 0 && filteredCompactSchemas?.length === 1 && filteredCompactSchemas[0]?.name === 'type_and_submit',
  'filtered compact-json honors query and limit');
const filteredJson = run(['tools', '--query', 'type_and_submit', '--limit', '1', '--json']);
let filteredDefinitions = null;
try { filteredDefinitions = JSON.parse(filteredJson.stdout); } catch {}
ok(filteredJson.status === 0 && filteredDefinitions?.length === 1 && filteredDefinitions[0]?.name === 'type_and_submit',
  'filtered full JSON honors query and limit');
const badLimit = run(['tools', '--query', 'type', '--limit', '0']);
ok(badLimit.status === 2 && /--limit/.test(badLimit.stderr), 'invalid discovery limits fail locally');

const described = run(['describe', 'type_text']);
let schema = null;
try { schema = JSON.parse(described.stdout); } catch {}
ok(described.status === 0 && schema?.name === 'type_text', 'describe returns one tool definition');
ok(schema?.inputSchema?.properties?.submit?.enum?.includes('enter'), 'describe exposes atomic submit');
ok(schema?.examples?.some((example) => /--submit enter --waitForNavigation true/.test(example)), 'describe includes an atomic-submit example');

const compound = run(['describe', 'type_and_submit']);
let compoundSchema = null;
try { compoundSchema = JSON.parse(compound.stdout); } catch {}
ok(compound.status === 0 && compoundSchema?.inputSchema?.required?.includes('query'), 'type_and_submit requires query');
ok(compoundSchema?.inputSchema?.properties?.id === undefined, 'type_and_submit does not accept element ids');
ok(compoundSchema?.examples?.some((example) => /type_and_submit.*--query.*--text/.test(example)), 'type_and_submit has a direct CLI example');

const createAndWait = run(['describe', 'create_tab_and_wait']);
let createAndWaitSchema = null;
try { createAndWaitSchema = JSON.parse(createAndWait.stdout); } catch {}
ok(createAndWait.status === 0 && createAndWaitSchema?.inputSchema?.required?.includes('url'), 'create_tab_and_wait requires a URL');
ok(createAndWaitSchema?.inputSchema?.properties?.tabId === undefined, 'create_tab_and_wait cannot accept or invent a tab id');
ok(createAndWaitSchema?.examples?.some((example) => /create_tab_and_wait.*--url/.test(example)), 'create_tab_and_wait has a direct CLI example');

const navigateAndWait = run(['describe', 'navigate_and_wait']);
let navigateAndWaitSchema = null;
try { navigateAndWaitSchema = JSON.parse(navigateAndWait.stdout); } catch {}
ok(navigateAndWait.status === 0 && navigateAndWaitSchema?.inputSchema?.properties?.historyAction?.enum?.includes('back'), 'navigate_and_wait supports back history');
ok(navigateAndWaitSchema?.examples?.some((example) => /navigate_and_wait.*--historyAction back/.test(example)), 'navigate_and_wait has a back-navigation example');

const placeholder = run(['type_text', '--tabId', '123', '--id', 'PLACEHOLDER', '--text', 'test']);
let error = null;
try { error = JSON.parse(placeholder.stdout); } catch {}
ok(placeholder.status === 2 && error?.code === 'INVALID_PLACEHOLDER_ID', 'placeholder id is rejected locally');
ok(error?.recovery?.recommendedTool === 'find_elements' && /--query/.test(error?.recovery?.preferredAlternative || ''), 'placeholder error gives query-first recovery');

const positional = run(['create_tab_and_wait', '{"url":"https://en.wikipedia.org/"}', '--bogus', 'true']);
let positionalError = null;
try { positionalError = JSON.parse(positional.stdout); } catch {}
ok(positional.status === 2 && positionalError?.code === 'INVALID_ARGS'
  && positionalError?.recovery?.missingRequired?.length === 0
  && /bogus/.test(positionalError?.error || ''), 'positional JSON object is parsed and merged with flags before local validation');

const missing = run(['create_tab_and_wait', '{}']);
let missingError = null;
try { missingError = JSON.parse(missing.stdout); } catch {}
ok(missing.status === 2 && missingError?.code === 'INVALID_ARGS' && missingError?.recovery?.missingRequired?.includes('url'),
  'missing required JSON argument fails locally with exact field');
ok(/create_tab_and_wait --url/.test(missingError?.recovery?.example || ''), 'invalid args includes a copyable corrected example');

const malformed = run(['create_tab_and_wait', '{url:"https://en.wikipedia.org/"}']);
let malformedError = null;
try { malformedError = JSON.parse(malformed.stdout); } catch {}
ok(malformed.status === 2 && malformedError?.code === 'INVALID_JSON_ARGUMENT'
  && malformedError?.recovery?.acceptedForms?.length === 2, 'malformed positional JSON fails explicitly with both accepted forms');

const framedFind = run(['find_elements', '--frameSelector', 'iframe', '--query', 'Save'], { BROWSERCTRL_MCP_SERVER: FIXTURE });
let framedFindResult = null;
try { framedFindResult = JSON.parse(framedFind.stdout); } catch {}
const nextCommand = framedFindResult?.elements?.[0]?.nextCommand || '';
ok(framedFind.status === 0 && nextCommand === 'browserctrl click_element --tabId 123 --frameId 7 --id safe-1',
  'find_elements nextCommand uses resolved page-context tab/frame IDs for frameSelector input');

const deadTransport = run(['tools'], { BROWSERCTRL_MCP_SERVER: path.join(HERE, 'missing-mcp-server.mjs') });
ok(deadTransport.status === 1 && /MCP server exited/.test(deadTransport.stderr), 'MCP child failure exits nonzero with a useful diagnostic');

console.log(`\ncli-self-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
