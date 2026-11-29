// Shared Node-side policy; parity tested against the extension copy.
export function contextFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl || '');
    return { origin: u.origin, host: u.host };
  } catch {
    return { origin: null, host: null };
  }
}

// Site lists intentionally accept both familiar host patterns and pasted
// URLs. URL entries are origin-scoped: a path/query/hash must never make a
// site policy silently narrower than the same site's origin.
export function isFilesystemSitePattern(value) {
  return typeof value === 'string' && /^(?:\/|~|\.\/|\\\\|[A-Za-z]:[\\/])/.test(value.trim());
}

export function normalizeSitePattern(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (!raw || isFilesystemSitePattern(raw)) return null;
  if (/^https?:\/\//.test(raw)) {
    try {
      const url = new URL(raw);
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin.toLowerCase();
    } catch {}
  }
  return raw.replace(/\/+$/, '');
}

// These lists restrict access, and an empty list means "every site". So an
// invalid stored entry (e.g. a folder path saved by an older options page)
// becomes a pattern that never matches instead of being dropped: dropping
// the only entry would silently widen the list to allow-all.
export function normalizeSitePatterns(values) {
  if (!Array.isArray(values)) return [];
  return values
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => normalizeSitePattern(value) || `invalid-pattern:${value.trim()}`);
}

export function patternsAllow(origin, host, patterns = []) {
  if (!patterns.length) return { ok: true, reason: 'no allowlist configured (allow-all)' };
  if (!origin) return { ok: false, reason: 'cannot determine origin' };

  for (const raw of patterns) {
    const pattern = normalizeSitePattern(raw);
    if (!pattern) continue;
    if (pattern.includes('*')) {
      const regex = new RegExp(
        '^' + pattern
          .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*') + '$',
        'i'
      );
      if (regex.test(origin) || regex.test(host)) {
        return { ok: true, reason: `matched ${pattern}` };
      }
    } else if (
      pattern.toLowerCase() === origin.toLowerCase() ||
      pattern.toLowerCase() === (host || '').toLowerCase()
    ) {
      return { ok: true, reason: `exact match ${pattern}` };
    }
  }
  return { ok: false, reason: `origin ${origin} not in allowlist` };
}

// Pure site guard: a frame is authorized against its own document URL.
export function secretGuardsAllowed(guards, url) {
  if (guards === undefined) return { ok: true };
  const { origin, host } = contextFromUrl(url);
  if (!Array.isArray(guards) || !guards.length) return { ok: false, name: '(invalid guard)' };
  for (const guard of guards) {
    if (!guard || !Array.isArray(guard.origins) || !guard.origins.length
        || guard.origins.some(p => !normalizeSitePattern(p))
        || !origin || origin === 'null' || !patternsAllow(origin, host, guard.origins).ok) {
      return { ok: false, name: guard?.name || '(invalid guard)' };
    }
  }
  return { ok: true };
}

