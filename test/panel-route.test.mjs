// /user-management/panel route: admin-only over BOTH identity channels —
// the plain `um_session` cookie (direct-to-host link) and the `x-um-session`
// header the gateway proxy forwards after replacing the cookie jar with the
// loopback dsh cookie (the channel dsh-git-server already trusts).
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { createStore } = await import('../src/store.js')
const { SESSION_COOKIE } = await import('../src/gate.js')
const plugin = (await import('../src/index.js')).default

let home, registrations

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'um-panel-'))
  registrations = []
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function applyPlugin() {
  process.env.DSH_HOME = home
  try {
    plugin.apply({
      provide: () => {},
      effect: (fn) => fn(),
      on: () => () => {},
      webServer: { register: (route) => registrations.push(route) },
    }, { enabled: false })
  } finally {
    process.env.DSH_HOME = ''
  }
}

function makeRes() {
  return {
    headersSent: false,
    status: null,
    body: '',
    writeHead(status) { this.status = status },
    end(body) { this.body = body || '' },
  }
}

async function callPanel(headers) {
  applyPlugin()
  const route = registrations.find((r) => r.path === '/user-management/panel')
  assert.ok(route, 'panel route registered on the host webServer')
  const res = makeRes()
  await route.handler({ method: 'GET', headers }, res)
  return { status: res.status, data: JSON.parse(res.body || '{}') }
}

test('panel is admin-only over the um_session cookie and the gateway x-um-session header', async () => {
  const store = createStore({ home })
  await store.load()
  await store.createUser({ username: 'root', password: 'secret-pass', role: 'admin' })
  await store.createUser({ username: 'jane', password: 'secret-pass', role: 'user' })
  const adminToken = (await store.createSession(store.findUserByUsername('root'))).token
  const userToken = (await store.createSession(store.findUserByUsername('jane'))).token

  const viaCookie = await callPanel({ cookie: `${SESSION_COOKIE}=${adminToken}` })
  assert.equal(viaCookie.status, 200, 'direct link: admin cookie passes')
  assert.equal(viaCookie.data.phase, 'disabled', 'admin panel carries the gateway lifecycle projection')

  const viaHeader = await callPanel({ 'x-um-session': adminToken })
  assert.equal(viaHeader.status, 200, 'gateway link: forwarded header passes')

  const plainViaCookie = await callPanel({ cookie: `${SESSION_COOKIE}=${userToken}` })
  assert.equal(plainViaCookie.status, 403, 'plain user still forbidden (cookie)')
  const plainViaHeader = await callPanel({ 'x-um-session': userToken })
  assert.equal(plainViaHeader.status, 403, 'plain user still forbidden (header)')

  const dshOnly = await callPanel({ cookie: 'dsh-auth-0=whatever' })
  assert.equal(dshOnly.status, 403, 'dsh cookie without UM identity stays 403 — semantics unchanged')

  const dead = await callPanel({ 'x-um-session': 'forged-token' })
  assert.equal(dead.status, 403, 'forged/dead tokens resolve to nobody')
})
