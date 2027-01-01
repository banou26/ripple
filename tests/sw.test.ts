// The service worker sits in front of every request, so what it does NOT do is what matters

import { beforeAll, describe, expect, it, vi } from 'vitest'

// Text rather than fs: node's fs is shimmed away in this browser-targeted vitest environment
import source from '../src/sw.js?raw'
import buildScript from '../scripts/build-sw.mjs?raw'
import { bundleSw } from '../scripts/build-sw.mjs'

const ORIGIN = 'https://torrent.fkn.app'

type Handler = (event: any) => void

const bundles = new Map<string, Promise<string>>()
const bundled = (opts?: { mode: string, build: string, manifest: [string, string][] }): Promise<string> => {
  const key = opts ? JSON.stringify(opts) : 'dev'
  const existing = bundles.get(key)
  if (existing) return existing
  const job: Promise<string> = bundleSw(opts)
  bundles.set(key, job)
  return job
}

let devBundle = ''
beforeAll(async () => { devBundle = await bundled() })

const boot = () => {
  const on: Record<string, Handler> = {}
  const self = {
    location: { href: `${ORIGIN}/sw.js` },
    addEventListener: (type: string, cb: Handler) => { on[type] = cb },
    skipWaiting: () => {},
    clients: { claim: () => Promise.resolve() },
  }
  new Function('self', devBundle)(self)
  return on
}

const requestFor = (url: string) => {
  let response: Response | null = null
  const event = { request: { url }, respondWith: (r: Response) => { response = r } }
  return { event, taken: () => response }
}

const openStream = (on: Record<string, Handler>, id: string, name: string, size = 0) => {
  const channel = new MessageChannel()
  const source: { sent: any[], postMessage: (m: any) => void } = {
    sent: [],
    postMessage: (m: any) => { source.sent.push(m) },
  }
  on.message!({ data: { type: 'stream-open', id, name, size }, ports: [channel.port2], source })
  return { port: channel.port1, source }
}

describe('service worker', () => {
  it('leaves every request that is not a download on the network path', () => {
    const on = boot()
    const untouched = [
      `${ORIGIN}/`,
      `${ORIGIN}/index.js`,
      `${ORIGIN}/assets/index-Bx33zPvJ.js`,
      `${ORIGIN}/libav.wasm`,
      `${ORIGIN}/watch/abc`,
      `${ORIGIN}/legal?next=/__ripple-stream/1`,
      'https://other.example/__ripple-stream/1/x',
    ]
    for (const url of untouched) {
      const { event, taken } = requestFor(url)
      on.fetch!(event)
      expect(taken(), url).toBeNull()
    }
  })

  it('answers an unclaimed download rather than letting it fall through to the app', async () => {
    const on = boot()
    const { event, taken } = requestFor(`${ORIGIN}/__ripple-stream/nope/file.mkv`)
    on.fetch!(event)
    expect(taken()!.status).toBe(404)
  })

  it('streams the page bytes out byte-exact, one chunk in flight at a time', async () => {
    const on = boot()
    const { port } = openStream(on, 'abc', 'movie.mkv', 12)
    const ready = await new Promise<any>((resolve) => { port.onmessage = (e) => resolve(e.data) })
    expect(ready).toEqual({ type: 'stream-ready' })

    const chunks = [new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6, 7, 8]), new Uint8Array([9, 10, 11, 12])]
    let outstanding = 0
    let peak = 0
    let next = 0
    port.onmessage = (event: MessageEvent) => {
      if (event.data?.type !== 'pull') return
      if (next < chunks.length) {
        outstanding++
        peak = Math.max(peak, outstanding)
        port.postMessage({ type: 'chunk', data: chunks[next++] })
      } else {
        port.postMessage({ type: 'end' })
      }
    }

    const { event, taken } = requestFor(`${ORIGIN}/__ripple-stream/abc/movie.mkv`)
    on.fetch!(event)
    const response = taken()!
    expect(response.headers.get('Content-Length')).toBe('12')
    expect(response.headers.get('Content-Disposition')).toContain('attachment')
    expect(response.headers.get('Content-Disposition')).toContain('movie.mkv')

    const reader = response.body!.getReader()
    const got: number[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      outstanding--
      got.push(...value)
    }
    expect(got).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    expect(peak).toBe(1)
  })

  /** A header holds no character above U+00FF, and a name past it used to throw here, leaving the save waiting forever. */
  it('names a file beyond Latin-1 in an ASCII header, its real name in filename*', () => {
    const on = boot()
    const name = '\u65e5\u672c\u8a9e \u{1f3ac} Somebody\u2019s \u2013 caf\u00e9 "x".mkv'
    openStream(on, 'jp', name, 4)
    const { event, taken } = requestFor(`${ORIGIN}/__ripple-stream/jp/${encodeURIComponent(name)}`)
    on.fetch!(event)
    const header = taken()!.headers.get('Content-Disposition')!
    const [, quoted, encoded] = header.match(/^attachment; filename="([^"]*)"; filename\*=UTF-8''(.+)$/)!
    expect(quoted).toMatch(/^[\x20-\x7e]+$/)
    expect(decodeURIComponent(encoded!)).toBe(name)
  })

  /** Chromium cancels a save named 250 bytes or more in UTF-8 and Firefox one of 244, and the page heard only a cancel. */
  it('cuts a name too long to save to 200 bytes in UTF-8, keeping its extension', () => {
    const on = boot()
    const saved = (id: string, name: string) => {
      openStream(on, id, name, 4)
      const { event, taken } = requestFor(`${ORIGIN}/__ripple-stream/${id}/x`)
      on.fetch!(event)
      return decodeURIComponent(taken()!.headers.get('Content-Disposition')!.split("UTF-8''")[1]!)
    }
    expect(saved('jp', '映'.repeat(300) + '.mkv')).toBe('映'.repeat(65) + '.mkv')
    expect(saved('emoji', '\u{1f3ac}'.repeat(70) + ' end.mp4')).toBe('\u{1f3ac}'.repeat(49) + '.mp4')
    expect(saved('ascii', 'b'.repeat(300))).toBe('b'.repeat(200))
    expect(saved('fits', '映'.repeat(60) + '.mkv')).toBe('映'.repeat(60) + '.mkv')
  })

  it('answers an error, and tells the page, when the header cannot be built', async () => {
    const on = boot()
    const { port, source } = openStream(on, 'bad', 'half \ud800.mkv', 4)
    const said: string[] = []
    port.onmessage = (event: MessageEvent) => { said.push(event.data?.type) }
    const { event, taken } = requestFor(`${ORIGIN}/__ripple-stream/bad/x.mkv`)
    on.fetch!(event)
    expect(taken()!.ok).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(said).toEqual(['stream-ready', 'error'])
    // and the download is forgotten: no longer answered as live
    on.message!({ data: { type: 'ping', id: 'bad' }, source })
    expect(source.sent).toEqual([])
  })

  it('omits Content-Length when the size is not known, as for a zip', async () => {
    const on = boot()
    const { port } = openStream(on, 'zip1', 'library.zip')
    port.onmessage = (event: MessageEvent) => {
      if (event.data?.type === 'pull') port.postMessage({ type: 'end' })
    }
    const { event, taken } = requestFor(`${ORIGIN}/__ripple-stream/zip1/library.zip`)
    on.fetch!(event)
    expect(taken()!.headers.get('Content-Length')).toBeNull()
    await taken()!.text()
  })

  it('answers a ping only while the download is live', () => {
    const on = boot()
    const { source } = openStream(on, 'abc', 'movie.mkv')
    on.message!({ data: { type: 'ping', id: 'abc' }, ports: [], source })
    expect(source.sent).toEqual([{ type: 'pong', id: 'abc' }])
    on.message!({ data: { type: 'ping', id: 'gone' }, ports: [], source })
    expect(source.sent).toHaveLength(1)
  })

  it('survives the page ending a download twice', async () => {
    const on = boot()
    const { port } = openStream(on, 'twice', 'movie.mkv')
    port.onmessage = (event: MessageEvent) => {
      if (event.data?.type !== 'pull') return
      port.postMessage({ type: 'end' })
      port.postMessage({ type: 'end' })
    }
    const { event, taken } = requestFor(`${ORIGIN}/__ripple-stream/twice/movie.mkv`)
    on.fetch!(event)
    expect(await taken()!.text()).toBe('')
  })

  it('tells the page when the user cancels the download', async () => {
    const on = boot()
    const { port } = openStream(on, 'abc', 'movie.mkv')
    const cancelled = new Promise<any>((resolve) => {
      port.onmessage = (event: MessageEvent) => {
        if (event.data?.type === 'cancel') resolve(event.data)
      }
    })
    const { event, taken } = requestFor(`${ORIGIN}/__ripple-stream/abc/movie.mkv`)
    on.fetch!(event)
    await taken()!.body!.cancel('user cancelled')
    expect((await cancelled).type).toBe('cancel')
  })

  /** Chrome keeps the download in progress for good once its page is evicted from the back-forward cache. */
  it('fails a save whose page has not pinged for 11 minutes, and keeps one that pings', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const on = boot()
      const saving = (id: string) => {
        const { port, source } = openStream(on, id, 'film.mkv', 4)
        const said: string[] = []
        port.onmessage = (event: MessageEvent) => { said.push(event.data?.type) }
        const { event, taken } = requestFor(`${ORIGIN}/__ripple-stream/${id}/film.mkv`)
        on.fetch!(event)
        const save = { said, source, port, outcome: 'reading' }
        taken()!.body!.getReader().read().then(() => { save.outcome = 'read' }, () => { save.outcome = 'failed' })
        return save
      }
      const left = saving('left')
      const stays = saving('stays')
      const minutes = async (n: number) => {
        for (let minute = 0; minute < n; minute++) {
          on.message!({ data: { type: 'ping', id: 'stays' }, source: stays.source })
          await vi.advanceTimersByTimeAsync(60_000)
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      await minutes(10)
      expect([left.outcome, left.said]).toEqual(['reading', ['stream-ready', 'pull']])
      await minutes(10)
      expect([left.outcome, left.said]).toEqual(['failed', ['stream-ready', 'pull', 'error']])
      expect([stays.outcome, stays.said]).toEqual(['reading', ['stream-ready', 'pull']])
      // and neither leaves its watch running once it has ended
      stays.port.postMessage({ type: 'end' })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

/**
 * The caching half, booted from the BUNDLED worker rather than the source.
 *
 * `scripts/build-sw.mjs` bundles `src/sw.js` with `__SW_MODE__`, `__SW_BUILD__`, and `__SW_MANIFEST__`
 * defined, matching the exact IIFE emitted to `build/sw.js` and served in dev.
 */
type Fetch = (path: string) => Promise<Response>

const bootStamped = async (
  opts: { mode: string, build: string, manifest: [string, string][] },
  caches: any,
  { fetch = () => Promise.reject(new Error('no fetch')), active = null }: { fetch?: Fetch, active?: unknown } = {},
) => {
  const src = await bundled(opts)
  const on: Record<string, Handler> = {}
  const skipped: boolean[] = []
  const claimed: boolean[] = []
  const self = {
    location: { href: `${ORIGIN}/sw.js`, origin: ORIGIN },
    addEventListener: (type: string, cb: Handler) => { on[type] = cb },
    skipWaiting: () => skipped.push(true),
    clients: { claim: async () => { claimed.push(true) } },
    registration: { active },
    caches,
  }
  new Function('self', 'caches', 'fetch', 'URL', src)(self, caches, fetch, URL)
  return { on, skipped, claimed }
}

const rawUrl = (k: RequestInfo | URL) => k instanceof Request ? k.url : String(k)
const keyOf = (k: RequestInfo | URL) => new URL(rawUrl(k), ORIGIN).href.split('#')[0]!
const pathOf = (k: string) => new URL(k, ORIGIN).pathname

const fakeCaches = (interceptPut?: (store: Map<string, Response>, key: string, response: Response) => Promise<boolean>) => {
  const stores = new Map<string, Map<string, Response>>()
  const matchedUrls: string[] = []
  const api = {
    open: async (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map())
      const store = stores.get(name)!
      return {
        // Cache Storage ignores URL fragments and returns a fresh copy on each match.
        match: async (k: RequestInfo | URL) => {
          matchedUrls.push(rawUrl(k))
          return store.get(keyOf(k))?.clone()
        },
        put: async (k: RequestInfo | URL, v: Response) => {
          const key = keyOf(k)
          if (interceptPut && await interceptPut(store, key, v)) return
          store.set(key, v)
        },
        delete: async (k: RequestInfo | URL) => store.delete(keyOf(k)),
        keys: async () => [...store.keys()].map((url) => new Request(url)),
        addAll: async (keys: string[]) => { for (const k of keys) store.set(keyOf(k), new Response('x')) },
      }
    },
    match: async (k: RequestInfo | URL) => {
      matchedUrls.push(rawUrl(k))
      const key = keyOf(k)
      for (const store of stores.values()) if (store.has(key)) return store.get(key)!.clone()
      return undefined
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    _stores: stores,
    _matchedUrls: matchedUrls,
  }
  return api
}

/** As the browser answers once the site's storage is full. */
const fullCaches = () => {
  const caches = fakeCaches()
  const open = async (name: string) => ({ ...await caches.open(name), put: async () => { throw new DOMException('Quota exceeded.', 'QuotaExceededError') } })
  return { ...caches, open }
}
const brokenCaches = () => {
  const broken = async () => { throw new DOMException('Unexpected internal error.', 'UnknownError') }
  return { ...fakeCaches(), open: broken, match: broken }
}

describe('the caching half of the worker', () => {
  const MANIFEST: [string, string][] = [['/assets/worker-AAAA1111.js', 'h1'], ['/assets/libtorrent-BBBB2222.js', 'h2']]

  it('does not take over on install, so an open page keeps the build it loaded with', async () => {
    const caches = fakeCaches()
    const { on, skipped } = await bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches)
    on.install?.({ waitUntil: () => {} })
    expect(skipped).toHaveLength(0)
  })

  it('takes over when a page asks, which is what moves every tab onto the new build', async () => {
    const caches = fakeCaches()
    const { on, skipped } = await bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches)
    on.message?.({ data: { type: 'take-over' } })
    expect(skipped).toHaveLength(1)
  })

  /** the kill switch: one committed word, and the next deploy's worker stands aside at once */
  it('takes over immediately and caches nothing in purge mode', async () => {
    const caches = fakeCaches()
    const { on, skipped } = await bootStamped({ mode: 'purge', build: 'b1', manifest: MANIFEST }, caches)
    on.install?.({ waitUntil: () => {} })
    expect(skipped).toHaveLength(1)
    const taken = requestFor(`${ORIGIN}/assets/worker-AAAA1111.js`)
    on.fetch?.(taken.event)
    expect(taken.taken(), 'purge mode must answer nothing from cache').toBeNull()
  })

  it('leaves everything that is not a hashed chunk on the network', async () => {
    const caches = fakeCaches()
    const { on } = await bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches)
    // `/jassub/...` is where jassub's own build pass puts its worker and data files. They are
    // unhashed and outside `assets/`, so the service worker must leave every one of them alone; the
    // path here used to be `/jassub-worker.js`, which stopped existing when they moved.
    for (const path of [
      '/', '/watch', '/download', '/index.js', '/sw.js', '/assets/logo.png',
      // the WebRTC stack's wasm, which the engine worker fetches: hashed, but 3 MB that the cache has no room for
      '/assets/webrtc-DCtPDVeu.wasm',
      '/jassub/worker.js', '/jassub/jassub-worker-modern.wasm', '/jassub/jassub-worker-modern.js', '/jassub/default.woff2',
      // unhashed: `normalizer-worklet` would pass for a hash under a rule allowing more than eight
      '/volume-normalizer-worklet.js',
    ]) {
      const r = requestFor(ORIGIN + path)
      on.fetch?.({ ...r.event, request: { url: ORIGIN + path, method: 'GET' } })
      expect(r.taken(), `${path} must not be intercepted`).toBeNull()
    }
  })

  // the entry is hash-named like every chunk, and the engine's wasm a file of its own beside its glue
  it('serves the entry and the engine wasm from cache, and keeps both on use', async () => {
    const caches = fakeCaches()
    const typed = (type: string) => new Response('bytes', { headers: { 'content-type': type } })
    const fetch = async (request: unknown) => String((request as { url: string }).url).endsWith('.wasm') ? typed('application/wasm') : typed('application/javascript')
    const { on } = await bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches, { fetch })
    for (const path of ['/index-Bx33zPvJ.js', '/assets/libtorrent-CQ_rL18u.wasm']) {
      const r = requestFor(ORIGIN + path)
      on.fetch?.({ ...r.event, request: { url: ORIGIN + path, method: 'GET' } })
      expect(r.taken(), `${path} must be answered by the worker`).not.toBeNull()
      // respondWith was handed the route's promise
      await (r.taken() as unknown as Promise<Response>)
    }
    expect([...caches._stores.get('ripple-assets-b1')!.keys()].map(pathOf).sort()).toEqual(['/assets/libtorrent-CQ_rL18u.wasm', '/index-Bx33zPvJ.js'])
  })

  it('precaches the engine wasm, which answers as wasm rather than as a script', async () => {
    const caches = fakeCaches()
    const fetch = async (path: string) => new Response('bytes', { headers: { 'content-type': path.endsWith('.wasm') ? 'application/wasm' : 'application/javascript' } })
    const manifest: [string, string][] = [...MANIFEST, ['/index-Bx33zPvJ.js', 'h3'], ['/assets/libtorrent-CQ_rL18u.wasm', 'h4']]
    const { on } = await bootStamped({ mode: 'cache', build: 'b2', manifest }, caches, { fetch, active: {} })
    let done: Promise<unknown> = Promise.resolve()
    on.install!({ waitUntil: (p: Promise<unknown>) => { done = p } })
    await expect(done).resolves.toBeUndefined()
    expect(caches._stores.get('ripple-assets-b2')?.has(ORIGIN + '/assets/libtorrent-CQ_rL18u.wasm')).toBe(true)
  })

  // THE REGRESSION: after a release, whoever's storage was full saw an empty page on every visit (2026-12-26)
  it.each([['with a full storage, keeps nothing', fullCaches], ['with a cache that cannot be read', brokenCaches]])('%s and serves the script all the same', async (_, cachesOf) => {
    const { on } = await bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, cachesOf(), { fetch: async () => new Response('bytes', { headers: { 'content-type': 'application/javascript' } }) })
    const r = requestFor(ORIGIN + '/index-Bx33zPvJ.js')
    on.fetch?.({ ...r.event, request: { url: ORIGIN + '/index-Bx33zPvJ.js', method: 'GET' } })
    expect(await (await (r.taken() as unknown as Promise<Response>)).text()).toBe('bytes')
  })

  it('looks up cached entries with a # fragment through @banou/ponyfill/cache', async () => {
    const caches = fakeCaches()
    await (await caches.open('ripple-assets-b1')).put(ORIGIN + '/index-Bx33zPvJ.js', new Response('ok', { headers: { 'content-type': 'application/javascript' } }))
    const { on } = await bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches)
    const r = requestFor(ORIGIN + '/index-Bx33zPvJ.js')
    on.fetch?.({ ...r.event, request: { url: ORIGIN + '/index-Bx33zPvJ.js', method: 'GET' } })
    expect(await (await (r.taken() as unknown as Promise<Response>)).text()).toBe('ok')
    expect(caches._matchedUrls).toContain(ORIGIN + '/index-Bx33zPvJ.js#')
  })

  it('deletes a 0-byte entry when Firefox resolves cache.put without room and serves fresh bytes next time', async () => {
    const script = 'export const real = 1'
    let full = true
    const caches = fakeCaches(async (store, key, response) => {
      if (!full) return false
      store.set(key, new Response(new Uint8Array(0), { headers: response.headers }))
      return true
    })
    let calls = 0
    const fetch = async () => { calls++; return new Response(script, { headers: { 'content-type': 'application/javascript' } }) }
    const { on } = await bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches, { fetch })

    const ask = async () => {
      const r = requestFor(ORIGIN + '/index-Bx33zPvJ.js')
      on.fetch?.({ ...r.event, request: { url: ORIGIN + '/index-Bx33zPvJ.js', method: 'GET' } })
      return await (await (r.taken() as unknown as Promise<Response>)).text()
    }

    expect(await ask()).toBe(script)
    expect(caches._stores.get('ripple-assets-b1')?.has(ORIGIN + '/index-Bx33zPvJ.js')).toBe(false)
    full = false
    expect(await ask()).toBe(script)
    expect(calls).toBe(2)
    expect(await caches._stores.get('ripple-assets-b1')?.get(ORIGIN + '/index-Bx33zPvJ.js')?.text()).toBe(script)
  })

  it('deletes a truncated entry when Firefox stores only the first 65536 bytes', async () => {
    const fullBody = 'a'.repeat(130_000)
    const caches = fakeCaches(async (store, key, response) => {
      store.set(key, new Response('a'.repeat(65_536), { headers: response.headers }))
      return true
    })
    const { on } = await bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches, {
      fetch: async () => new Response(fullBody, { headers: { 'content-type': 'application/javascript' } }),
    })
    const r = requestFor(ORIGIN + '/index-Bx33zPvJ.js')
    on.fetch?.({ ...r.event, request: { url: ORIGIN + '/index-Bx33zPvJ.js', method: 'GET' } })
    expect(await (await (r.taken() as unknown as Promise<Response>)).text()).toBe(fullBody)
    expect(caches._stores.get('ripple-assets-b1')?.has(ORIGIN + '/index-Bx33zPvJ.js')).toBe(false)
  })

  it('treats a pre-existing 0-byte cached chunk as a miss, deletes it, and fetches fresh', async () => {
    const caches = fakeCaches()
    const url = ORIGIN + '/index-Bx33zPvJ.js'
    await (await caches.open('ripple-assets-b1')).put(url, new Response(new Uint8Array(0), { headers: { 'content-type': 'application/javascript' } }))
    const { on } = await bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches, {
      fetch: async () => new Response('fresh chunk', { headers: { 'content-type': 'application/javascript' } }),
    })
    const r = requestFor(url)
    on.fetch?.({ ...r.event, request: { url, method: 'GET' } })
    expect(await (await (r.taken() as unknown as Promise<Response>)).text()).toBe('fresh chunk')
    expect(await caches._stores.get('ripple-assets-b1')?.get(url)?.text()).toBe('fresh chunk')
  })

  it('skips a chunk while a put is still verifying it, then serves it once finished', async () => {
    const releasePut = Promise.withResolvers<void>()
    let enteredPut = false
    const putStarted = Promise.withResolvers<void>()
    const caches = fakeCaches(async (store, key, response) => {
      if (!enteredPut) {
        enteredPut = true
        store.set(key, new Response(new Uint8Array(0), { headers: response.headers }))
        putStarted.resolve()
        await releasePut.promise
        store.set(key, response)
        return true
      }
      return false
    })
    let fetches = 0
    const url = ORIGIN + '/index-Bx33zPvJ.js'
    const { on } = await bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches, {
      fetch: async () => { fetches++; return new Response('good', { headers: { 'content-type': 'application/javascript' } }) },
    })
    const r1 = requestFor(url)
    on.fetch?.({ ...r1.event, request: { url, method: 'GET' } })
    const p1 = r1.taken() as unknown as Promise<Response>
    await putStarted.promise
    const r2 = requestFor(url)
    on.fetch?.({ ...r2.event, request: { url, method: 'GET' } })
    const p2 = r2.taken() as unknown as Promise<Response>
    releasePut.resolve()
    expect(await (await p1).text()).toBe('good')
    expect(await (await p2).text()).toBe('good')
    expect(fetches).toBe(2)
  })

  it('still serves a streamed download, which shares this worker', async () => {
    const caches = fakeCaches()
    const { on } = await bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches)
    openStream(on, 'abc', 'file.mkv', 10)
    const r = requestFor(`${ORIGIN}/__ripple-stream/abc`)
    on.fetch?.({ ...r.event, request: { url: `${ORIGIN}/__ripple-stream/abc`, method: 'GET' } })
    expect(r.taken(), 'the download path must still be answered').not.toBeNull()
  })

  /**
   * An install is what the page reads as "the update is downloaded", so with a worker already
   * active it has to mean every chunk arrived. Failing it drops the new worker and the browser
   * installs it again at its next check, while the active one keeps serving.
   */
  describe('the precache', () => {
    const script = () => new Response('export {}', { headers: { 'content-type': 'application/javascript' } })
    const install = (on: Record<string, Handler>) => {
      let done: Promise<unknown> = Promise.resolve()
      on.install!({ waitUntil: (p: Promise<unknown>) => { done = p } })
      return done
    }
    const stored = async (caches: ReturnType<typeof fakeCaches>) =>
      [...(caches._stores.get('ripple-assets-b2')?.keys() ?? [])].map(pathOf).sort()

    it('fails an update whose chunks did not all arrive', async () => {
      const caches = fakeCaches()
      const fetch = async (path: string) => path.includes('worker-') ? new Response('', { status: 503 }) : script()
      const { on } = await bootStamped({ mode: 'cache', build: 'b2', manifest: MANIFEST }, caches, { fetch, active: {} })
      await expect(install(on)).rejects.toThrow()
    })

    it('counts the SPA fallback as a chunk that did not arrive', async () => {
      const caches = fakeCaches()
      const html = () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } })
      const fetch = async (path: string) => path.includes('worker-') ? html() : script()
      const { on } = await bootStamped({ mode: 'cache', build: 'b2', manifest: MANIFEST }, caches, { fetch, active: {} })
      await expect(install(on)).rejects.toThrow()
      expect(await stored(caches)).toEqual(['/assets/libtorrent-BBBB2222.js'])
    })

    it('fails an update with a chunk that broke off on its way', async () => {
      const broken = () => new Response(new ReadableStream({ start: (c) => { c.enqueue(new Uint8Array(3)) }, pull: (c) => { c.error(new TypeError('network')) } }), { headers: { 'content-type': 'application/javascript' } })
      const fetch = async (path: string) => path.includes('worker-') ? broken() : script()
      const { on } = await bootStamped({ mode: 'cache', build: 'b2', manifest: MANIFEST }, fakeCaches(), { fetch, active: {} })
      await expect(install(on)).rejects.toThrow()
    })

    // else the worker before it stays for good, and only a new one can bring a repair
    it.each([['full', fullCaches], ['broken', brokenCaches]])('installs an update whose chunks all arrived where the storage is %s', async (_, cachesOf) => {
      const { on } = await bootStamped({ mode: 'cache', build: 'b2', manifest: MANIFEST }, cachesOf(), { fetch: async () => script(), active: {} })
      await expect(install(on)).resolves.toBeUndefined()
    })

    it('asks again for a chunk that failed once, and installs with every chunk', async () => {
      const caches = fakeCaches()
      const asked: string[] = []
      const fetch = async (path: string) => {
        asked.push(path)
        if (path.includes('worker-') && asked.filter((p) => p === path).length === 1) throw new TypeError('network')
        return script()
      }
      const { on } = await bootStamped({ mode: 'cache', build: 'b2', manifest: MANIFEST }, caches, { fetch, active: {} })
      await expect(install(on)).resolves.toBeUndefined()
      expect(await stored(caches)).toEqual(['/assets/libtorrent-BBBB2222.js', '/assets/worker-AAAA1111.js'])
      expect(asked.filter((p) => p.includes('libtorrent-')), 'a chunk already stored was asked for again').toHaveLength(1)
    })

    /** A first visit has no worker to fall back on, and one with a cold cache still routes. */
    it('installs the first worker even when chunks are missing', async () => {
      const caches = fakeCaches()
      const fetch = async (path: string) => path.includes('worker-') ? new Response('', { status: 503 }) : script()
      const { on } = await bootStamped({ mode: 'cache', build: 'b2', manifest: MANIFEST }, caches, { fetch })
      await expect(install(on)).resolves.toBeUndefined()
    })
  })

  /**
   * The update gate leaves some pages on the build before (a save or a video holds them, another
   * page frames them), and the new worker controls them once it claims, so their chunks stay.
   */
  describe('cache generations', () => {
    const script = (body: string) => new Response(body, { headers: { 'content-type': 'application/javascript' } })
    const fallback = () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } })
    /** installs `build` (its cache exists from then on) and activates it */
    const activate = async (caches: ReturnType<typeof fakeCaches>, build: string) => {
      await caches.open('ripple-assets-' + build)
      const { on } = await bootStamped({ mode: 'cache', build, manifest: MANIFEST }, caches, { fetch: async () => fallback() })
      let done: Promise<unknown> = Promise.resolve()
      on.activate!({ waitUntil: (p: Promise<unknown>) => { done = p } })
      await done
      return on
    }
    const ask = async (on: Record<string, Handler>, path: string): Promise<Response> => {
      const r = requestFor(ORIGIN + path)
      on.fetch!({ ...r.event, request: { url: ORIGIN + path, method: 'GET' } })
      // respondWith was handed the route's promise
      return await (r.taken() as unknown as Promise<Response>)
    }
    const generations = (caches: ReturnType<typeof fakeCaches>) =>
      [...caches._stores.keys()].filter((key) => key.startsWith('ripple-assets-'))

    it('serves a page still on the previous build its own chunks', async () => {
      const caches = fakeCaches()
      await activate(caches, 'b1')
      await (await caches.open('ripple-assets-b1')).put(ORIGIN + '/assets/worker-OLDOLD11.js', script('old engine'))
      const on = await activate(caches, 'b2')
      const response = await ask(on, '/assets/worker-OLDOLD11.js')
      expect(response.headers.get('content-type')).toContain('javascript')
      expect(await response.text()).toBe('old engine')
    })

    it('drops the generation before that, and a build that waited and never took over', async () => {
      const caches = fakeCaches()
      await activate(caches, 'b1')
      await activate(caches, 'b2')
      // installed and waiting, then replaced by b4 before anything took it
      await caches.open('ripple-assets-b3')
      await activate(caches, 'b4')
      expect(generations(caches)).toEqual(['ripple-assets-b2', 'ripple-assets-b4'])
    })

    it('sweeps pre-existing 0-byte chunk entries on activate and keeps non-empty ones', async () => {
      const caches = fakeCaches()
      const store = await caches.open('ripple-assets-b1')
      await store.put(ORIGIN + '/assets/worker-EMPTY111.js', new Response(new Uint8Array(0), { headers: { 'content-type': 'application/javascript' } }))
      await store.put(ORIGIN + '/assets/worker-GOOD1111.js', script('good engine'))
      await activate(caches, 'b2')
      expect(caches._stores.get('ripple-assets-b1')?.has(ORIGIN + '/assets/worker-EMPTY111.js')).toBe(false)
      expect(await caches._stores.get('ripple-assets-b1')?.get(ORIGIN + '/assets/worker-GOOD1111.js')?.text()).toBe('good engine')
    })

    it('treats an empty ripple-active record as missing and deletes no generation', async () => {
      const caches = fakeCaches()
      await caches.open('ripple-assets-a1')
      await (await caches.open('ripple-active')).put(ORIGIN + '/', new Response(new Uint8Array(0)))
      await activate(caches, 'b1')
      expect(generations(caches)).toEqual(['ripple-assets-a1', 'ripple-assets-b1'])
      expect(await caches._stores.get('ripple-active')?.get(ORIGIN + '/')?.text()).toBe('ripple-assets-b1')
    })

    // a page is claimed or its downloads have no worker to go through until its next load
    it.each([['full', fullCaches], ['broken', brokenCaches]])('claims the page where the storage is %s and takes no record', async (_, cachesOf) => {
      const { on, claimed } = await bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, cachesOf())
      let done: Promise<unknown> = Promise.resolve()
      on.activate!({ waitUntil: (p: Promise<unknown>) => { done = p } })
      await done
      expect(claimed).toEqual([true])
    })

    it('deletes nothing on the first activation that keeps a record', async () => {
      const caches = fakeCaches()
      await caches.open('ripple-assets-a1')
      await activate(caches, 'b1')
      expect(generations(caches)).toEqual(['ripple-assets-a1', 'ripple-assets-b1'])
    })
  })

  it('names its cache after the build, so generations cannot collide', async () => {
    const caches = fakeCaches()
    const { on } = await bootStamped({ mode: 'cache', build: 'deadbeef', manifest: MANIFEST }, caches)
    on.install?.({ waitUntil: (p: Promise<unknown>) => p })
    expect(source).toContain("'ripple-assets-' + BUILD")
  })
})

/**
 * The build decides what is precached and the worker what is served from cache, so the two rules
 * must be the same rule. Compared as text so the literal regexes stay identical.
 */
it('precaches exactly what the worker serves from cache', () => {
  const rule = (text: string) => text.match(/^(?:export )?const HASHED = (.+)$/m)?.[1]
  expect(rule(source)).toBeTruthy()
  expect(rule(buildScript)).toBe(rule(source))
})
