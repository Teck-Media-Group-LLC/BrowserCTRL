// Safari fallback for browsers that do not support content_scripts[].world.
// The target-specific Safari build loads this in the isolated extension world;
// it injects capture.js as a web-accessible resource into the page's MAIN
// world, where wrapping console/fetch/XMLHttpRequest can observe page traffic.
(() => {
  const api = (typeof browser !== 'undefined' && browser?.runtime)
    ? browser
    : (typeof chrome !== 'undefined' ? chrome : null);
  if (!api?.runtime?.getURL) return;
  const script = document.createElement('script');
  script.src = api.runtime.getURL('capture.js');
  script.dataset.browserctrlCaptureLoader = '1';
  script.addEventListener('load', () => script.remove(), { once: true });
  script.addEventListener('error', () => script.remove(), { once: true });
  (document.documentElement || document.head).appendChild(script);
})();
