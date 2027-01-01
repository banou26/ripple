/* global __SW_MODE__, __SW_BUILD__, __SW_MANIFEST__ */
// Bundled into a self-contained classic IIFE script by `scripts/build-sw.mjs`, which bakes in the
// three build constants below and refuses to ship a worker where any placeholder survives.

import { match, put } from '@banou/ponyfill/cache'

const PREFIX = new URL('/__ripple-stream/', self.location.href).href

const live = new Map()
const writing = new Set()

// The dev defaults keep BUILD fixed during development so the worker does not churn.
const MODE = __SW_MODE__
const BUILD = __SW_BUILD__
const MANIFEST = __SW_MANIFEST__

const CACHE = 'ripple-assets-' + BUILD
const ACTIVE = 'ripple-active'

const urlOf = (path) => new URL(path, self.location.href).href

/*
 * All this worker may answer from its cache: hash-named chunks and the engine's wasm, not the WebRTC stack's 3 MB. Such a
 * path names its bytes, so a hit from any build is right. Never the document or /sw.js: served from a cache, a broken build
 * could not be replaced by the next deploy. It is needed because a deploy rotates these names, and Cloudflare answers an
 * old one with the app's HTML and a 200.
 */
const HASHED = /^\/(?:(?:assets\/)?[A-Za-z0-9_.$-]+-[A-Za-z0-9_-]{8}\.js|assets\/libtorrent-[A-Za-z0-9_-]{8}\.wasm)$/

// an HTML answer is that fallback for a chunk that is gone, which must never be stored
const isChunk = (response) => response.ok && /javascript|wasm/.test(response.headers.get('content-type') || '')

const hasBytes = async (response) => {
  const reader = response.body?.getReader()
  if (!reader) return false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return false
    if (value && value.byteLength > 0) {
      // Do not await cancel(): on a cloned Response, tee()'s cancel waits for the other branch to settle too.
      void reader.cancel().catch(() => {})
      return true
    }
  }
}

// A chunk is served whether or not it can be kept: with a full storage every put is refused, and a worker that answered
// with that error left the page empty after each release (2026-12-26). `@banou/ponyfill/cache` `put` also reads back what
// Firefox stored and deletes short or empty entries before throwing QuotaExceededError.
const keep = async (path, response) => {
  writing.add(path)
  try {
    await put(await caches.open(CACHE), urlOf(path), response)
  } catch {}
  finally {
    writing.delete(path)
  }
}

const kept = async (path) => {
  // Never serve an entry while `put` is still verifying it: Firefox can expose a short or empty body before deleting it.
  if (writing.has(path)) return undefined
  const url = urlOf(path)
  try {
    const names = (await caches.keys()).filter((key) => key.startsWith('ripple-assets-'))
    const ordered = names.includes(CACHE) ? [CACHE, ...names.filter((key) => key !== CACHE)] : names
    for (const name of ordered) {
      const cache = await caches.open(name)
      const found = await match(cache, url)
      if (!found) continue
      // A browser closed between `cache.put` and `put`'s read-back delete can still leave a 0-byte entry behind.
      if (await hasBytes(found.clone()).catch(() => false)) return found
      await cache.delete(url).catch(() => {})
    }
  } catch {}
  return undefined
}

const dropEmptyFiles = async () => {
  for (const name of await caches.keys()) {
    if (!name.startsWith('ripple-assets-')) continue
    const cache = await caches.open(name)
    for (const request of await cache.keys()) {
      const found = await match(cache, request)
      if (!found) continue
      if (!(await hasBytes(found).catch(() => false))) await cache.delete(request).catch(() => {})
    }
  }
}

const PRECACHE_ATTEMPTS = 3

const precache = async () => {
  let missing = MANIFEST.map(([path]) => path)
  for (let attempt = 0; attempt < PRECACHE_ATTEMPTS && missing.length > 0; attempt++) {
    const failed = await Promise.all(missing.map(async (path) => {
      try {
        const response = await fetch(path)
        if (!isChunk(response)) return path
        // read whole first, so that a connection lost on the way counts, and a full storage does not
        await keep(path, new Response(await response.blob(), response))
        return null
      } catch {
        return path
      }
    }))
    missing = failed.filter((path) => path !== null)
  }
  if (missing.length > 0) throw new Error('precache incomplete: ' + missing.join(', '))
}

self.addEventListener('install', (event) => {
  // the remote kill switch: with src/sw.mode as `purge`, the next deploy's worker takes over at once, deletes every cache
  // and answers nothing
  if (MODE === 'purge') { self.skipWaiting(); return }
  /*
   * No skipWaiting: the page decides when a new worker takes over, and reads an installed one as a downloaded update. So
   * with a worker already active an incomplete precache fails the install, which the browser tries again at its next
   * update check. The first install never fails on it: no worker at all is worse than a cache that fills on demand.
   */
  event.waitUntil(precache().catch((error) => {
    if (self.registration.active) throw error
  }))
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    if (MODE === 'purge') {
      for (const key of await caches.keys()) await caches.delete(key)
      await self.clients.claim()
      return
    }
    /*
     * Every generation but this one and the one active before it: a page the update gate leaves on the previous build
     * still loads its lazy chunks, the torrent engine's included, through this worker. With no record yet (or an empty
     * one left by a pre-fix Firefox write), nothing goes.
     */
    try {
      const record = await caches.open(ACTIVE)
      const activeUrl = urlOf('/')
      const previous = await (await match(record, activeUrl))?.text()
      if (previous) {
        for (const key of await caches.keys()) {
          if (key.startsWith('ripple-assets-') && key !== CACHE && key !== previous) await caches.delete(key)
        }
      }
      await put(record, activeUrl, new Response(CACHE))
    } catch {}
    try {
      await dropEmptyFiles()
    } catch {}
    await self.clients.claim()
  })())
})

/*
 * Chrome keeps a page that left mid-save in its back-forward cache for up to 10 minutes, and one brought back goes on
 * pinging every 10 s and feeding the save. Evicted, it says nothing, and Chrome keeps the download in progress for good
 * (Chromium 156). So a save with no ping for 11 minutes is failed, counted in minutes rather than timed, so a machine
 * waking from sleep is not taken for a page gone.
 */
const SILENT_MINUTES = 11

self.addEventListener('message', (event) => {
  const data = event.data
  if (!data) return
  if (data.type === 'stream-open') {
    const port = event.ports[0]
    if (!port) return
    live.set(data.id, { name: data.name, size: data.size, port, resolvePull: null, silent: 0 })
    port.postMessage({ type: 'stream-ready' })
    return
  }
  // Answered only while the download is still live: a worker killed mid-download comes back with an empty map.
  if (data.type === 'ping' && live.has(data.id) && event.source) {
    live.get(data.id).silent = 0
    event.source.postMessage({ type: 'pong', id: data.id })
    return
  }
  // only a waiting worker is sent this, and taking over fires controllerchange in every open page
  if (data.type === 'take-over') self.skipWaiting()
  if (data.type === 'which-build' && event.source) {
    event.source.postMessage({ type: 'build', build: BUILD, mode: MODE })
  }
})

/*
 * Chromium 156 cancels a save named 250 UTF-8 bytes or more and Firefox 157 one of 244 or more, with no word to the page
 * (measured on Linux, whose names hold 255 bytes: each browser writes under a longer temporary name first).
 */
const MAX_NAME_BYTES = 200
const utf8Bytes = (text) => new TextEncoder().encode(text).length
const fitName = (name) => {
  if (utf8Bytes(name) <= MAX_NAME_BYTES) return name
  const dot = name.lastIndexOf('.')
  const extension = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : ''
  let stem = ''
  for (const char of name.slice(0, name.length - extension.length)) {
    if (utf8Bytes(stem + char + extension) > MAX_NAME_BYTES) break
    stem += char
  }
  return stem + extension
}

// A header value holds no character above U+00FF, so the quoted name is ASCII and the browsers save under filename*
// (RFC 6266), which carries the real one.
const disposition = (asked) => {
  const name = fitName(String(asked || 'download'))
  const safe = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  return `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

self.addEventListener('fetch', (event) => {
  const url = event.request.url

  if (MODE !== 'purge' && event.request.method === 'GET' && !url.startsWith(PREFIX)) {
    const path = new URL(url).pathname
    if (new URL(url).origin === self.location.origin && HASHED.test(path)) {
      event.respondWith((async () => {
        // any generation: a page still on the previous build asks for that build's chunks
        const hit = await kept(path)
        if (hit) return hit
        const fresh = await fetch(event.request)
        if (isChunk(fresh)) await keep(path, fresh.clone())
        return fresh
      })())
      return
    }
  }

  if (!url.startsWith(PREFIX)) return

  const id = url.slice(PREFIX.length).split('/')[0]
  const entry = live.get(id)
  // Answered rather than left to fall through: an unclaimed synthetic URL would be served the app's own HTML.
  if (!entry) {
    event.respondWith(new Response('Unknown download', { status: 404 }))
    return
  }

  let headers
  try {
    headers = new Headers({
      'Content-Type': 'application/octet-stream',
      // else Chromium looks at the first bytes before it lists the download, and they can take a minute to come
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': disposition(entry.name),
      'Cache-Control': 'no-store',
    })
  } catch {
    // Unanswered, the frame would get the app's page and the page would wait for bytes forever.
    live.delete(id)
    entry.port.postMessage({ type: 'error' })
    event.respondWith(new Response('Download failed', { status: 500 }))
    return
  }
  // Only when it is known exactly: a zip's length is not known until it has been written.
  if (entry.size > 0) headers.set('Content-Length', String(entry.size))

  const finish = () => {
    if (entry.done) return
    entry.done = true
    clearInterval(entry.watch)
    live.delete(id)
    const resolve = entry.resolvePull
    entry.resolvePull = null
    if (resolve) resolve()
  }

  const body = new ReadableStream({
    start(controller) {
      entry.watch = setInterval(() => {
        if (++entry.silent <= SILENT_MINUTES) return
        controller.error(new Error('the page is gone'))
        entry.port.postMessage({ type: 'error' })
        finish()
      }, 60_000)
      entry.port.onmessage = (e) => {
        const msg = e.data
        if (!msg || entry.done) return
        if (msg.type === 'chunk') {
          controller.enqueue(msg.data)
          const resolve = entry.resolvePull
          entry.resolvePull = null
          if (resolve) resolve()
          return
        }
        if (msg.type === 'end') {
          controller.close()
          finish()
          return
        }
        if (msg.type === 'abort') {
          controller.error(new Error(msg.reason || 'aborted'))
          finish()
        }
      }
    },
    // Returning a promise that only settles once the chunk arrives is what creates the backpressure.
    pull() {
      return new Promise((resolve) => {
        entry.resolvePull = resolve
        entry.port.postMessage({ type: 'pull' })
      })
    },
    cancel(reason) {
      entry.port.postMessage({ type: 'cancel', reason: String(reason) })
      finish()
    },
  })

  event.respondWith(new Response(body, { headers }))
})
