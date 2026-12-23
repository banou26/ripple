// What a room held by an earlier film does to the release a frame opens next, with the real engine and the
// browser's own quota. Firefox holds a frame's room fixed, shrunk here to 2 GiB through its temporary storage limit
// (the group limit is a fifth of it); Chromium's ceiling floats, and is the control. No byte arrives, so it runs
// headless: the torrents are made here and seeded with the library, and the earlier film's chunk files are planted
// sparse, which the quota charges their whole extent, as it does a film that was watched. With no byte, no write is
// refused, and a stated room counts only once one is (APP-1292): a window, an episode left in a batch and the line
// that nothing can make room wait for that, which needs a seeder, so the worker's unit tests carry them
// (worker-window-room, worker-window-batch, worker-refused-write). CI runs Chromium only, so the fixed room is checked
// with --project=firefox (RIPPLE_FIREFOX names the store's Firefox on NixOS).
import type { Page } from '@playwright/test'

import { createHash } from 'node:crypto'

import { expect, test } from './offline'

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const CHUNK = 64 * MiB
// the global temporary limit in KiB, as the pref takes it; a frame's room is a fifth of it
const TEMPORARY_LIMIT_KB = 10 * 1024 * 1024
const STORAGE_LINE = /Too big for this browser|Out of storage space/
const WINDOW_NOTE = 'Streams as you watch'

test.use({
  launchOptions: [async ({ browserName }, use) => {
    await use(browserName === 'firefox'
      ? {
        executablePath: process.env.RIPPLE_FIREFOX || undefined,
        firefoxUserPrefs: { 'media.volume_scale': '0.0', 'dom.quotaManager.temporaryStorage.fixedLimit': TEMPORARY_LIMIT_KB },
      }
      : { executablePath: process.env.RIPPLE_CHROME || undefined, args: ['--mute-audio'] })
  }, { scope: 'worker' }],
})

type Value = number | string | Buffer | Value[] | { [key: string]: Value }
const bencode = (v: Value): Buffer => {
  if (typeof v === 'number') return Buffer.from(`i${v}e`)
  if (typeof v === 'string') return bencode(Buffer.from(v))
  if (Buffer.isBuffer(v)) return Buffer.concat([Buffer.from(`${v.length}:`), v])
  if (Array.isArray(v)) return Buffer.concat([Buffer.from('l'), ...v.map(bencode), Buffer.from('e')])
  return Buffer.concat([Buffer.from('d'), ...Object.keys(v).sort().flatMap((k) => [bencode(k), bencode(v[k]!)]), Buffer.from('e')])
}

// no tracker and no peer will ever have these, so the engine knows them only from the metadata seeded below
const torrent = (name: string, sizes: number[], pieceLength: number) => {
  const total = sizes.reduce((a, b) => a + b, 0)
  const pieces = Buffer.concat(Array.from({ length: Math.ceil(total / pieceLength) }, (_, i) => createHash('sha1').update(`${name}:${i}`).digest()))
  const info: Value = sizes.length === 1
    ? { name, length: sizes[0]!, 'piece length': pieceLength, pieces }
    : { name, 'piece length': pieceLength, pieces, files: sizes.map((length, i) => ({ length, path: [`${name} - ${String(i + 1).padStart(2, '0')}.mkv`] })) }
  const infoHash = createHash('sha1').update(bencode(info)).digest('hex')
  return { infoHash, name, size: total, bytes: [...bencode({ info })], magnet: `magnet:?xt=urn:btih:${infoHash}&dn=${name}` }
}
type Fixture = ReturnType<typeof torrent>

// the owner's release, a 13 episode batch whose fourth episode is 229.5 MiB, and a film bigger than the room
const BATCH = torrent('Batch', [272.3, 245.8, 251.6, 229.5, 231.1, 285.6, 260.5, 258.0, 267.5, 250.3, 268.2, 282.8, 333.9].map((m) => Math.round(m * MiB)), 2 * MiB)
const BIG = torrent('Big', [3 * GiB], 16 * MiB)
// all but 64 MiB of the room
const FILM = torrent('Film', [31 * CHUNK], 16 * MiB)
const SMALL = torrent('Small', [8 * CHUNK], 16 * MiB)
// the person's own download and a film cached after it, together all but 64 MiB of the room, too little for a window
const OWN = torrent('Own', [10 * CHUNK], 16 * MiB)
const CACHED = torrent('Cached', [21 * CHUNK], 16 * MiB)
// two episodes of one batch, the first watched whole and the second 576 MiB in: together all but 64 MiB of the room
const PAIR = torrent('Pair', [22 * CHUNK, 22 * CHUNK], 16 * MiB)

type Earlier = { t: Fixture, kind: 'cache' | 'library' }
// `chunks` is how many chunk files each of the opened torrent's files has on disk, by file index
type Seed = { earlier: Earlier[], opened: Fixture, fileIndex?: number, chunks?: number[] }

/**
 * The library as the session before left it: the films watched seconds ago and the release opened before, with their
 * metadata, and the films' bytes on disk. A cache film is in chunk files of its own; a library one is one plain file.
 */
const seed = (page: Page, { earlier, opened, chunks = [] }: Seed) => page.evaluate(async ({ earlier, opened, chunks, CHUNK }) => {
  const now = Date.now()
  const pathOf = ({ t, kind }: typeof earlier[number]) => (kind === 'cache' ? '/cache/' : '/dl/') + t.infoHash
  const list = [
    ...earlier.map((e) => ({ infoHash: e.t.infoHash, magnet: e.t.magnet, savePath: pathOf(e), addedAt: now, lastUsedAt: now, started: true, ephemeral: e.kind === 'cache' })),
    { infoHash: opened.infoHash, magnet: opened.magnet, savePath: '/cache/' + opened.infoHash, addedAt: now - 86_400_000, lastUsedAt: now - 86_400_000, started: true, ephemeral: true },
  ]
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('keyval-store', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('keyval')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const tx = open.result.transaction('keyval', 'readwrite')
      const store = tx.objectStore('keyval')
      store.put(list, 'ripple:torrents')
      for (const t of [...earlier.map((e) => e.t), opened]) store.put(new Uint8Array(t.bytes), 'ripple:torrent:' + t.infoHash)
      tx.oncomplete = () => { open.result.close(); resolve() }
      tx.onerror = () => reject(tx.error)
    }
  })
  const code = `const plant = async (files) => {
    const root = await navigator.storage.getDirectory()
    for (const { path, size } of files) {
      const parts = path.split('/').filter(Boolean)
      const name = parts.pop()
      let dir = root
      for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true })
      const handle = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle()
      handle.write(new Uint8Array(1), { at: size - 1 })
      handle.flush()
      handle.close()
    }
  }
  self.onmessage = ({ data: { files } }) => plant(files).then(() => postMessage('planted'), (error) => postMessage(String(error)))`
  const files = [
    ...earlier.flatMap((e) => e.kind === 'cache'
      ? Array.from({ length: e.t.size / CHUNK }, (_, k) => ({ path: `${pathOf(e)}/${CHUNK}/0-${k}`, size: CHUNK }))
      : [{ path: `${pathOf(e)}/${e.t.name}`, size: e.t.size }]),
    ...chunks.flatMap((count, i) => Array.from({ length: count }, (_, k) => ({ path: `/cache/${opened.infoHash}/${CHUNK}/${i}-${k}`, size: CHUNK }))),
  ]
  const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'application/javascript' })))
  const answer = await new Promise<string>((resolve) => { worker.onmessage = ({ data }) => resolve(data); worker.postMessage({ files }) })
  worker.terminate()
  if (answer !== 'planted') throw new Error(`the films were not planted: ${answer}`)
}, { earlier, opened, chunks, CHUNK })

// in the player's frame only: what the engine says about the room and the torrents, as it says it
const spy = () => {
  if (window === window.top) return
  const rig = { full: [] as boolean[], windowed: {} as Record<string, boolean>, running: {} as Record<string, boolean> }
  ;(window as any).__room = rig
  const Native = window.Worker
  const Spied = function (url: string | URL, options?: WorkerOptions) {
    const worker = new Native(url, options)
    worker.addEventListener('message', ({ data }) => {
      if (data?.type === 'storage-full') rig.full.push(data.full)
      if (data?.type !== 'state') return
      for (const t of data.torrents ?? []) {
        const hash = /btih:([0-9a-f]{40})/i.exec(t.magnet)?.[1]?.toLowerCase()
        if (!hash) continue
        rig.windowed[hash] = t.windowed
        rig.running[hash] = t.status?.state === 3 && !t.status.paused && !t.status.error
      }
    })
    return worker
  } as unknown as typeof Worker
  Spied.prototype = Native.prototype
  window.Worker = Spied
}

/** Open `opened` in a frame of this origin, as stub's plugin frames ripple, and follow it. */
const open = async (page: Page, seeded: Seed) => {
  await page.addInitScript(spy)
  await page.goto('/legal')
  await seed(page, seeded)
  const src = `/watch?magnet=${Buffer.from(seeded.opened.magnet).toString('base64')}&fileIndex=${seeded.fileIndex ?? 0}`
  await page.evaluate((src) => {
    const frame = Object.assign(document.createElement('iframe'), { id: 'ripple', src, allow: 'autoplay' })
    Object.assign(frame.style, { position: 'fixed', inset: '0', width: '100vw', height: '100vh', border: 'none' })
    document.body.append(frame)
  }, src)
  const lines: string[] = []
  const look = async () => {
    const seen = await page.evaluate(async ({ earlier, opened, CHUNK }) => {
      const frame = (document.getElementById('ripple') as HTMLIFrameElement | null)?.contentWindow as any
      const root = await navigator.storage.getDirectory()
      const dirOf = async (path: string) => {
        let dir: FileSystemDirectoryHandle | null = root
        for (const part of path.split('/').filter(Boolean)) dir = dir ? await dir.getDirectoryHandle(part).catch(() => null) : null
        return dir
      }
      const kept: Record<string, boolean> = {}
      for (const hash of earlier) kept[hash] = !!await dirOf('/cache/' + hash) || !!await dirOf('/dl/' + hash)
      // the opened torrent's chunk files, named <file index>-<chunk>
      const chunks: string[] = []
      const chunkDir = await dirOf(`/cache/${opened}/${CHUNK}`)
      if (chunkDir) for await (const name of (chunkDir as unknown as { keys: () => AsyncIterable<string> }).keys()) chunks.push(name)
      const { usage = 0, quota = 0 } = await navigator.storage.estimate()
      const elements: Element[] = [...frame?.document?.querySelectorAll('*') ?? []]
      return {
        line: frame?.document?.querySelector('.loading-information')?.textContent ?? null,
        kept,
        chunks,
        free: quota - usage,
        full: [...frame?.__room?.full ?? []] as boolean[],
        windowed: frame?.__room?.windowed?.[opened] as boolean | undefined,
        running: frame?.__room?.running?.[opened] as boolean | undefined,
        // the player's spinner is the only thing there that turns for good
        spinning: elements.some((el) => frame.getComputedStyle(el, '::after').animationIterationCount === 'infinite'),
      }
    }, { earlier: seeded.earlier.map((e) => e.t.infoHash), opened: seeded.opened.infoHash, CHUNK })
    if (seen.line) lines.push(seen.line)
    return seen
  }
  return { look, lines }
}

const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) })

test.describe('a room Firefox holds fixed', () => {
  test.skip(({ browserName }) => browserName !== 'firefox', 'only a fixed ceiling can be held full; Chromium\'s floats')

  test('gives the film watched before up for the episode opened after it, and never calls the episode too big', async ({ page }) => {
    test.setTimeout(120_000)
    const { look, lines } = await open(page, { earlier: [{ t: FILM, kind: 'cache' }], opened: BATCH, fileIndex: 3 })
    // the film's grace is 15 s from when it was last used
    await expect.poll(async () => { const seen = await look(); return !seen.kept[FILM.infoHash] && seen.running && seen.free > 229.5 * MiB }, { timeout: 75_000, intervals: [1_000] }).toBe(true)
    await page.waitForTimeout(2_000)
    const last = await look()
    await shot(page, 'episode')
    expect(lines.filter((line) => STORAGE_LINE.test(line)), 'the episode was called too big').toEqual([])
    expect(last.full.filter(Boolean)).toEqual([])
    expect(last.windowed).toBe(false)
    // no byte ever arrives, so the player is still loading: what makes the spinner check below able to fail
    expect(last.spinning, 'the spinner check cannot see a spinner').toBe(true)
  })

  // the film before it would give room for a window, and giving it up cannot make the release fit whole
  test('neither windows a release bigger than the room nor calls it too big before a write of it is refused', async ({ page }) => {
    test.setTimeout(120_000)
    const { look, lines } = await open(page, { earlier: [{ t: FILM, kind: 'cache' }], opened: BIG })
    await expect.poll(async () => (await look()).running, { timeout: 30_000 }).toBe(true)
    // past the film's grace, when a window would have given it up
    await page.waitForTimeout(20_000)
    const seen = await look()
    await shot(page, 'no-window')
    expect(seen.windowed).toBe(false)
    expect(seen.kept[FILM.infoHash], 'the film was given up for a window nothing asked for').toBe(true)
    expect(lines.filter((line) => STORAGE_LINE.test(line) || line.includes(WINDOW_NOTE))).toEqual([])
    expect(seen.full.filter(Boolean)).toEqual([])
    // THE CONTROL: no byte arrives, so the player is still loading, which the spinner check can see
    expect(seen.spinning, 'the spinner check cannot see a spinner').toBe(true)
  })

  // Stub opens the next episode in place, so the one before stays in the same watched torrent, which is no cold cache.
  // It is given up for the next one once a write of that one is refused, which takes a byte to arrive.
  test('keeps the episode watched before beside the next one of the same batch until a write is refused, and never calls it too big', async ({ page }) => {
    test.setTimeout(180_000)
    const { look, lines } = await open(page, { earlier: [], opened: PAIR, fileIndex: 1, chunks: [22, 9] })
    const chunksOf = (seen: { chunks: string[] }, fileIndex: number) => seen.chunks.filter((name) => name.startsWith(`${fileIndex}-`)).length
    // nothing is given up before a refusal, so the engine checks both planted episodes first: over 30 s in Firefox 151
    await expect.poll(async () => (await look()).running, { timeout: 120_000, intervals: [1_000] }).toBe(true)
    // the 10 s pass, twice
    await page.waitForTimeout(22_000)
    const last = await look()
    await shot(page, 'next-episode')
    expect(chunksOf(last, 0), 'THE CONTROL: the planted chunks are seen').toBe(22)
    expect(chunksOf(last, 1), 'the next episode lost what it held').toBe(9)
    expect(lines.filter((line) => STORAGE_LINE.test(line)), 'the next episode was called too big').toEqual([])
    expect(last.full.filter(Boolean)).toEqual([])
  })

  // A room held by the person's own download, with too little cache beside it for a window, so giving the cache up
  // cannot make the release play. The line that says so waits for the first refused write, and gives nothing up.
  test('says nothing about the room before a write is refused, and gives nothing up', async ({ page }) => {
    test.setTimeout(120_000)
    const { look, lines } = await open(page, { earlier: [{ t: OWN, kind: 'library' }, { t: CACHED, kind: 'cache' }], opened: BIG })
    await expect.poll(async () => (await look()).running, { timeout: 30_000 }).toBe(true)
    // past the cached film's grace, when it would have gone if giving it up could help
    await page.waitForTimeout(20_000)
    await shot(page, 'nothing-to-give')
    const seen = await look()
    expect(seen.kept[OWN.infoHash], 'the person\'s own download was given up').toBe(true)
    expect(seen.kept[CACHED.infoHash], 'the cache was given up for nothing').toBe(true)
    expect(seen.windowed).toBe(false)
    expect(lines.filter((line) => STORAGE_LINE.test(line))).toEqual([])
    expect(seen.full.filter(Boolean)).toEqual([])
    expect(seen.spinning, 'THE CONTROL: the player is still loading').toBe(true)
  })
})

test.describe('a room Chromium floats', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'the control for the fixed room above')

  test('plays the release whole, never windowed and never too big', async ({ page }) => {
    test.setTimeout(90_000)
    // a test browser's room depends on the machine: 10 GiB on a desktop, while on GitHub's runner the 3 GiB release came
    // out too big, which is right for a smaller room; so the control plays a release a quarter of the room it reports
    await page.goto('/legal')
    const { usage = 0, quota = 0 } = await page.evaluate(() => navigator.storage.estimate())
    const fits = Math.min(BIG.size, Math.floor((quota - usage) / 4 / (16 * MiB)) * 16 * MiB)
    test.skip(fits < 256 * MiB, `Chromium's room here is ${Math.round(quota / MiB)} MiB, too small for the control`)
    const release = fits === BIG.size ? BIG : torrent('Floating', [fits], 16 * MiB)
    // a private window of Chromium 159 says 10 GiB and refuses a write past about a sixteenth of the machine's memory
    const { look, lines } = await open(page, { earlier: [{ t: SMALL, kind: 'cache' }], opened: release })
    await expect.poll(async () => (await look()).running, { timeout: 30_000 }).toBe(true)
    // past the film's grace, when a fixed room would have planned a window
    await page.waitForTimeout(20_000)
    const seen = await look()
    await shot(page, 'floating')
    expect(seen.windowed).toBe(false)
    expect(lines.filter((line) => STORAGE_LINE.test(line))).toEqual([])
    expect(seen.full.filter(Boolean)).toEqual([])
  })
})
