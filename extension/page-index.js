// Extension-isolated, per-document structural index. Never cache labels,
// values, visibility, geometry or authorization. Those are read at query time.
(() => {
  if (globalThis.__browserctrlPageIndex) return;
  const LIMIT = 30000;
  const nodes = new Set(), roots = new Set(), observers = new Map();
  const handles = new Map();
  let revision = 0, rebuilds = 0, updates = 0, truncated = false, url = location.href;
  let view = null;
  const owned = node => node?.nodeType === 1 &&
    (node.id?.startsWith('__browserctrl_') || node.closest?.('[id^="__browserctrl_"]'));
  const add = node => {
    if (node.nodeType !== 1 || owned(node)) return;
    if (nodes.has(node)) return;
    if (nodes.size >= LIMIT) { truncated = true; return; }
    nodes.add(node);
    view = null;
    if (node.shadowRoot) observe(node.shadowRoot);
    for (const child of node.children) add(child);
  };
  const apply = records => {
    let changed = false;
    for (const record of records) {
      if (owned(record.target) || record.attributeName === 'data-browserctrl-id') continue;
      changed = true;
      if (record.type === 'childList') {
        view = null;
        for (const node of record.addedNodes) add(node);
      }
    }
    if (changed) {
      revision++; updates++;
      for (const node of nodes) if (!node.isConnected) { nodes.delete(node); view = null; }
      for (const root of roots) if (root.host && !root.host.isConnected) {
        observers.get(root)?.disconnect(); observers.delete(root); roots.delete(root);
      }
    }
  };
  function observe(root) {
    if (roots.has(root)) return;
    roots.add(root);
    const observer = new MutationObserver(apply);
    observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
    observers.set(root, observer);
    for (const child of root.children) add(child);
  }
  const rebuild = () => {
    for (const observer of observers.values()) observer.disconnect();
    nodes.clear(); roots.clear(); observers.clear(); truncated = false;
    view = null;
    observe(document); revision++; rebuilds++;
  };
  const snapshot = () => {
    if (!roots.size || url !== location.href || truncated) { url = location.href; rebuild(); }
    // Drain synchronously: a caller can mutate and query in the same JS task.
    for (const observer of observers.values()) apply(observer.takeRecords());
    // attachShadow does not produce a document mutation. Detect roots attached
    // to existing hosts without patching the page's prototypes or history API.
    for (const node of nodes) if (node.shadowRoot && !roots.has(node.shadowRoot)) {
      observe(node.shadowRoot); revision++;
    }
    if (!view) {
      const byRoot = new Map([...roots].map(root => [root, []]));
      for (const node of nodes) byRoot.get(node.getRootNode())?.push(node);
      view = { nodes: [...nodes], roots: [...roots], byRoot };
    }
    return { ...view, revision, rebuilds, updates, truncated };
  };
  const signature = node => {
    const root = node.getRootNode();
    return JSON.stringify([location.href, node.tagName, node.getAttribute('role'), node.getAttribute('type'),
      node.getAttribute('name'), node.getAttribute('aria-label'), node.textContent?.slice(0, 2000), node.closest('a[href]')?.href,
      (node.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => root.getElementById?.(id)?.textContent),
      node.closest('tr,[role="row"],article,[role="dialog"],form')?.textContent?.slice(0, 2000)]);
  };
  const remember = (id, node) => {
    handles.delete(id);
    handles.set(id, { node, signature: signature(node) });
    while (handles.size > 1000) handles.delete(handles.keys().next().value);
  };
  const check = id => {
    const record = handles.get(id);
    if (!record) return /^(gf|scoped-)/.test(id)
      ? { success: false, code: 'STALE_ELEMENT', error: 'Discovery handle expired; resolve the element again.' }
      : { success: true, tracked: false };
    if (!record.node.isConnected || record.node.ownerDocument !== document || record.node.getAttribute('data-browserctrl-id') !== id
      || signature(record.node) !== record.signature) {
      return { success: false, code: 'STALE_ELEMENT', error: 'SPA replaced or repurposed the discovered control. Resolve it again before acting.' };
    }
    return { success: true };
  };
  Object.defineProperty(globalThis, '__browserctrlPageIndex', { value: Object.freeze({ snapshot, remember, check }) });
})();
