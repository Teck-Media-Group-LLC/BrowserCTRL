#!/usr/bin/env node
// browserctrl — a thin CLI over the BrowserCTRL bridge, so the same browser control
// the MCP tools expose is drivable from a shell (the `computerctrl` analog for
// the browser). It spawns the MCP server and speaks MCP stdio JSON-RPC; every
// registered tool is callable by name.
//
//   browserctrl <tool> [--key value ...]      invoke any tool with flags
//   browserctrl <tool> '{"key":"value"}'    invoke with one JSON object
//   browserctrl tools                          list tools with concise schemas
//   browserctrl tools --query <term> --limit N filtered schema discovery
//   browserctrl tools --compact-json           model-friendly schema bundle
//   browserctrl tools --json                   full MCP tool definitions
//   browserctrl describe <tool>                full schema + safe examples
//   browserctrl navigate --url https://x.com   e.g. drive the page
//   browserctrl record --url <u> --seconds 8 [--bodies] [--out cap.har]
//                                              one-shot: navigate, record, save HAR
//
// Values are parsed as JSON when possible (numbers/bools/objects), else strings.
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The override is a deterministic fixture seam for CLI regression tests.
const MCP_SERVER = process.env.BROWSERCTRL_MCP_SERVER || path.join(HERE, '..', 'mcp-server', 'index.js');

const argv = process.argv.slice(2);
const cmd = argv[0];
// Local credential management never starts MCP or contacts the broker.
if (cmd === 'profiles' || cmd === 'storage-states') {
  try {
    const { CredentialStores } = await import('../broker/src/credentialStores.js');
    const stores = new CredentialStores();
    const [op, name, ...extra] = argv.slice(1);
    if (op === 'list' && name === undefined) fs.writeSync(1, JSON.stringify(stores.list(cmd), null, 2) + '\n');
    else if (op === 'delete' && name && !extra.length) { stores.delete(cmd, name); fs.writeSync(1, 'Deleted.\n'); }
    else throw new Error('Usage: browserctrl profiles|storage-states list | delete NAME');
  } catch (error) { fs.writeSync(2, `browserctrl ${cmd}: ${error.code || 'INVALID_ARGS'}: ${error.message}\n`); process.exit(1); }
  process.exit(0);
}
const helpText = () => 'usage: browserctrl <tool|record|tools|describe|secrets|profiles|storage-states> [arguments]\n' +
  '  browserctrl tools                       list tools with descriptions + argument names\n' +
  '  browserctrl tools --compact-json        compact schemas + examples in one JSON response\n' +
  '  browserctrl tools --json                print full MCP tool definitions as JSON\n' +
  '  browserctrl tools --query term --limit N  filter discovery by tool name/description (1–100)\n' +
  '  browserctrl describe <tool>             print one full schema + examples\n' +
  '  browserctrl <tool> --k v ...            invoke using flags\n' +
  '  browserctrl <tool> \'{"k":"v"}\'        invoke using one JSON object\n' +
  '  browserctrl record --url U [--seconds N] [--bodies] [--out f.har]\n\n' +
  'Values are JSON-parsed. Flags may follow a JSON object and override its keys.\n' +
  'Element ids are opaque temporary handles. Prefer --query; never type PLACEHOLDER or invent an id.\n' +
  'Example: browserctrl type_and_submit \'{"tabId":123,"query":"Search Wikipedia","text":"Browser extension"}\'';
if (!cmd || cmd === '-h' || cmd === '--help') {
  console.log(helpText());
  process.exit(0);
}

// --key value pairs -> args object (JSON-coerce values)
function parseFlags(list) {
  const out = {};
  for (let i = 0; i < list.length; i++) {
    if (!list[i].startsWith('--')) continue;
    const key = list[i].slice(2);
    const raw = (i + 1 < list.length && !list[i + 1].startsWith('--')) ? list[++i] : 'true';
    try { out[key] = JSON.parse(raw); } catch { out[key] = raw; }
  }
  return out;
}

function parseInvocationArgs(list) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < list.length; i++) {
    const token = list[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const key = token.slice(2);
    const raw = (i + 1 < list.length && !list[i + 1].startsWith('--')) ? list[++i] : 'true';
    try { flags[key] = JSON.parse(raw); } catch { flags[key] = raw; }
  }
  if (positional.length === 0) return { args: flags };
  if (positional.length > 1) {
    return {
      error: {
        success: false,
        code: 'INVALID_POSITIONAL_ARGS',
        error: `Expected one JSON object or --key value flags; received ${positional.length} positional arguments.`,
        recovery: {
          acceptedForms: [`browserctrl ${cmd} --key value`, `browserctrl ${cmd} '{"key":"value"}'`],
          instruction: 'Combine all arguments into one JSON object, or express each argument as a --key value pair.'
        }
      }
    };
  }
  let object;
  try { object = JSON.parse(positional[0]); } catch (err) {
    return {
      error: {
        success: false,
        code: 'INVALID_JSON_ARGUMENT',
        error: `The positional argument is not valid JSON: ${err?.message || 'parse failed'}`,
        recovery: {
          acceptedForms: [`browserctrl ${cmd} --key value`, `browserctrl ${cmd} '{"key":"value"}'`],
          instruction: 'Pass a single valid JSON object, including double quotes around property names, or use flags.'
        }
      }
    };
  }
  if (!object || Array.isArray(object) || typeof object !== 'object') {
    return {
      error: {
        success: false,
        code: 'INVALID_JSON_ARGUMENT',
        error: 'The positional JSON value must be an object.',
        recovery: {
          acceptedForms: [`browserctrl ${cmd} --key value`, `browserctrl ${cmd} '{"key":"value"}'`]
        }
      }
    };
  }
  return { args: { ...object, ...flags }, inputForm: 'json-object' };
}

// Secrets never start the MCP client or contact a broker.
if (cmd === 'secrets') {
  try {
    const { listSecrets, setSecret, deleteSecret } = await import('../broker/src/secrets.js');
    const [op, name, flag, origins, ...extra] = argv.slice(1);
    if (op === 'list' && !name) console.log(JSON.stringify(listSecrets(), null, 2));
    else if (op === 'delete' && name && !flag) { deleteSecret(name); console.log('Secret deleted.'); }
    else if (['set', 'set-totp'].includes(op) && name && flag === '--origins' && origins && !extra.length) {
      let input = '';
      if (process.stdin.isTTY) {
        process.stderr.write(op === 'set' ? 'Password (hidden): ' : 'TOTP seed or URI (hidden): ');
        input = await new Promise((resolve, reject) => {
          const wasRaw = process.stdin.isRaw;
          process.stdin.setRawMode(true);
          process.stdin.setEncoding('utf8');
          process.stdin.resume();
          const finish = (error) => {
            process.stdin.off('data', onData);
            process.stdin.setRawMode(wasRaw);
            process.stdin.pause();
            process.stderr.write('\n');
            error ? reject(error) : resolve(input);
          };
          const onData = chunk => {
            for (const char of chunk) {
              if (char === '\u0003' || char === '\u0004') return finish(new Error('Secret entry canceled.'));
              if (char === '\r' || char === '\n') return finish();
              if (char === '\u007f' || char === '\b') input = [...input].slice(0, -1).join('');
              else input += char;
            }
          };
          process.stdin.on('data', onData);
        });
      } else {
        process.stdin.setEncoding('utf8');
        for await (const chunk of process.stdin) input += chunk;
        input = input.replace(/\r?\n$/, '');
      }
      setSecret(name, op === 'set' ? 'password' : 'totp', input, origins.split(',').map(p => p.trim()));
      console.log('Secret saved.');
    } else throw new Error('Usage: browserctrl secrets list | delete NAME | set NAME --origins p1,p2 | set-totp NAME --origins p1,p2. Values are read from hidden TTY input or stdin.');
    process.exit(0);
  } catch (error) { console.error(`browserctrl secrets: ${error.message}`); process.exit(1); }
}

// ---- MCP stdio client (newline-delimited JSON-RPC) ----
const server = spawn('node', [MCP_SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
let nextId = 1; const pending = new Map(); let buf = '';
let closingServer = false;
let transportFailure = null;
let stderrTail = '';
const failPending = (err) => {
  for (const request of pending.values()) {
    clearTimeout(request.timer);
    request.reject(err);
  }
  pending.clear();
};
server.stdout.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!l) continue;
    try {
      const m = JSON.parse(l);
      if (m.id !== undefined && pending.has(m.id)) {
        const request = pending.get(m.id);
        pending.delete(m.id);
        clearTimeout(request.timer);
        if (m.error) request.reject(new Error(`JSON-RPC ${request.method} failed: ${m.error.message || m.error.code || 'unknown error'}`));
        else request.resolve(m);
      }
    } catch {}
  }
});
server.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk.toString()).slice(-1200); });
server.on('error', (err) => {
  transportFailure = err;
  failPending(err);
});
server.on('exit', (code, signal) => {
  if (closingServer) return;
  transportFailure = new Error(`MCP server exited${signal ? ` (${signal})` : ` with code ${code}`}${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`);
  failPending(transportFailure);
});
server.stdin.on('error', (err) => {
  if (closingServer) return;
  transportFailure = err;
  failPending(err);
});
const rpc = (method, p = {}, tmo = 180000) => new Promise((res, rej) => {
  if (transportFailure) { rej(transportFailure); return; }
  const id = nextId++;
  const timer = setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, tmo);
  timer.unref?.();
  pending.set(id, { resolve: res, reject: rej, method, timer });
  try {
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: p }) + '\n');
  } catch (err) {
    clearTimeout(timer);
    pending.delete(id);
    rej(err);
  }
});
const toolCall = async (name, args) => {
  const r = await rpc('tools/call', { name, arguments: args });
  const content = r.result?.content;
  if (!Array.isArray(content)) throw new Error('MCP tools/call response had no content array');
  const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return { text, isError: r.result?.isError === true, raw: r };
};
// Tool JSON comes wrapped in an untrusted-content quarantine banner for
// page-sourced tools — unwrap it so the CLI prints clean JSON.
const unwrap = (text) => {
  const m = text.match(/==== BEGIN UNTRUSTED PAGE CONTENT ====\n([\s\S]*?)\n==== END UNTRUSTED PAGE CONTENT ====/);
  try { return JSON.parse(m ? m[1] : text); } catch { return null; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TOOL_EXAMPLES = {
  get_bridge_status: ['browserctrl get_bridge_status'],
  list_tabs: ['browserctrl list_tabs'],
  create_tab: ['browserctrl create_tab --url https://en.wikipedia.org/'],
  create_tab_and_wait: ['browserctrl create_tab_and_wait --url https://en.wikipedia.org/ --timeoutMs 15000'],
  navigate_and_wait: [
    'browserctrl navigate_and_wait --tabId 123 --historyAction back',
    'browserctrl navigate_and_wait --tabId 123 --url https://example.com/'
  ],
  wait_for_load: ['browserctrl wait_for_load --tabId 123'],
  find_elements: ['browserctrl find_elements --tabId 123 --query "Search Wikipedia"'],
  click_element: ['browserctrl click_element --tabId 123 --query "Learn more" --waitForNavigation true'],
  type_text: [
    'browserctrl type_text --tabId 123 --query "Search Wikipedia" --text "Browser extension"',
    'browserctrl type_text --tabId 123 --query "Search Wikipedia" --text "Browser extension" --submit enter --waitForNavigation true'
  ],
  type_and_submit: [
    'browserctrl type_and_submit --tabId 123 --query "Search Wikipedia" --text "Browser extension"'
  ],
  press_key: ['browserctrl press_key --tabId 123 --query "Search Wikipedia" --key Enter'],
  get_page_snapshot: ['browserctrl get_page_snapshot --tabId 123'],
  get_page_text: ['browserctrl get_page_text --tabId 123 --maxChars 4000'],
  close_tab: ['browserctrl close_tab --tabId 123'],
  recording_diagnostics: ['browserctrl recording_diagnostics --tabId 123'],
  start_recording: ['browserctrl start_recording --name "weekly-status-update"'],
  stop_recording: ['browserctrl stop_recording'],
  read_recording: ['browserctrl read_recording --recordingId recording-123'],
  list_flows: ['browserctrl list_flows'],
  get_flow: ['browserctrl get_flow --name google-toy-search-smoke-20260919'],
  save_flow: ['browserctrl save_flow \'{"flow":{"flowFormat":1,"name":"google-toy-search-smoke-20260919","description":"Search smoke flow","steps":[{"tool":"create_tab_and_wait","args":{"url":"https://www.google.com/"},"saveAs":"tab"}]}}\'']
};

const conciseDescription = (text, max = 280) => {
  const oneLine = String(text || '').replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? oneLine.slice(0, max - 1) + '…' : oneLine;
};

const schemaArgs = (tool) => {
  const properties = tool?.inputSchema?.properties || {};
  const required = new Set(tool?.inputSchema?.required || []);
  return Object.keys(properties).map((name) => `--${name}${required.has(name) ? '*' : ''}`);
};

const compactToolSchema = (tool) => {
  const properties = tool?.inputSchema?.properties || {};
  const required = new Set(tool?.inputSchema?.required || []);
  return {
    name: tool.name,
    description: conciseDescription(tool.description),
    arguments: Object.fromEntries(Object.entries(properties).map(([name, schema]) => [name, {
      required: required.has(name) || undefined,
      type: schema.type,
      enum: schema.enum,
      description: conciseDescription(schema.description, 160) || undefined
    }])),
    examples: TOOL_EXAMPLES[tool.name] || []
  };
};

const selectTools = (definitions, flags) => {
  const rawQuery = flags.query;
  if (rawQuery !== undefined && typeof rawQuery !== 'string') {
    return { error: '--query must be a string.' };
  }
  const query = rawQuery?.trim().toLowerCase() || '';
  const rawLimit = flags.limit;
  if (rawLimit !== undefined && (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100)) {
    return { error: '--limit must be an integer from 1 through 100.' };
  }
  const matches = query
    ? definitions.map((tool) => {
      const name = tool.name.toLowerCase();
      const description = String(tool.description || '').toLowerCase();
      const rank = name === query ? 3 : (name.includes(query) ? 2 : (description.includes(query) ? 1 : 0));
      return { tool, rank };
    }).filter((entry) => entry.rank > 0)
      .sort((a, b) => b.rank - a.rank || a.tool.name.localeCompare(b.tool.name))
      .map((entry) => entry.tool)
    : definitions;
  return { tools: rawLimit === undefined ? matches : matches.slice(0, rawLimit) };
};

const cliRecoveryFor = (toolName, tool, args = {}) => ({
  acceptedForms: [
    `browserctrl ${toolName} --key value`,
    `browserctrl ${toolName} '{"key":"value"}'`
  ],
  missingRequired: (tool?.inputSchema?.required || []).filter((key) => !(key in args)),
  example: TOOL_EXAMPLES[toolName]?.[0] || `browserctrl describe ${toolName}`,
  schemaCommand: `browserctrl describe ${toolName}`,
  compactSchemaCommand: `browserctrl tools --query ${toolName} --compact-json --limit 1`
});

const validateAgainstSchema = (toolName, tool, args) => {
  if (!tool) {
    return {
      success: false,
      code: 'UNKNOWN_TOOL',
      error: `Unknown BrowserCTRL tool ${JSON.stringify(toolName)}.`,
      recovery: { compactSchemaCommand: 'browserctrl tools --query <tool-name> --compact-json --limit 12' }
    };
  }
  const missing = (tool.inputSchema?.required || []).filter((key) => !(key in args));
  const known = new Set(Object.keys(tool.inputSchema?.properties || {}));
  const unknown = tool.inputSchema?.additionalProperties === false
    ? Object.keys(args).filter((key) => !known.has(key))
    : [];
  if (!missing.length && !unknown.length) return null;
  return {
    success: false,
    code: 'INVALID_ARGS',
    error: [
      missing.length ? `Missing required argument${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}.` : '',
      unknown.length ? `Unknown argument${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}.` : ''
    ].filter(Boolean).join(' '),
    recovery: cliRecoveryFor(toolName, tool, args)
  };
};

const printToolSummary = (tool) => {
  const args = schemaArgs(tool);
  console.log(`${tool.name}${args.length ? `  ${args.join(' ')}` : ''}`);
  console.log(`  ${conciseDescription(tool.description)}`);
};

const PLACEHOLDER_ID = /^(?:placeholder|replace[_-]?me|todo|tbd|example|sample|your[_-]?id|element[_-]?id|null|undefined)$/i;
const validateInvocation = (toolName, args) => {
  if (typeof args.id === 'string' && PLACEHOLDER_ID.test(args.id.trim())) {
    return {
      success: false,
      code: 'INVALID_PLACEHOLDER_ID',
      error: `Refusing placeholder element id ${JSON.stringify(args.id)}. BrowserCTRL ids are opaque temporary handles and must never be invented.`,
      recovery: {
        instruction: 'Remove --id and pass --query with the visible semantic label, or copy an exact id from the latest find_elements result.',
        recommendedTool: 'find_elements',
        preferredAlternative: `${toolName} --query "<visible label>"`
      }
    };
  }
  return null;
};

// Only render copyable commands from broker-generated safe identifiers and
// numeric tab ids. Never interpolate page-authored labels/text into a shell
// command: a hostile page could otherwise turn a convenience hint into shell
// injection when copied.
const positiveInt = (value) => Number.isInteger(value) && value > 0 ? value : null;
const frameInt = (value) => Number.isInteger(value) && value >= 0 ? value : null;
const commandContextIds = (payload, callArgs) => ({
  tabId: positiveInt(payload?._pageContext?.tabId) || positiveInt(payload?.tabId) || positiveInt(callArgs?.tabId),
  frameId: frameInt(payload?._pageContext?.frameId) ?? frameInt(payload?.frameId) ?? frameInt(callArgs?.frameId)
});

const safeSuggestedCommand = (suggestion, context = {}) => {
  const tool = suggestion?.tool;
  if (typeof tool !== 'string' || !/^[a-z][a-z0-9_]*$/.test(tool)) return null;
  const parts = ['browserctrl', tool];
  let hasExactId = false;
  // Context comes only from numeric bridge/request identifiers. Do not render
  // labels, queries, selectors, or other page-authored text into copyable shell
  // commands.
  if (positiveInt(context.tabId)) parts.push('--tabId', String(context.tabId));
  if (frameInt(context.frameId) !== null) parts.push('--frameId', String(context.frameId));
  for (const [key, value] of Object.entries(suggestion.arguments || {})) {
    if (key !== 'id') continue;
    if (Number.isInteger(value) && value > 0) { parts.push('--id', String(value)); hasExactId = true; }
    else if (typeof value === 'string' && /^[a-z0-9_-]{1,120}$/i.test(value)) { parts.push(`--${key}`, value); hasExactId = true; }
  }
  // A query recommendation cannot be copied safely because its text is page
  // content. An exact id is sufficient; wait_for_load is the sole tab-only
  // follow-up currently emitted by this CLI.
  if (!hasExactId && !(tool === 'wait_for_load' && positiveInt(context.tabId))) return null;
  return parts.length > 2 ? parts.join(' ') : null;
};

const enrichCliResult = (toolName, payload, callArgs = {}) => {
  if (!payload || typeof payload !== 'object') return payload;
  const out = { ...payload };
  if (toolName === 'create_tab' && payload.success !== false && Number.isInteger(payload.tabId)) {
    out.suggestedAction = { tool: 'wait_for_load', arguments: { tabId: payload.tabId } };
  }
  const context = commandContextIds(out, callArgs);
  const nextCommand = safeSuggestedCommand(out.suggestedAction, context);
  if (nextCommand) out.nextCommand = nextCommand;
  if (toolName === 'find_elements' && Array.isArray(payload.elements)) {
    out.elements = payload.elements.map((element) => {
      const command = safeSuggestedCommand(element?.exactIdAction, context);
      return command ? { ...element, nextCommand: command } : element;
    });
  }
  return out;
};

async function main() {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'browserctrl', version: '1.0.0' } });
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');

  if (cmd === 'tools' || cmd === 'describe') {
    const r = await rpc('tools/list', {});
    const definitions = r.result?.tools || [];
    if (cmd === 'describe') {
      const requested = argv[1];
      const tool = definitions.find((entry) => entry.name === requested);
      if (!tool) {
        console.error(`unknown tool: ${requested || '(missing)'}\nUse: browserctrl tools`);
        return 2;
      }
      console.log(JSON.stringify({ ...tool, examples: TOOL_EXAMPLES[tool.name] || [] }, null, 2));
      return 0;
    }
    const flags = parseFlags(argv.slice(1));
    const selected = selectTools(definitions, flags);
    if (selected.error) {
      console.error(`tools: ${selected.error}`);
      return 2;
    }
    if (flags.json === true) console.log(JSON.stringify(selected.tools, null, 2));
    else if (flags['compact-json'] === true || flags.compactJson === true) {
      console.log(JSON.stringify(selected.tools.map(compactToolSchema), null, 2));
    }
    else for (const tool of selected.tools) printToolSummary(tool);
    return 0;
  }

  // Convenience recorder: navigate -> record N seconds -> save HAR.
  if (cmd === 'record') {
    const f = parseFlags(argv.slice(1));
    const url = f.url; const seconds = Number(f.seconds || 6);
    const out = f.out || 'capture.har';
    if (!url) { console.error('record: --url required'); return 2; }
    // reuse an existing tab if given, else open one
    let tabId = f.tabId;
    if (!tabId) {
      const nav = unwrap((await toolCall('navigate', { url })).text) || {};
      tabId = nav.tabId ?? nav.tab?.id ?? null;
    } else {
      await toolCall('navigate', { url, tabId });
    }
    await toolCall('record_network', { op: 'start', includeBodies: f.bodies === true, ...(tabId ? { tabId } : {}) });
    console.error(`recording ${url} for ${seconds}s${f.bodies ? ' (with bodies)' : ''}...`);
    await sleep(seconds * 1000);
    const stop = unwrap((await toolCall('record_network', { op: 'stop', ...(tabId ? { tabId } : {}) })).text);
    // The server persists the HAR to disk and returns harPath (HAR can be MBs).
    if (!stop || (!stop.harPath && !stop.har)) { console.error('no HAR returned:', JSON.stringify(stop)); return 1; }
    if (stop.harPath) {
      fs.copyFileSync(stop.harPath, out);
    } else {
      fs.writeFileSync(out, JSON.stringify(stop.har, null, 2));
    }
    const n = stop.entryCount ?? stop.har?.log?.entries?.length ?? '?';
    console.log(`wrote ${out} — ${n} requests, ${stop.durationMs}ms${stop.harBytes ? ', ' + Math.round(stop.harBytes/1024) + 'KB' : ''}`);
    if (stop.summary) {
      const top = stop.summary.entries.slice(0, 12)
        .map((e) => `  ${String(e.status).padEnd(4)} ${e.method.padEnd(4)} ${e.type || ''}  ${e.url.slice(0, 90)}`);
      console.log(top.join('\n'));
    }
    return 0;
  }

  // Generic: invoke any tool with either --flags or one positional JSON object.
  const parsed = parseInvocationArgs(argv.slice(1));
  if (parsed.error) {
    console.log(JSON.stringify(parsed.error, null, 2));
    return 2;
  }
  const args = parsed.args;
  const listed = await rpc('tools/list', {});
  const tool = (listed.result?.tools || []).find((entry) => entry.name === cmd);
  const schemaError = validateAgainstSchema(cmd, tool, args);
  if (schemaError) {
    console.log(JSON.stringify(schemaError, null, 2));
    return 2;
  }
  const validationError = validateInvocation(cmd, args);
  if (validationError) {
    console.log(JSON.stringify(validationError, null, 2));
    return 2;
  }
  const { text, isError } = await toolCall(cmd, args);
  const json = unwrap(text);
  const enriched = enrichCliResult(cmd, json, args);
  if (enriched?.code === 'INVALID_ARGS') enriched.cliRecovery = cliRecoveryFor(cmd, tool, args);
  console.log(json ? JSON.stringify(enriched, null, 2) : text);
  return isError ? 1 : 0;
}

main().then((code) => {
  closingServer = true;
  server.kill();
  process.exitCode = code;
}).catch((e) => {
  console.error(`browserctrl: ${e?.message || e}`);
  closingServer = true;
  server.kill();
  process.exitCode = 1;
});
