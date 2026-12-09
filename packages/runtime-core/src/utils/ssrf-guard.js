'use strict';

import dns from 'node:dns';
import { isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';

// Shared SSRF guard for server-side outbound fetches (link downloads, the PDF
// preview proxy, remote workspace import): reject private/loopback/link-local
// destinations both up front (URL literal) and at connection time (inside the
// DNS lookup, which also covers rebinding).
//
// guardedDispatcher is an undici Agent from the `undici` package. Node's
// global fetch bundles its own undici with a different dispatcher interface
// and rejects it ("invalid onRequestStart method"): always pair it with the
// package's fetch, exported here as dispatcherFetch.

export function isPrivateAddress(address) {
  if (address.includes(':')) {
    const lower = address.toLowerCase();
    return lower === '::1'
      || lower.startsWith('fe80:') // link-local
      || lower.startsWith('fc') || lower.startsWith('fd') // unique-local
      || lower.startsWith('::ffff:'); // v4-mapped — block outright
  }
  const octets = address.split('.').map(Number);
  const [a, b] = octets;
  return a === 10 || a === 127 || a === 0
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254);
}

/**
 * Validate a URL for outbound fetch. https only, no embedded credentials, no
 * private/loopback/internal hostname. Returns the parsed URL.
 * @param {string} rawUrl
 * @param {Object} [opts]
 * @param {boolean} [opts.allowHttp=false] - permit plain http (avoid on public deployments)
 */
export function assertPublicUrl(rawUrl, { allowHttp = false } = {}) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL');
  }
  const okProtocol = url.protocol === 'https:' || (allowHttp && url.protocol === 'http:');
  if (!okProtocol) {
    throw new Error(allowHttp ? 'Only http(s) URLs are allowed' : 'Only https URLs are allowed');
  }
  if (url.username || url.password) {
    throw new Error('Credentials in URL are not allowed');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(hostname) && isPrivateAddress(hostname)) {
    throw new Error('Address not allowed');
  }
  if (hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error('Address not allowed');
  }
  return url;
}

// DNS lookup used for the ACTUAL connection: any resolved private address
// aborts the connect. Check and connection share one resolution, so a
// rebinding attacker has no gap to race, and redirect targets (same
// dispatcher) are validated too.
function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) { return callback(err); }
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: 4 }];
    if (!list.length || list.some((entry) => isPrivateAddress(entry.address))) {
      return callback(new Error('Address not allowed'));
    }
    if (options?.all) { return callback(null, list); }
    return callback(null, list[0].address, list[0].family);
  });
}

export { guardedLookup };
export const guardedDispatcher = new Agent({ connect: { lookup: guardedLookup } });
export { undiciFetch as dispatcherFetch };

const REDIRECTS = [301, 302, 303, 307, 308];

/**
 * fetch() for a public URL. Redirects are followed by hand so every hop passes
 * assertPublicUrl: the lookup guard never runs for IP-literal hosts.
 * @param {string} rawUrl
 * @param {Object} [init] - fetch init; `redirect` and `dispatcher` are set here
 * @param {Object} [opts]
 * @param {boolean} [opts.allowHttp=false]
 * @param {number} [opts.maxRedirects=5]
 * @returns {Promise<Response>} the final response; `url` is the last hop
 */
export async function publicFetch(rawUrl, init = {}, { allowHttp = false, maxRedirects = 5 } = {}) {
  let url = assertPublicUrl(rawUrl, { allowHttp }).href;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await undiciFetch(url, { ...init, redirect: 'manual', dispatcher: guardedDispatcher });
    if (!REDIRECTS.includes(res.status)) return res;
    await res.body?.cancel().catch(() => {});
    const location = res.headers.get('location');
    if (!location) throw new Error(`Redirect without a destination from ${url}`);
    url = assertPublicUrl(new URL(location, url).href, { allowHttp }).href;
  }
  throw new Error('Too many redirects');
}
