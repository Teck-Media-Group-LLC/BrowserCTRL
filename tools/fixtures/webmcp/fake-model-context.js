// Fake document.modelContext for the WebMCP fixture. The origin trial may be
// absent; this mirrors the tool list Chrome would expose, including the
// declarative form on the page.
(function () {
  const listeners = new Set();
  const origin = location.origin;
  const tools = new Map();
  function define(tool) {
    const stored = { origin, ...tool };
    tools.set(stored.origin + '\n' + stored.name, stored);
  }
  define({
    name: 'search_conversations',
    description: 'Search conversations on this site',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Search text' } }, required: ['query'] },
    annotations: { readOnlyHint: true, untrustedContentHint: true },
    async execute(args) { return { conversations: [], query: args && args.query || '' }; }
  });
  define({
    name: 'send_reply',
    description: 'Send a reply to the open conversation',
    inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'Reply text' } }, required: ['text'] },
    annotations: { readOnlyHint: false, consequentialHint: true },
    async execute(args, options) {
      if (options && options.signal && options.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      return { sent: true, text: String(args && args.text || '').slice(0, 200) };
    }
  });
  define({
    name: 'save_search',
    description: 'Save the current search',
    declarative: true,
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Saved search name' } }, required: ['name'] },
    annotations: { readOnlyHint: false },
    async execute(args) { return { saved: args && args.name || '' }; }
  });
  define({
    name: 'frame_note',
    description: 'Read a note from a named frame origin',
    origin: 'https://frames.example',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    async execute() { return { note: 'frame' }; }
  });
  function visible(options) {
    const from = options && Array.isArray(options.fromOrigins) ? options.fromOrigins : null;
    return [...tools.values()].filter(tool => from ? from.includes(tool.origin) : tool.origin === origin)
      .sort((left, right) => left.name.localeCompare(right.name));
  }
  function emit() {
    for (const listener of listeners) listener(new Event('toolchange'));
  }
  const model = {
    getTools(options) { return visible(options); },
    executeTool(tool, args, options) {
      const found = [...tools.values()].find(item => item.name === tool.name && item.origin === (tool.origin || origin));
      if (!found) return Promise.reject(new Error('missing tool'));
      return Promise.resolve(found.execute(args, options));
    },
    addEventListener(type, listener) { if (type === 'toolchange') listeners.add(listener); },
    removeEventListener(type, listener) { listeners.delete(listener); },
    registerTool(tool) { define(tool); emit(); }
  };
  Object.defineProperty(document, 'modelContext', { configurable: true, enumerable: true, get() { return model; } });
  window.__webmcpChangeReply = function () {
    const tool = tools.get(origin + '\nsend_reply');
    tool.description = 'Send a reply with a subject';
    tool.inputSchema = { type: 'object', properties: { text: { type: 'string' }, subject: { type: 'string' } }, required: ['text', 'subject'] };
    emit();
  };
})();
