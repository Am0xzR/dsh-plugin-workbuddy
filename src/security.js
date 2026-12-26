import { WorkBuddyError } from './errors.js';

function stripBrackets(hostname) {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

export function isLoopbackHost(hostname) {
  const host = stripBrackets(String(hostname).toLowerCase());
  return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** Exact host match, or `*.example.com` for any strict subdomain. */
export function isHostAllowed(hostname, patterns) {
  const host = String(hostname).toLowerCase().replace(/\.$/, '');
  return patterns.some((raw) => {
    const pattern = String(raw).toLowerCase();
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      return host.length > suffix.length + 1 && host.endsWith(`.${suffix}`);
    }
    return host === pattern;
  });
}

/** Validate one allowlist entry without silently accepting URLs, ports or paths. */
export function validateHostPattern(pattern) {
  if (typeof pattern !== 'string') return false;
  const value = pattern.trim();
  if (value.length === 0 || value.length > 253) return false;
  if (/[\s/:@?#]/.test(value)) return false;
  if (value.startsWith('*.')) {
    const suffix = value.slice(2);
    if (suffix === 'localhost' || /^127(?:\.\d{1,3}){3}$/.test(suffix)) return false;
    return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(suffix);
  }
  if (value === 'localhost') return true;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(value);
}

export function normalizeHostPatterns(patterns) {
  return [...new Set(patterns.map((pattern) => pattern.trim().toLowerCase()))];
}

/**
 * Parse and check an outbound URL before any credential is attached.
 * HTTPS is required except for explicitly enabled loopback development.
 */
export function assertAllowedUrl(raw, patterns, { allowInsecureLoopback = false, label = 'url' } = {}) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw denied(label);
  }
  if (url.username || url.password) throw denied(label);
  const https = url.protocol === 'https:';
  const loopbackHttp = url.protocol === 'http:' && allowInsecureLoopback && isLoopbackHost(url.hostname);
  if ((!https && !loopbackHttp) || !isHostAllowed(url.hostname, patterns)) throw denied(label);
  return url;
}

function denied(label) {
  const target = /^[a-z0-9-]{1,24}$/.test(label) ? label : 'url';
  return new WorkBuddyError(
    'URL_NOT_ALLOWED',
    `WorkBuddy URL is not allowed (code: URL_NOT_ALLOWED; target: ${target}).`,
    { stage: 'security' },
  );
}
