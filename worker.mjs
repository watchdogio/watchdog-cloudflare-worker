import { isIP } from 'node:net'

const tracker = 'https://t.watchdog.io/w.js'
const collector = 'https://t.watchdog.io/v1/events'
const maxBytes = 32768

function empty(status, headers = {}) {
  return new Response(null, { status, headers: { 'Cache-Control': 'no-store', ...headers } })
}

// Bound the read even if Content-Length is absent. Validate a decoded copy
// and forward the original bytes, including timing rows and custom properties.
async function readBatch(request, site) {
  if (!/^text\/plain\s*(;|$)/i.test(request.headers.get('Content-Type') || '')) return empty(415)
  if (Number(request.headers.get('Content-Length')) > maxBytes) return empty(413)
  if (!request.body) return empty(400)
  const reader = request.body.getReader()
  const bytes = new Uint8Array(maxBytes)
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (length + value.byteLength > maxBytes) {
        void reader.cancel().catch(() => {})
        return empty(413)
      }
      bytes.set(value, length)
      length += value.byteLength
    }
    const body = bytes.subarray(0, length)
    const batch = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
    if (!Array.isArray(batch?.events) || batch.events.length < 1 || batch.events.length > 10) {
      return empty(400)
    }
    if (batch.site !== site) return empty(403)
    return { body, disabled: batch.recording_disabled === true }
  } catch {
    return empty(400)
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname !== '/insights' || url.search) return empty(404)
    if (request.method !== 'GET' && request.method !== 'POST') {
      return empty(405, { Allow: 'GET, POST' })
    }

    let post
    if (request.method === 'POST') {
      const ip = request.headers.get('CF-Connecting-IP')
      const { WATCHDOG_SITE_ID: site, WATCHDOG_PROXY_KEY: key } = env
      if (!site?.trim() || !key?.trim() || !ip || !isIP(ip)) return empty(503)
      const batch = await readBatch(request, site)
      if (batch instanceof Response) return batch

      // Only trust Cloudflare's edge metadata on this public Worker Route.
      // Reconstruct the opt-out flag. Never copy caller credentials or cookies.
      const headers = new Headers({
        'Content-Type': 'text/plain;charset=UTF-8',
        'User-Agent': request.headers.get('User-Agent') ?? '',
        'Watchdog-Client-IP': ip,
        'Watchdog-Proxy-Key': key
      })
      const origin = request.headers.get('Origin')
      if (origin !== null) headers.set('Origin', origin)
      if (batch.disabled || request.headers.get('Watchdog-Recording-Detection') === 'off') {
        headers.set('Watchdog-Recording-Detection', 'off')
      }
      const country = request.cf?.country
      if (country && /^[A-Z]{2}$/.test(country) && country !== 'XX') {
        headers.set('Watchdog-Client-Country', country)
      }
      post = { method: 'POST', headers, body: batch.body }
    }

    // A redirect must never send a proxy credential to another host.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const upstream = await fetch(post ? collector : tracker, {
        ...post, redirect: 'manual', signal: controller.signal
      })
      if (post) {
        void upstream.body?.cancel().catch(() => {})
        if (upstream.status >= 300 && upstream.status < 400) return empty(502)
        if (upstream.status === 202 && !post.headers.has('Watchdog-Recording-Detection') &&
            upstream.headers.get('Watchdog-Recording') === 'check') {
          return empty(202, { 'Watchdog-Recording': 'check' })
        }
        return empty(upstream.status)
      }
      const type = upstream.headers.get('Content-Type') ?? ''
      if (upstream.status !== 200 || !/^(text|application)\/javascript\s*(;|$)/i.test(type)) {
        void upstream.body?.cancel().catch(() => {})
        return empty(502)
      }
      return new Response(await upstream.arrayBuffer(), {
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
          'X-Content-Type-Options': 'nosniff'
        }
      })
    } catch {
      return empty(controller.signal.aborted ? 504 : 502)
    } finally {
      clearTimeout(timer)
    }
  }
}
