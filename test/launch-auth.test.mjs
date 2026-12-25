// dsh 0.3.0 launch-token capture: `connection.authenticatedUrl` was removed,
// so the token now arrives via the `webserver/entry-url` event
// (`{label:'dsh web', url: <baseUrl>?token=<launchToken>}`). These tests pin
// the capture/URL-building rules and the provider's old-host-first fallback.
import { test } from 'node:test'
import assert from 'node:assert/strict'

const {
  pickEntryTokenUrl,
  tokenUrlFor,
  createLaunchTokenCapture,
  createAuthenticatedUrlProvider,
} = await import('../src/launch-auth.js')

test('pickEntryTokenUrl prefers the `dsh web` entry and rejects malformed rows', () => {
  const labeled = pickEntryTokenUrl([
    { label: 'other', url: 'http://h:1/?token=FALLBACK' },
    { label: 'dsh web', url: 'http://h:2/?token=LAUNCH' },
  ])
  assert.equal(labeled, 'http://h:2/?token=LAUNCH', 'labeled entry wins')

  assert.equal(
    pickEntryTokenUrl([{ label: 'docs', url: 'http://h:1/docs' }, { url: 'http://h:2/?token=FALLBACK' }]),
    'http://h:2/?token=FALLBACK',
    'unlabeled token entry is a fallback',
  )
  assert.equal(pickEntryTokenUrl([{ label: 'dsh web', url: 'not a url' }]), null, 'malformed url skipped')
  assert.equal(pickEntryTokenUrl([{ label: 'dsh web', url: 'http://h/?token=a&token=b' }]), null, 'multiple tokens rejected')
  assert.equal(pickEntryTokenUrl([{ label: 'dsh web', url: 'http://h/?token=' }]), null, 'empty token rejected')
  assert.equal(pickEntryTokenUrl([{ label: 'dsh web' }, 42, null]), null, 'non-string urls skipped')
  assert.equal(pickEntryTokenUrl(undefined), null)
  assert.equal(pickEntryTokenUrl('nope'), null)
})

test('tokenUrlFor rebuilds the old authenticatedUrl shape for any origin', () => {
  assert.equal(tokenUrlFor('http://127.0.0.1:3234', 'TOK'), 'http://127.0.0.1:3234/?token=TOK')
  assert.equal(tokenUrlFor('https://localhost:3080/', 'a/b+c'), 'https://localhost:3080/?token=a%2Fb%2Bc', 'token encoded')
  assert.equal(tokenUrlFor('http://127.0.0.1:3234', null), null, 'no token → no url')
  assert.equal(tokenUrlFor('http://127.0.0.1:3234', ''), null)
  assert.equal(tokenUrlFor('::not-a-url', 'TOK'), null, 'bad origin → null, never throws')
})

test('capture stores the token once and keeps the previous value on garbage input', () => {
  const capture = createLaunchTokenCapture()
  assert.equal(capture.token, null, 'nothing captured at first')
  assert.equal(capture.urlFor('http://h:1'), null)

  assert.equal(capture.capture('http://h:1', [{ label: 'dsh web', url: 'http://h:1/?token=LAUNCH' }]), 'LAUNCH')
  assert.equal(capture.token, 'LAUNCH')
  assert.equal(capture.urlFor('http://127.0.0.1:3234'), 'http://127.0.0.1:3234/?token=LAUNCH')

  assert.equal(capture.capture('http://h:1', [{ label: 'dsh web', url: 'garbage' }]), null, 'bad emit ignored')
  assert.equal(capture.token, 'LAUNCH', 'previous token retained')
})

test('provider: old-host builder wins over the captured entry-url token', () => {
  const capture = createLaunchTokenCapture()
  capture.capture('http://h', [{ label: 'dsh web', url: 'http://h/?token=ENTRY' }])
  const get = createAuthenticatedUrlProvider({ builder: (origin) => `${origin}/?token=OLD`, capture })
  assert.equal(get('http://127.0.0.1:3234'), 'http://127.0.0.1:3234/?token=OLD')
})

test('provider: new host resolves via the capture, or a synchronous entry-url query', () => {
  const capture = createLaunchTokenCapture()
  capture.capture('http://h', [{ label: 'dsh web', url: 'http://h/?token=ENTRY' }])
  const get = createAuthenticatedUrlProvider({ builder: () => null, capture })
  assert.equal(get('http://127.0.0.1:3234'), 'http://127.0.0.1:3234/?token=ENTRY', 'captured token used')

  const lazy = createLaunchTokenCapture()
  let queries = 0
  const getLazy = createAuthenticatedUrlProvider({
    builder: () => null,
    capture: lazy,
    emitEntryUrl: (baseUrl, entries) => {
      queries += 1
      entries.push({ label: 'dsh web', url: `${baseUrl}/?token=QUERIED` })
    },
  })
  assert.equal(getLazy('http://127.0.0.1:3234'), 'http://127.0.0.1:3234/?token=QUERIED', 'entry-url query fills the gap')
  assert.equal(queries, 1, 'exactly one host query per mint attempt')
})

test('provider fails closed (null, never throws) when no channel yields a token', () => {
  const get = createAuthenticatedUrlProvider({
    builder: () => null,
    capture: createLaunchTokenCapture(),
    emitEntryUrl: (baseUrl, entries) => { entries.push({ label: 'dsh web', url: 'not a url' }) },
  })
  assert.equal(get('http://127.0.0.1:3234'), null)

  const throwing = createAuthenticatedUrlProvider({
    builder: () => { throw new Error('old host gone mid-flight') },
    capture: createLaunchTokenCapture(),
  })
  assert.equal(throwing('http://127.0.0.1:3234'), null, 'builder throw falls through to fail-closed')

  const emitting = createAuthenticatedUrlProvider({
    builder: () => null,
    capture: createLaunchTokenCapture(),
    emitEntryUrl: () => { throw new Error('emit unsupported') },
  })
  assert.equal(emitting('http://127.0.0.1:3234'), null, 'emit throw stays fail-closed')
})
