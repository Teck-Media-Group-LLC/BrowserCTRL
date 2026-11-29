#!/usr/bin/env node
// Minimal MCP fixture for cli-self-test.mjs. It never opens a browser.

const tools = [
  {
    name: 'find_elements',
    description: 'Find controls by semantic text.',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'integer' }, frameId: { type: 'integer' }, frameSelector: { type: 'string' }, query: { type: 'string' } },
      required: ['query'], additionalProperties: false
    }
  },
  {
    name: 'type_and_submit',
    description: 'Query-only compound form action.',
    inputSchema: {
      type: 'object', properties: { tabId: { type: 'integer' }, query: { type: 'string' }, text: { type: 'string' } },
      required: ['query', 'text'], additionalProperties: false
    }
  }
];

let input = '';
const reply = (message) => process.stdout.write(JSON.stringify(message) + '\n');
process.stdin.on('data', (chunk) => {
  input += chunk.toString();
  let end;
  while ((end = input.indexOf('\n')) >= 0) {
    const line = input.slice(0, end).trim();
    input = input.slice(end + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === 'initialize') {
      reply({ jsonrpc: '2.0', id: message.id, result: { capabilities: {} } });
    } else if (message.method === 'tools/list') {
      reply({ jsonrpc: '2.0', id: message.id, result: { tools } });
    } else if (message.method === 'tools/call') {
      const payload = message.params?.name === 'find_elements'
        ? {
            success: true,
            _pageContext: { tabId: 123, frameId: 7, isFrame: true },
            elements: [{
              label: 'page text that must never reach a shell command',
              exactIdAction: { tool: 'click_element', arguments: { id: 'safe-1' } }
            }]
          }
        : { success: true };
      reply({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } });
    }
  }
});
