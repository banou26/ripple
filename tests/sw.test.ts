// The service worker sits in front of every request, so what it does NOT do is what matters

import { describe, expect, it, vi } from 'vitest'

// Text rather than fs: node's fs is shimmed away in this browser-targeted vitest environment
import source from '../src/sw.js?raw'
import buildScript from '../scripts/build-sw.mjs?raw'

const ORIGIN = 'https://torrent.fkn.app'

type Handler = (event: any) => void

const boot = () => {
  const on: Record<string, Handler> = {}
  const self = {
    location: { href: `${ORIGIN}/sw.js` },
    addEventListener: (type: string, cb: Handler) => { on[type] = cb },
    skipWaiting: () => {},
    clients: { claim: () => Promise.resolve() },
  }
  new Function('self', source)(self)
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
 * The caching half, booted from the STAMPED worker rather than the source.
 *
 * That distinction is the whole value of these tests. `src/sw.js` ships three placeholder lines that
 * the build replaces, and a stamp that silently failed to match would produce a worker with an empty
 * manifest and a BUILD that never changes: it would cache nothing and announce no updates, while
 * every test against the raw source still passed. So these run `stamp()` first, exactly as the build
 * does, and boot the result.
 */
type Fetch = (path: string) => Promise<Response>

const bootStamped = (
  opts: { mode: string, build: string, manifest: [string, string][] },
  caches: any,
  { fetch = () => Promise.reject(new Error('no fetch')), active = null }: { fetch?: Fetch, active?: unknown } = {},
) => {
  const src = source
    .replace(/^const MODE = .*\/\/ @stamp:mode$/m, `const MODE = ${JSON.stringify(opts.mode)}    // @stamp:mode`)
    .replace(/^const BUILD = .*\/\/ @stamp:build$/m, `const BUILD = ${JSON.stringify(opts.build)}   // @stamp:build`)
    .replace(/^const MANIFEST = .*\/\/ @stamp:manifest$/m, `const MANIFEST = ${JSON.stringify(opts.manifest)} // @stamp:manifest`)
  // the marker must have MATCHED, or every assertion below would be measuring the dev defaults
  if (src.includes("= 'dev'")) throw new Error('the stamp did not replace the placeholders')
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

const fakeCaches = () => {
  const stores = new Map<string, Map<string, Response>>()
  const api = {
    open: async (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map())
      const store = stores.get(name)!
      return {
        // a copy per match, as the Cache API gives, so a body can be read on every match
        match: async (k: string) => store.get(k)?.clone(),
        put: async (k: string, v: Response) => { store.set(k, v) },
        addAll: async (keys: string[]) => { for (const k of keys) store.set(k, new Response('x')) },
      }
    },
    match: async (k: string) => {
      for (const store of stores.values()) if (store.has(k)) return store.get(k)!.clone()
      return undefined
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    _stores: stores,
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

  it('does not take over on install, so an open page keeps the build it loaded with', () => {
    const caches = fakeCaches()
    const { on, skipped } = bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches)
    on.install?.({ waitUntil: () => {} })
    expect(skipped).toHaveLength(0)
  })

  it('takes over when a page asks, which is what moves every tab onto the new build', () => {
    const caches = fakeCaches()
    const { on, skipped } = bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches)
    on.message?.({ data: { type: 'take-over' } })
    expect(skipped).toHaveLength(1)
  })

  /** the kill switch: one committed word, and the next deploy's worker stands aside at once */
  it('takes over immediately and caches nothing in purge mode', async () => {
    const caches = fakeCaches()
    const { on, skipped } = bootStamped({ mode: 'purge', build: 'b1', manifest: MANIFEST }, caches)
    on.install?.({ waitUntil: () => {} })
    expect(skipped).toHaveLength(1)
    const taken = requestFor(`${ORIGIN}/assets/worker-AAAA1111.js`)
    on.fetch?.(taken.event)
    expect(taken.taken(), 'purge mode must answer nothing from cache').toBeNull()
  })

  it('leaves everything that is not a hashed chunk on the network', () => {
    const caches = fakeCaches()
    const { on } = bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches)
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
    const { on } = bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches, { fetch })
    for (const path of ['/index-Bx33zPvJ.js', '/assets/libtorrent-CQ_rL18u.wasm']) {
      const r = requestFor(ORIGIN + path)
      on.fetch?.({ ...r.event, request: { url: ORIGIN + path, method: 'GET' } })
      expect(r.taken(), `${path} must be answered by the worker`).not.toBeNull()
      // respondWith was handed the route's promise
      await (r.taken() as unknown as Promise<Response>)
    }
    expect([...caches._stores.get('ripple-assets-b1')!.keys()].sort()).toEqual(['/assets/libtorrent-CQ_rL18u.wasm', '/index-Bx33zPvJ.js'])
  })

  it('precaches the engine wasm, which answers as wasm rather than as a script', async () => {
    const caches = fakeCaches()
    const fetch = async (path: string) => new Response('bytes', { headers: { 'content-type': path.endsWith('.wasm') ? 'application/wasm' : 'application/javascript' } })
    const manifest: [string, string][] = [...MANIFEST, ['/index-Bx33zPvJ.js', 'h3'], ['/assets/libtorrent-CQ_rL18u.wasm', 'h4']]
    const { on } = bootStamped({ mode: 'cache', build: 'b2', manifest }, caches, { fetch, active: {} })
    let done: Promise<unknown> = Promise.resolve()
    on.install!({ waitUntil: (p: Promise<unknown>) => { done = p } })
    await expect(done).resolves.toBeUndefined()
    expect(caches._stores.get('ripple-assets-b2')?.has('/assets/libtorrent-CQ_rL18u.wasm')).toBe(true)
  })

  // THE REGRESSION: after a release, whoever's storage was full saw an empty page on every visit (2026-12-26)
  it.each([['with a full storage, keeps nothing', fullCaches], ['with a cache that cannot be read', brokenCaches]])('%s and serves the script all the same', async (_, cachesOf) => {
    const { on } = bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, cachesOf(), { fetch: async () => new Response('bytes', { headers: { 'content-type': 'application/javascript' } }) })
    const r = requestFor(ORIGIN + '/index-Bx33zPvJ.js')
    on.fetch?.({ ...r.event, request: { url: ORIGIN + '/index-Bx33zPvJ.js', method: 'GET' } })
    expect(await (await (r.taken() as unknown as Promise<Response>)).text()).toBe('bytes')
  })

  it('still serves a streamed download, which shares this worker', async () => {
    const caches = fakeCaches()
    const { on } = bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, caches)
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
      [...(caches._stores.get('ripple-assets-b2')?.keys() ?? [])].sort()

    it('fails an update whose chunks did not all arrive', async () => {
      const caches = fakeCaches()
      const fetch = async (path: string) => path.includes('worker-') ? new Response('', { status: 503 }) : script()
      const { on } = bootStamped({ mode: 'cache', build: 'b2', manifest: MANIFEST }, caches, { fetch, active: {} })
      await expect(install(on)).rejects.toThrow()
    })

    it('counts the SPA fallback as a chunk that did not arrive', async () => {
      const caches = fakeCaches()
      const html = () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } })
      const fetch = async (path: string) => path.includes('worker-') ? html() : script()
      const { on } = bootStamped({ mode: 'cache', build: 'b2', manifest: MANIFEST }, caches, { fetch, active: {} })
      await expect(install(on)).rejects.toThrow()
      expect(await stored(caches)).toEqual(['/assets/libtorrent-BBBB2222.js'])
    })

    it('fails an update with a chunk that broke off on its way', async () => {
      const broken = () => new Response(new ReadableStream({ start: (c) => { c.enqueue(new Uint8Array(3)) }, pull: (c) => { c.error(new TypeError('network')) } }), { headers: { 'content-type': 'application/javascript' } })
      const fetch = async (path: string) => path.includes('worker-') ? broken() : script()
      const { on } = bootStamped({ mode: 'cache', build: 'b2', manifest: MANIFEST }, fakeCaches(), { fetch, active: {} })
      await expect(install(on)).rejects.toThrow()
    })

    // else the worker before it stays for good, and only a new one can bring a repair
    it.each([['full', fullCaches], ['broken', brokenCaches]])('installs an update whose chunks all arrived where the storage is %s', async (_, cachesOf) => {
      const { on } = bootStamped({ mode: 'cache', build: 'b2', manifest: MANIFEST }, cachesOf(), { fetch: async () => script(), active: {} })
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
      const { on } = bootStamped({ mode: 'cache', build: 'b2', manifest: MANIFEST }, caches, { fetch, active: {} })
      await expect(install(on)).resolves.toBeUndefined()
      expect(await stored(caches)).toEqual(['/assets/libtorrent-BBBB2222.js', '/assets/worker-AAAA1111.js'])
      expect(asked.filter((p) => p.includes('libtorrent-')), 'a chunk already stored was asked for again').toHaveLength(1)
    })

    /** A first visit has no worker to fall back on, and one with a cold cache still routes. */
    it('installs the first worker even when chunks are missing', async () => {
      const caches = fakeCaches()
      const fetch = async (path: string) => path.includes('worker-') ? new Response('', { status: 503 }) : script()
      const { on } = bootStamped({ mode: 'cache', build: 'b2', manifest: MANIFEST }, caches, { fetch })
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
      const { on } = bootStamped({ mode: 'cache', build, manifest: MANIFEST }, caches, { fetch: async () => fallback() })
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
      await (await caches.open('ripple-assets-b1')).put('/assets/worker-OLDOLD11.js', script('old engine'))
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

    // a page is claimed or its downloads have no worker to go through until its next load
    it.each([['full', fullCaches], ['broken', brokenCaches]])('claims the page where the storage is %s and takes no record', async (_, cachesOf) => {
      const { on, claimed } = bootStamped({ mode: 'cache', build: 'b1', manifest: MANIFEST }, cachesOf())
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

  it('names its cache after the build, so generations cannot collide', () => {
    const caches = fakeCaches()
    const { on } = bootStamped({ mode: 'cache', build: 'deadbeef', manifest: MANIFEST }, caches)
    on.install?.({ waitUntil: (p: Promise<unknown>) => p })
    expect(source).toContain("'ripple-assets-' + BUILD")
  })
})

/**
 * The build decides what is precached and the worker what is served from cache, so the two rules
 * must be the same rule. Compared as text: build-sw.mjs does its work at import, so it cannot be
 * imported.
 */
it('precaches exactly what the worker serves from cache', () => {
  const rule = (text: string) => text.match(/^(?:export )?const HASHED = (.+)$/m)?.[1]
  expect(rule(source)).toBeTruthy()
  expect(rule(buildScript)).toBe(rule(source))
})
