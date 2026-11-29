// Bind a WebSocketServer to host:port with optional fallback on EADDRINUSE.
// Reused for both the extension endpoint and the client endpoint.

import { WebSocketServer } from 'ws';

function attemptListen({ host, port, maxPayload }) {
  return new Promise((resolve, reject) => {
    let wss;
    try {
      wss = new WebSocketServer({ host, port, ...(maxPayload ? { maxPayload } : {}) });
    } catch (err) {
      reject(err);
      return;
    }
    const cleanup = () => {
      wss.off('listening', handleListening);
      wss.off('error', handleError);
    };
    const handleListening = () => {
      cleanup();
      resolve(wss);
    };
    const handleError = (err) => {
      cleanup();
      try { wss.close(() => {}); } catch {}
      reject(err);
    };
    wss.once('listening', handleListening);
    wss.once('error', handleError);
  });
}

export async function bindWebSocketServer({
  host,
  requestedPort,
  autoFallback,
  fallbackAttempts,
  label = 'ws',
  // Frame-size cap (ws default is 100MiB — far more than any legitimate
  // bridge message). Callers pass a per-endpoint budget.
  maxPayload
}) {
  const maxAttempts = autoFallback ? Math.max(0, fallbackAttempts) : 0;
  const triedPorts = [];
  let lastError = null;
  let attempt = 0;

  for (let candidatePort = requestedPort; candidatePort <= 65535; candidatePort += 1) {
    if (attempt > maxAttempts) break;

    triedPorts.push(candidatePort);
    try {
      const wss = await attemptListen({ host, port: candidatePort, maxPayload });
      return {
        wss,
        listeningPort: candidatePort,
        fallbackUsed: candidatePort !== requestedPort,
        triedPorts
      };
    } catch (err) {
      lastError = err;
      if (err?.code !== 'EADDRINUSE') throw err;
      if (attempt >= maxAttempts || candidatePort >= 65535) break;
      attempt += 1;
      console.error(`[browserctrl-broker:${label}] Port ${candidatePort} in use, trying ${candidatePort + 1}`);
    }
  }

  const tried = triedPorts.join(', ');
  throw new Error(
    `Could not bind ${label} endpoint on ${host} (tried ports ${tried}). ` +
    `Last error: ${lastError?.message || 'unknown'}. ` +
    (autoFallback
      ? 'Increase --fallback-attempts or pick a free base port.'
      : 'Enable --auto-fallback or free the requested port.')
  );
}
