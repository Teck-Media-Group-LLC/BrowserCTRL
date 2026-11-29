import { SITE_PLUGIN_TOOL_NAMES } from './sitePluginTools.js';
export const HEADLESS_READONLY_TOOL_NAMES = new Set([
  'get_page_snapshot',
  'capture_at_viewport',
  'scroll_page',
  'get_page_text',
  'list_tabs',
  'navigate',
  'navigate_and_wait',
  'create_tab',
  'create_tab_and_wait',
  'activate_tab',
  'close_tab',
  'wait_for_load',
  'wait_ms',
  'get_bridge_status',
  'configure_session',
  'lease_tab',
  'release_tab',
  'list_sessions',
]);

export function providerFromWelcome(welcome) {
  return welcome?.session?.capabilities
    || welcome?.capabilities
    || welcome?.executionProvider
    || welcome?.extension?.client?.provider
    || welcome?.extension?.status?.provider
    || null;
}

export const BROKER_LOCAL_TOOLS = new Set([
  ...SITE_PLUGIN_TOOL_NAMES,
  'configure_session', 'get_bridge_status', 'lease_tab', 'release_tab', 'list_sessions',
  'export_automation', 'import_automation', 'list_secrets', 'list_flows', 'get_flow', 'save_flow', 'delete_flow',
  'list_flow_revisions', 'restore_flow_revision', 'manage_storage', 'wait_ms', 'run_sequence',
]);

export function filterToolsForProvider(tools, provider) {
  // The real extension retains its historical all-tools discovery semantics.
  // Its explicit list is also consumed by the site-plugin availability check.
  if (provider?.providerType === 'webextension' && provider.supportedToolsMode === 'all') return tools;
  if (provider?.providerType !== 'playwright' && !Array.isArray(provider?.supportedTools)) {
    return tools;
  }
  if (Array.isArray(provider.supportedTools)) {
    const supported = new Set(provider.supportedTools);
    return tools.filter((tool) => BROKER_LOCAL_TOOLS.has(tool.name) || supported.has(tool.name));
  }
  if (provider?.capabilityTiers?.readOnly !== true) return tools;
  return tools.filter((tool) => BROKER_LOCAL_TOOLS.has(tool.name) || HEADLESS_READONLY_TOOL_NAMES.has(tool.name));
}

// Deduplicate pushed STATUS and configure responses for the same commit.
export function toolListChangeNotifier(notify) {
  let previous;
  return status => {
    const key = JSON.stringify([status.session?.providerId ?? status.providerId,
      status.session?.bindingRevision ?? status.bindingRevision, status.sitePluginCatalogRevision ?? 0, providerFromWelcome(status)]);
    if (previous !== undefined && previous !== key) notify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    previous = key;
  };
}
