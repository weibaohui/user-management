'use strict'

/**
 * dsh launch-token capture for the gateway proxy's cookie minting.
 *
 * dsh 0.1.x–0.2.x exposed `connection.authenticatedUrl(origin)` — the PUBLIC
 * builder that appends the process launch token to a URL. dsh 0.3.0 removed
 * it. The sanctioned replacement is the `webserver/entry-url` event: the
 * web-app emits `(baseUrl, entries)` once the loader tree settles and the
 * token plugin contributes `{label:'dsh web', url: auth.authenticatedUrl(baseUrl)}`.
 * We capture that token once and rebuild token URLs for any loopback origin —
 * the exact URL shape the old builder produced, so the proxy minting flow is
 * unchanged. Hosts that still expose `connection.authenticatedUrl` keep using
 * the builder (old-host fallback first); when neither channel yields a token
 * the provider returns null and the proxy fails closed (upstream answers 401).
 */

/**
 * Extract a launch-token URL from a `webserver/entry-url` entries array.
 * Prefers the `dsh web` entry; falls back to the first entry that carries
 * exactly one non-empty `token` query parameter. Returns null otherwise.
 * @param {Array<{label?: string, url?: string}>|undefined} entries
 * @returns {string|null}
 */
export function pickEntryTokenUrl(entries) {
  const rows = Array.isArray(entries) ? entries : []
  let fallback = null
  for (const entry of rows) {
    if (!entry || typeof entry.url !== 'string') continue
    let url
    try { url = new URL(entry.url) } catch { continue }
    const tokens = url.searchParams.getAll('token')
    if (tokens.length !== 1 || !tokens[0]) continue
    if (entry.label === 'dsh web') return entry.url
    if (fallback === null) fallback = entry.url
  }
  return fallback
}

/**
 * Rebuild a token URL for `origin` from a captured launch token.
 * @param {string} origin base origin, e.g. `http://127.0.0.1:3234`
 * @param {string|null} token
 * @returns {string|null}
 */
export function tokenUrlFor(origin, token) {
  if (!token) return null
  try {
    const url = new URL(origin)
    url.searchParams.set('token', token)
    return url.href
  } catch {
    return null
  }
}

/** Mutable token store fed by the `webserver/entry-url` listener. */
export function createLaunchTokenCapture() {
  let token = null
  return {
    /** Feed one emitted entry list; returns the token when one was captured. */
    capture(baseUrl, entries) {
      const url = pickEntryTokenUrl(entries)
      if (!url) return null
      try {
        token = new URL(url).searchParams.get('token')
      } catch {
        return null
      }
      return token
    },
    get token() {
      return token
    },
    urlFor(origin) {
      return tokenUrlFor(origin, token)
    },
  }
}

/**
 * Build the proxy's `getAuthenticatedUrl(origin)`:
 * 1. old hosts: `connection.authenticatedUrl(origin)` builder wins;
 * 2. new hosts: the captured `webserver/entry-url` token, rebuilt for origin;
 * 3. nothing captured yet: query the host once via `emitEntryUrl` (the
 *    official synchronous pattern used by remote-connection's loginUrl RPC);
 * 4. still nothing: null — the proxy fails closed with a clear warning.
 * @param {{
 *   builder?: (origin: string) => string|null,
 *   capture: ReturnType<typeof createLaunchTokenCapture>,
 *   emitEntryUrl?: (baseUrl: string, entries: Array<object>) => void,
 * }} deps
 */
export function createAuthenticatedUrlProvider({ builder, capture, emitEntryUrl } = {}) {
  return (origin) => {
    if (typeof builder === 'function') {
      try {
        const url = builder(origin)
        if (url) return url
      } catch { /* fall through to the 0.3.0 token */ }
    }
    const captured = capture && capture.urlFor(origin)
    if (captured) return captured
    if (typeof emitEntryUrl === 'function') {
      try {
        const entries = []
        emitEntryUrl(origin, entries)
        capture && capture.capture(origin, entries)
      } catch { /* no host support — stay fail-closed */ }
    }
    return capture ? capture.urlFor(origin) : null
  }
}
