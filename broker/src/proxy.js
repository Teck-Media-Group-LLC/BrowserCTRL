import { isIP } from 'node:net';
const invalid = () => { throw { code: 'INVALID_PROXY', message: 'Proxy requires an http/https/socks5 server address without credentials, path, query or fragment, and optional bypass and secret names.' }; };
export function validateProxy(proxy) {
  if (proxy === null) return null;
  if (!proxy || typeof proxy !== 'object' || Array.isArray(proxy) || Object.keys(proxy).some(key => !['server', 'bypass', 'usernameSecret', 'passwordSecret'].includes(key))) invalid();
  if (typeof proxy.server !== 'string' || !/^(https?|socks5):\/\//i.test(proxy.server) || /[\s\\]/.test(proxy.server)) invalid();
  let url;
  try { url = new URL(proxy.server); } catch { invalid(); }
  if (!['http:', 'https:', 'socks5:'].includes(url.protocol) || !url.hostname || url.username || url.password || proxy.server.includes('@') || !['', '/'].includes(url.pathname) || url.search || url.hash) invalid();
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!isIP(hostname) && (hostname.length > 253 || !hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)))) invalid();
  for (const key of ['usernameSecret', 'passwordSecret']) if (key in proxy && (typeof proxy[key] !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(proxy[key]))) invalid();
  if ('bypass' in proxy && (typeof proxy.bypass !== 'string' || /[\r\n]/.test(proxy.bypass))) invalid();
  return { server: `${url.protocol}//${url.host}`, ...Object.fromEntries(['bypass', 'usernameSecret', 'passwordSecret'].filter(key => key in proxy).map(key => [key, proxy[key]])) };
}
