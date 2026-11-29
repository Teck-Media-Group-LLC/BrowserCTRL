// BrowserCTRL content script.
// Most DOM interactions happen via chrome.scripting.executeScript from the
// background service worker; this script just signals the extension is loaded
// and reserves a postMessage hook for future page-side coordination.

console.log('[browserctrl] content script loaded');

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  if (event.origin !== window.location.origin) return;
  if (event.data?.type === 'BROWSERCTRL_PAGE_HINT') {
    // Reserved for page-driven hints to the bridge (e.g. virtualized-list signals).
  }
});

// Native toolchange is page-authored. It only asks the background to re-list a
// tab the side panel or a discovery command is already watching.
function notifyWebmcpChange() {
  try { chrome.runtime.sendMessage({ type: 'WEBMCP_CHANGED' }); } catch { /* extension context may be gone */ }
}
try {
  const model = document.modelContext;
  if (model && typeof model.addEventListener === 'function') model.addEventListener('toolchange', notifyWebmcpChange);
} catch { /* modelContext can be missing or throw in this world */ }
try {
  const root = document.documentElement;
  if (root) {
    new MutationObserver(() => {
      const token = globalThis.__browserctrlWebmcpToken;
      const value = root.getAttribute('data-browserctrl-webmcp-change') || '';
      if (typeof token === 'string' && token && value.startsWith(token + ':')) notifyWebmcpChange();
    }).observe(root, { attributes: true, attributeFilter: ['data-browserctrl-webmcp-change'] });
  }
} catch { /* observation is best-effort */ }
