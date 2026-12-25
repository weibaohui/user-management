// Unit tests for the gateway reverse proxy's dsh-client-connection token-gate
// adaptation: the proxy mints a loopback cookie via the host's PUBLIC
// connection.authenticatedUrl(origin) builder (a token-carrying URL) and
// injects it upstream; non-index paths proxy plain; with no builder
// (dsh 0.1.1-rc.2, no BrowserAuth) the proxy falls through to passthrough.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

const { createProxy } = await import('../src/proxy.js')

// Mock upstream that mimics dsh-client-connection's authorizeIndex gate:
//   GET /?token=T   -> 303 Set-Cookie: dshcookie=abc + Location: /
//   GET / + cookie  -> 200 index.html
//   GET / no cookie -> 401 "dsh web authentication required"
//   GET /api/*      -> 200 (non-index, not gated)
let upstream, upstreamPort

before(async () => {
  upstream = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://upstream.invalid')
    // Token exchange: stamp the browser cookie and redirect to clean /.
    if ((url.pathname === '/' || url.pathname === '/index.html') && url.searchParams.get('token')) {
      res.writeHead(303, { 'set-cookie': ['dshcookie=abc; Path=/'], location: '/' })
      res.end()
      return
    }
    // Index: gated by the authority-bound cookie.
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if ((req.headers.cookie || '').includes('dshcookie=abc')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><body>index</body></html>')
      } else {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('dsh web authentication required; reopen the URL printed by dsh web.\n')
      }
      return
    }
    // Everything else (e.g. /api) is not gated by authorizeIndex.
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('api')
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  upstreamPort = upstream.address().port
})

after(async () => {
  await new Promise((resolve) => upstream.close(resolve))
})

// Gated upstream with per-token cookies, for the rotation/fail-closed tests:
//   GET /?token=T1 -> 303 Set-Cookie: dshcookie=stale
//   GET /?token=T2 -> 303 Set-Cookie: dshcookie=fresh
//   GET /?token=BAD -> 401 (no cookie)
//   GET / + dshcookie=fresh -> 200 index; anything else -> 401
let rotating, rotatingPort

before(async () => {
  rotating = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://upstream.invalid')
    if ((url.pathname === '/' || url.pathname === '/index.html') && url.searchParams.has('token')) {
      const token = url.searchParams.get('token')
      if (token === 'T1') {
        res.writeHead(303, { 'set-cookie': ['dshcookie=stale; Path=/'], location: '/' })
        res.end()
        return
      }
      if (token === 'T2') {
        res.writeHead(303, { 'set-cookie': ['dshcookie=fresh; Path=/'], location: '/' })
        res.end()
        return
      }
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('unauthorized')
      return
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if ((req.headers.cookie || '').includes('dshcookie=fresh')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><body>index</body></html>')
      } else {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('dsh web authentication required')
      }
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('api')
  })
  await new Promise((resolve) => rotating.listen(0, '127.0.0.1', resolve))
  rotatingPort = rotating.address().port
})

after(async () => {
  await new Promise((resolve) => rotating.close(resolve))
})

// Drive a proxy: spin a one-shot http server whose handler is proxy.handleRequest,
// issue one client GET, then close. Returns { status, headers, body }.
function get(proxy, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      proxy.handleRequest(req, res)
    })
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      const req = http.request(
        { host: '127.0.0.1', port, path, method: 'GET', headers },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            server.close()
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString(),
            })
          })
        },
      )
      req.on('error', (err) => {
        server.close()
        reject(err)
      })
      req.end()
    })
  })
}

test('index request mints a cookie via authenticatedUrl and serves 200 index', async () => {
  const proxy = createProxy(`http://127.0.0.1:${upstreamPort}`, (origin) => `${origin}/?token=LAUNCH`)
  const res = await get(proxy, '/')
  assert.equal(res.status, 200, `expected 200, got ${res.status}: ${res.body}`)
  assert.match(res.body, /index/)
  assert.ok(proxy.getDshCookie(), 'a loopback cookie was minted from the authenticatedUrl token')
  // The upstream's Set-Cookie (loopbound) must NOT leak to the public client.
  assert.equal(res.headers['set-cookie'], undefined, 'loopback cookie not forwarded to the browser')
  proxy.close()
})

test('non-index path proxies plain — cookie minted + injected (fix for /api/ 401 on dsh 0.1.2-rc.1)', async () => {
  const proxy = createProxy(`http://127.0.0.1:${upstreamPort}`, (origin) => `${origin}/?token=LAUNCH`)
  const res = await get(proxy, '/api/foo')
  assert.equal(res.status, 200)
  assert.equal(res.body, 'api')
  assert.ok(proxy.getDshCookie(), 'cookie minted for non-index paths too — fixes /api/ 401')
  proxy.close()
})

test('no authenticatedUrl builder (dsh 0.1.1-rc.2) falls through — index reaches upstream ungated', async () => {
  const proxy = createProxy(`http://127.0.0.1:${upstreamPort}`, () => null)
  const res = await get(proxy, '/')
  // Upstream has the gate, so without an injected cookie it answers 401 —
  // proving the proxy did NOT mint/inject (passthrough behaviour on 0.1.1-rc.2
  // where there is no gate, this would be 200).
  assert.equal(res.status, 401)
  assert.equal(proxy.getDshCookie(), null)
  proxy.close()
})

test('index with a query string still counts as index and gets the cookie', async () => {
  const proxy = createProxy(`http://127.0.0.1:${upstreamPort}`, (origin) => `${origin}/?token=LAUNCH`)
  const res = await get(proxy, '/?foo=bar')
  assert.equal(res.status, 200, `expected 200, got ${res.status}`)
  assert.ok(proxy.getDshCookie(), 'cookie minted for index with query')
  proxy.close()
})

test('dsh 0.3.0 with no credential fails closed and logs one clear warning', async () => {
  const warns = []
  const proxy = createProxy(`http://127.0.0.1:${upstreamPort}`, () => null, { warn: (msg) => warns.push(msg) })
  const res = await get(proxy, '/')
  assert.equal(res.status, 401, 'no cookie minted → the upstream auth gate answers 401 (fail closed)')
  assert.equal(proxy.getDshCookie(), null)
  assert.equal(warns.length, 1, 'exactly one warning per failure episode')
  assert.match(warns[0], /fails closed/)
  assert.match(warns[0], /webserver\/entry-url/)
  proxy.close()
})

test('a 401 from upstream refreshes the cookie with the NEW token URL', async () => {
  // Simulates a dsh restart / token rotation: the first mint binds a stale
  // cookie, the index gate rejects it, and the proxy must re-mint using the
  // fresh token instead of looping the stale one.
  let mintCalls = 0
  const proxy = createProxy(`http://127.0.0.1:${rotatingPort}`, (origin) => {
    mintCalls += 1
    return `${origin}/?token=${mintCalls === 1 ? 'T1' : 'T2'}`
  })
  const res = await get(proxy, '/')
  assert.equal(res.status, 200, `stale cookie refreshed, got ${res.status}: ${res.body}`)
  assert.match(res.body, /index/)
  assert.equal(mintCalls, 2, 'exactly one refresh after the upstream 401')
  assert.match(proxy.getDshCookie(), /dshcookie=fresh/, 'the NEW cookie is cached for later requests')
  proxy.close()
})

test('a token exchange without a cookie fails closed with one warning', async () => {
  const warns = []
  const proxy = createProxy(`http://127.0.0.1:${rotatingPort}`, (origin) => `${origin}/?token=BAD`, { warn: (msg) => warns.push(msg) })
  const res = await get(proxy, '/')
  assert.equal(res.status, 401)
  assert.equal(proxy.getDshCookie(), null)
  assert.equal(warns.length, 1)
  assert.match(warns[0], /without a dsh cookie/)
  proxy.close()
})
