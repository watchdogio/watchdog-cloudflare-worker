import assert from 'node:assert/strict'
import { test } from 'node:test'
import worker from './worker.mjs'

const site = 'wd_example'
const env = { WATCHDOG_SITE_ID: site, WATCHDOG_PROXY_KEY: 'test-only' }
const url = 'https://www.example.com/insights'
const batch = JSON.stringify({
  site, first_party: true,
  events: [
    { name: 'pageview', path: '/hello', view_id: 1 },
    { name: 'Signup', props: { plan: 'free' } },
    { timing: { view_id: 1, visible_seconds: 15 } }
  ]
}, null, 2)
function send(body = batch, extra = {}, config = env) {
  const request = new Request(url, {
    method: 'POST', body,
    headers: {
      'Content-Type': 'text/plain;charset=UTF-8',
      'CF-Connecting-IP': '2001:db8::2',
      'User-Agent': 'Example browser',
      ...extra
    }
  })
  request.cf = { country: 'TH' }
  return worker.fetch(request, config)
}

test('GET serves only the fixed script without client headers or credentials', async t => {
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    assert.equal(target, 'https://t.watchdog.io/w.js')
    assert.equal(init.redirect, 'manual')
    assert.equal(init.headers, undefined)
    return new Response('/* tracker */', {
      headers: { 'Content-Type': 'text/javascript', 'Set-Cookie': 'ignore=1' }
    })
  })
  const res = await worker.fetch(new Request(url, { headers: { Cookie: 'ignore' } }), env)
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /^text\/javascript/)
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300')
  assert.equal(res.headers.get('set-cookie'), null)
  assert.equal(await res.text(), '/* tracker */')
})

test('POST preserves the exact bytes and uses only trusted proxy headers', async t => {
  const origin = 'https://www.example.com'
  const upstream = t.mock.method(globalThis, 'fetch', async (target, init) => {
    assert.equal(target, 'https://t.watchdog.io/v1/events')
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'manual')
    assert.deepEqual(init.body, new TextEncoder().encode(batch))
    assert.deepEqual(Object.fromEntries(init.headers), {
      'content-type': 'text/plain;charset=UTF-8',
      origin, 'user-agent': 'Example browser',
      'watchdog-proxy-key': env.WATCHDOG_PROXY_KEY,
      'watchdog-client-ip': '2001:db8::2',
      'watchdog-client-country': 'TH'
    })
    return new Response('private', { status: 202, headers: { 'Set-Cookie': 'ignore=1' } })
  })
  const res = await send(batch, {
    origin, Cookie: 'ignore', Authorization: 'ignore', Referer: 'ignore',
    'X-Forwarded-For': '192.0.2.99', 'Watchdog-Client-IP': '192.0.2.99',
    'Watchdog-Client-Country': 'FR', 'Watchdog-Proxy-Key': 'forged'
  })
  assert.equal(upstream.mock.callCount(), 1)
  assert.equal(res.status, 202)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(res.headers.get('set-cookie'), null)
  assert.equal(await res.text(), '')
})

test('only accepted pageviews without an explicit opt-out can pass a recording check', async t => {
  const optOut = 'Watchdog-Recording-Detection'
  const signal = 'Watchdog-Recording'
  const beacon = JSON.stringify({ ...JSON.parse(batch), recording_disabled: true })
  let response
  const upstream = t.mock.method(globalThis, 'fetch', async () => response)
  for (const [payload, override, status, flag, disabled, check] of [
    [batch, {}, 202, 'check', false, true],
    [batch, { [optOut]: 'off' }, 202, 'check', true, false],
    [beacon, {}, 202, 'check', true, false],
    [batch, { [optOut]: 'unknown' }, 202, 'other', false, false],
    [batch, {}, 403, 'check', false, false]
  ]) {
    response = new Response(null, { status, headers: { [signal]: flag, 'Set-Cookie': 'private' } })
    const reply = await send(payload, override)
    assert.equal(upstream.mock.calls.at(-1).arguments[1].headers.get(optOut), disabled ? 'off' : null)
    assert.equal(reply.status, status)
    assert.equal(reply.headers.get(signal), check ? 'check' : null)
    assert.equal(reply.headers.get('Set-Cookie'), null)
  }
})

test('missing Origin stays absent, collector statuses pass through, no retries', async t => {
  const input = [202, 204, 400, 403, 404, 413, 429, 503]
  const upstream = t.mock.method(globalThis, 'fetch', async (_, init) => {
    assert.equal(init.headers.has('Origin'), false)
    assert.equal(init.headers.get('Watchdog-Client-IP'), '192.0.2.1')
    return new Response(null, { status: input[upstream.mock.callCount()] })
  })
  for (const status of input) {
    const res = await send(batch, { 'CF-Connecting-IP': '192.0.2.1' })
    assert.equal(res.status, status)
    assert.equal(await res.text(), '')
  }
  assert.equal(upstream.mock.callCount(), input.length)
})

test('reject invalid requests locally, including oversized bodies without Content-Length', async t => {
  const upstream = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected request') })
  for (const suffix of ['/other', '-extra', '?url=invalid']) {
    assert.equal((await worker.fetch(new Request(url + suffix), env)).status, 404)
  }
  const unsupported = await worker.fetch(new Request(url, { method: 'PUT' }), env)
  assert.equal(unsupported.status, 405)
  assert.equal(unsupported.headers.get('allow'), 'GET, POST')
  assert.equal((await send(batch, {}, {})).status, 503)
  assert.equal((await send(batch, { 'CF-Connecting-IP': '192.0.2.2, 192.0.2.3' })).status, 503)
  assert.equal((await send(batch, { 'Content-Type': 'application/json' })).status, 415)
  assert.equal((await send(batch, { 'Content-Length': '32769' })).status, 413)
  assert.equal((await send(batch.padEnd(32769))).status, 413)
  assert.equal((await send(batch.replace(site, 'wd_other'))).status, 403)
  for (const bad of [null, '{', new Uint8Array([255]), 'null', '{"events":[]}',
    JSON.stringify({ site, events: Array(11).fill({}) })]) {
    assert.equal((await send(bad)).status, 400)
  }
  assert.equal(upstream.mock.callCount(), 0)
})

test('never follow redirects, serve HTML as JS, or return upstream errors to the browser', async t => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => Response.redirect('https://example.org/'))
  assert.equal((await send()).status, 502)
  assert.equal((await worker.fetch(new Request(url), env)).status, 502)
  upstream.mock.mockImplementation(async () => new Response('HTML error'))
  assert.equal((await worker.fetch(new Request(url), env)).status, 502)
  upstream.mock.mockImplementation(async () => { throw Error('private failure') })
  const res = await send()
  assert.equal(res.status, 502)
  assert.equal(await res.text(), '')
  assert.equal(upstream.mock.callCount(), 4)
})

test('abort a stalled upstream after five seconds without retrying', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const upstream = t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason))
  }))
  const pending = worker.fetch(new Request(url), env)
  t.mock.timers.tick(5000)
  assert.equal((await pending).status, 504)
  assert.equal(upstream.mock.callCount(), 1)
})
