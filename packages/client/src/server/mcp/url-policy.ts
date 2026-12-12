/**
 * Hop-by-hop SSRF / URL policy enforcement for outbound MCP client requests.
 *
 * Blocks private, link-local (cloud metadata `169.254.169.254`), loopback
 * (unless `allowLoopback: true`), reserved IPv4/IPv6 ranges (RFC 6890),
 * `.internal` / `.localhost` suffixes, non-http(s) protocols, and userinfo
 * credentials — both on the initial request URL and on every redirect hop.
 *
 * On cross-origin redirects, strips sensitive headers (`authorization`,
 * `cookie`, `proxy-authorization`) and applies standard fetch redirect
 * method/body semantics (303, 301/302 after POST -> GET).
 */

import type { TransportFetch } from './authorization-turns.js';

/** Default maximum URL length in characters when `maxUrlLength` is omitted. */
export const DEFAULT_MAX_URL_LENGTH = 2000;

/** Maximum redirect hops followed for a single request (matches Fetch spec). */
const MAX_REDIRECTS = 20;

const LOCAL_SUFFIXES = ['.localhost', '.internal'] as const;

/**
 * Configuration controlling which outbound URLs the MCP client may request.
 *
 * **Security boundary:** Validation operates on the lexical URL/hostname (WHATWG URL
 * canonicalization + RFC 6890 IPv4/IPv6 ranges) and does **not** perform DNS resolution.
 * In multi-tenant deployments where users supply arbitrary hostnames, combine this with
 * `allowedHosts` or a DNS-validating egress proxy / network firewall to defend against
 * DNS rebinding and domains that resolve to private IPs.
 */
export interface UrlPolicy {
  /**
   * Host patterns the URL must match when non-empty.
   * `example.com` matches exact host; `*.example.com` matches any subdomain; `*` matches any host.
   */
  allowedHosts?: readonly string[];
  /** Host patterns that are always rejected (evaluated before `allowedHosts`). */
  blockedHosts?: readonly string[];
  /**
   * Allow private, link-local, metadata, loopback, and `.internal` hosts.
   * Disabled by default; enable only in trusted VPC/intranet environments.
   */
  allowPrivateHosts?: boolean;
  /**
   * Allow loopback hosts only (`localhost`, `*.localhost`, `127.0.0.0/8`, `[::1]`)
   * while continuing to block all other private/link-local/metadata ranges.
   */
  allowLoopback?: boolean;
  /** Maximum accepted URL length in characters. Defaults to `Number.MAX_SAFE_INTEGER` in MCP default policy. */
  maxUrlLength?: number;
}

/** Machine-readable reason why {@link validateUrl} rejected a URL. */
export type UrlPolicyViolation =
  | 'invalid_url'
  | 'too_long'
  | 'unsupported_protocol'
  | 'credentials'
  | 'blocked_host'
  | 'host_not_allowed'
  | 'private_host';

/** Outcome of checking a URL against a {@link UrlPolicy}. */
export type UrlValidation =
  | { ok: true; url: URL }
  | { ok: false; code: UrlPolicyViolation; message: string };

/**
 * Default URL policy used by `McpClient` when `urlPolicy` is not explicitly configured:
 * blocks lexical private/internal/cloud-metadata ranges while allowing loopback for local
 * development. Does not perform DNS resolution; see {@link UrlPolicy} for multi-tenant guidance.
 */
export const DEFAULT_MCP_URL_POLICY: Readonly<UrlPolicy> = {
  allowLoopback: true,
  maxUrlLength: Number.MAX_SAFE_INTEGER,
};

/**
 * Validates a URL against a {@link UrlPolicy} without throwing.
 */
export function validateUrl(
  input: string,
  policy: UrlPolicy = {},
): UrlValidation {
  if (typeof input !== 'string') {
    return reject('invalid_url', 'The URL must be a string.');
  }

  const maxLength = policy.maxUrlLength ?? DEFAULT_MAX_URL_LENGTH;
  if (input.length > maxLength) {
    return reject(
      'too_long',
      `The URL is ${input.length} characters; the limit is ${maxLength}.`,
    );
  }

  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return reject('invalid_url', 'Not a valid absolute URL.');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return reject(
      'unsupported_protocol',
      `Only http and https URLs can be fetched, not ${url.protocol.replace(/:$/, '')}.`,
    );
  }

  if (url.username || url.password) {
    return reject(
      'credentials',
      "URLs with a username or password can't be fetched.",
    );
  }

  url.hash = '';
  const host = url.hostname.replace(/\.+$/, '');

  if (matchesAnyHostPattern(host, policy.blockedHosts)) {
    return reject('blocked_host', `The host ${host} is blocked.`);
  }

  const allowed = policy.allowedHosts;
  if (allowed && allowed.length > 0 && !matchesAnyHostPattern(host, allowed)) {
    return reject('host_not_allowed', `The host ${host} is not allowed.`);
  }

  if (
    !policy.allowPrivateHosts &&
    isPrivateOrLocalHost(host) &&
    !(policy.allowLoopback && isLoopbackHost(host))
  ) {
    return reject(
      'private_host',
      `The host ${host} is a private or local address.`,
    );
  }

  return { ok: true, url };
}

/**
 * Resolves a redirect `Location` header relative to `from` and validates it
 * against `policy`.
 */
export function validateRedirect(
  location: string,
  from: URL,
  policy: UrlPolicy = {},
): UrlValidation {
  let target: URL;
  try {
    target = new URL(location, from);
  } catch {
    return reject('invalid_url', 'The redirect target is not a valid URL.');
  }
  return validateUrl(target.href, policy);
}

/**
 * Validates a {@link UrlPolicy} object itself, throwing `RangeError` on invalid
 * host patterns or `maxUrlLength`.
 */
export function validateUrlPolicy(policy: UrlPolicy): void {
  const { maxUrlLength } = policy;
  if (
    maxUrlLength !== undefined &&
    !(Number.isInteger(maxUrlLength) && maxUrlLength > 0)
  ) {
    throw new RangeError(
      `maxUrlLength must be a positive integer; got ${maxUrlLength}.`,
    );
  }
  for (const key of ['allowedHosts', 'blockedHosts'] as const) {
    const patterns = policy[key];
    if (patterns === undefined) continue;
    if (!Array.isArray(patterns)) {
      throw new RangeError(`${key} must be an array of host patterns.`);
    }
    for (const pattern of patterns) {
      if (canonicalHostPattern(pattern) === undefined) {
        throw new RangeError(
          `${key} has an invalid host pattern ${JSON.stringify(pattern)}: use "example.com", "*.example.com", or "*".`,
        );
      }
    }
  }
}

/**
 * Throws an `Error` if `url` violates `policy` (defaults to {@link DEFAULT_MCP_URL_POLICY}).
 */
export function assertAllowedUrl(
  url: string,
  policy: UrlPolicy = DEFAULT_MCP_URL_POLICY,
): URL {
  return allowedUrl(url, validateUrl(url, policy));
}

/**
 * Wraps a `fetch` function so the initial request URL and every redirect hop
 * are validated against `policy`.
 *
 * - When `init.redirect` is `'manual'` or `'error'` (for example, when the MCP
 *   SDK's `'same-origin'` redirect guard is managing hops), the initial URL is
 *   validated and the request is passed straight to `base`.
 * - Otherwise, redirects are followed manually one hop at a time (up to 20 hops),
 *   validating every hop against `policy` and stripping `authorization`, `cookie`,
 *   and `proxy-authorization` on cross-origin hops.
 */
export function fetchWithinUrlPolicy(
  base: TransportFetch = fetch,
  policy: UrlPolicy = DEFAULT_MCP_URL_POLICY,
): TransportFetch {
  return async (input, init) => {
    let url = allowedUrl(String(input), validateUrl(String(input), policy));

    if (init?.redirect === 'manual' || init?.redirect === 'error') {
      return base(url, init);
    }

    let request: RequestInit = { ...init, redirect: 'manual' };
    for (let hops = 0; ; hops++) {
      const response = await base(url, request);
      const location = response.headers.get('location');
      if (!isRedirectStatus(response.status) || location === null) {
        return response;
      }

      await response.body?.cancel().catch(() => {});

      if (hops === MAX_REDIRECTS) {
        throw new Error(`${url.origin} redirected more than ${MAX_REDIRECTS} times`);
      }

      const next = allowedUrl(location, validateRedirect(location, url, policy));
      request = buildRedirectedRequest(request, response.status, url, next);
      url = next;
    }
  };
}

/**
 * Returns true if `hostname` (as returned by `URL.hostname`) is in a private,
 * loopback, link-local, metadata, or reserved RFC 6890 IPv4/IPv6 range, or ends
 * in `.localhost` / `.internal`.
 */
export function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (host.length === 0) return true;
  if (host.startsWith('[')) return isPrivateIpv6(host.slice(1, -1));

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const octets = v4.slice(1).map(Number);
    return octets.some((n) => n > 255) || isPrivateIpv4(toUint32(octets));
  }

  // Defensive: WHATWG URL canonicalizes numeric last labels to dotted IPv4;
  // refuse if a non-standard form survives.
  if (/(^|\.)(\d+|0x[0-9a-f]*)$/.test(host)) return true;

  return LOCAL_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix));
}

function isLoopbackHost(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower === '[::1]' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)
  );
}

function allowedUrl(url: string, checked: UrlValidation): URL {
  if (checked.ok) return checked.url;
  throw new Error(`Blocked URL: ${withoutCredentials(url)}. ${checked.message}`);
}

function withoutCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.href;
  } catch {
    return url;
  }
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function buildRedirectedRequest(
  request: RequestInit,
  status: number,
  from: URL,
  to: URL,
): RequestInit {
  const method = (request.method ?? 'GET').toUpperCase();
  const toGet =
    (status === 303 && method !== 'GET' && method !== 'HEAD') ||
    ((status === 301 || status === 302) && method === 'POST');

  const headers = new Headers(request.headers);
  if (toGet) {
    for (const name of [
      'content-type',
      'content-length',
      'content-encoding',
      'content-language',
      'content-location',
    ]) {
      headers.delete(name);
    }
  }
  if (from.origin !== to.origin) {
    headers.delete('authorization');
    headers.delete('cookie');
    headers.delete('proxy-authorization');
    headers.delete('dpop');
    headers.delete('mcp-session-id');
  }

  return toGet
    ? { ...request, method: 'GET', body: undefined, headers }
    : { ...request, headers };
}

function matchesAnyHostPattern(
  host: string,
  patterns: readonly string[] | undefined,
): boolean {
  if (!Array.isArray(patterns)) return false;
  return patterns.some((raw) => {
    const pattern = canonicalHostPattern(raw);
    if (pattern === undefined) return false;
    if (pattern === '*') return true;
    if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1));
    return host === pattern;
  });
}

function canonicalHostPattern(pattern: unknown): string | undefined {
  if (typeof pattern !== 'string') return undefined;
  const trimmed = pattern.trim();
  if (trimmed === '*') return '*';
  const wildcard = trimmed.startsWith('*.');
  const rest = wildcard ? trimmed.slice(2) : trimmed;
  if (rest === '' || /[*/?#@\\\s]/.test(rest)) return undefined;
  if (rest.includes(':') && !(rest.startsWith('[') && rest.endsWith(']'))) {
    return undefined;
  }
  try {
    const host = new URL(`http://${rest}/`).hostname.replace(/\.+$/, '');
    if (host === '') return undefined;
    if (!wildcard) return host;
    return host.startsWith('[') || /^[\d.]+$/.test(host) ? undefined : `*.${host}`;
  } catch {
    return undefined;
  }
}

/** `[a, b, c, d, prefixLength]` for RFC 6890 special-purpose IPv4 ranges + multicast/reserved. */
const PRIVATE_IPV4_RANGES = [
  [0, 0, 0, 0, 8],       // "this network"
  [10, 0, 0, 0, 8],      // RFC 1918 private
  [100, 64, 0, 0, 10],   // RFC 6598 CGNAT
  [127, 0, 0, 0, 8],     // loopback
  [169, 254, 0, 0, 16],  // link-local / cloud metadata (169.254.169.254)
  [172, 16, 0, 0, 12],   // RFC 1918 private
  [192, 0, 0, 0, 24],    // IETF protocol assignments
  [192, 168, 0, 0, 16],  // RFC 1918 private
  [198, 18, 0, 0, 15],   // benchmarking
  [224, 0, 0, 0, 4],     // multicast
  [240, 0, 0, 0, 4],     // reserved / broadcast
].map((row) => [toUint32(row), 32 - row[4]] as const);

function toUint32([a, b, c, d]: readonly number[]): number {
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

function isPrivateIpv4(address: number): boolean {
  return PRIVATE_IPV4_RANGES.some(
    ([network, shift]) => address >>> shift === network >>> shift,
  );
}

function isPrivateIpv6(text: string): boolean {
  const [head, tail = ''] = text.split('::');
  const hex = (part: string) =>
    part ? part.split(':').map((x) => Number.parseInt(x, 16)) : [];
  const left = hex(head);
  const right = hex(tail);
  const fill = Math.max(0, 8 - left.length - right.length);
  const g = [...left, ...new Array<number>(fill).fill(0), ...right];
  if (g.length !== 8 || g.some(Number.isNaN)) return true;

  const zeros = (from: number, to: number) =>
    g.slice(from, to).every((x) => x === 0);
  const v4At = (i: number) => g[i] * 0x10000 + g[i + 1];

  if (zeros(0, 6)) return true;                                             // ::, ::1, ::/96
  if (zeros(0, 5) && g[5] === 0xffff) return isPrivateIpv4(v4At(6));        // IPv4-mapped ::ffff:0:0/96
  if (zeros(0, 4) && g[4] === 0xffff && g[5] === 0) {
    return isPrivateIpv4(v4At(6));                                          // IPv4-translated ::ffff:0:0:0/96
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && zeros(2, 6)) {
    return isPrivateIpv4(v4At(6));                                          // NAT64 64:ff9b::/96
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;   // NAT64 local-use 64:ff9b:1::/48 (RFC 8215)
  if (g[0] === 0x0100 && zeros(1, 4)) return true;                          // Discard-Only 100::/64 (RFC 6666)
  if (g[0] === 0x2001 && g[1] === 0x0000) return true;                      // Teredo 2001::/32 (RFC 4380)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;                      // Documentation 2001:db8::/32 (RFC 3849)
  if (g[0] === 0x2002) return isPrivateIpv4(v4At(1));                       // 6to4 2002::/16
  if ((g[0] & 0xfe00) === 0xfc00) return true;                              // unique local fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true;                              // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true;                              // site-local fec0::/10
  return (g[0] & 0xff00) === 0xff00;                                        // multicast ff00::/8
}

function reject(code: UrlPolicyViolation, message: string): UrlValidation {
  return { ok: false, code, message };
}
