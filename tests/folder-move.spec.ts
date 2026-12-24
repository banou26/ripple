/*
 * A torrent added from a .torrent file and moved into the person's folder, against the real engine and the built page.
 *
 * The move adds the torrent again at the folder. A .torrent add's stored magnet is its bare hash, so a re-add from it
 * has no file list until a peer sends one, and with no peer the row read "Fetching metadata…" at 0% until a reload.
 * Here the files are placed in browser storage before the add, so the torrent finishes with no peer and moves on its
 * own, and nothing but its kept .torrent can give the folder copy its file list. The folder copy then checks its files,
 * which downloads nothing, so its row shows no speed meanwhile. No transfer, so this is headless.
 */
import type { BrowserContext, Page } from '@playwright/test'

import { createHash } from 'node:crypto'

import { expect, test } from './offline'

test.skip(({ browserName }) => browserName === 'webkit', 'WebKit has no showDirectoryPicker and throws DataCloneError storing FileSystemDirectoryHandle in IndexedDB (measured WebKit 26.5)')

const PIECE = 16_384

const bencode = (value: unknown): Buffer => {
  if (typeof value === 'number') return Buffer.from(`i${value}e`)
  if (typeof value === 'string' || Buffer.isBuffer(value)) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value)
    return Buffer.concat([Buffer.from(`${bytes.length}:`), bytes])
  }
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(bencode), Buffer.from('e')])
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return Buffer.concat([Buffer.from('d'), ...keys.flatMap((key) => [bencode(key), bencode(record[key])]), Buffer.from('e')])
}

const NAME = 'Whole'
const FILES = [{ path: 'x.bin', size: 50_000, fill: 0x44 }, { path: 'y.bin', size: 30_000, fill: 0x55 }]

const all = Buffer.concat(FILES.map((f) => Buffer.alloc(f.size, f.fill)))
const pieces: Buffer[] = []
for (let at = 0; at < all.length; at += PIECE) pieces.push(createHash('sha1').update(all.subarray(at, at + PIECE)).digest())
const info = { name: NAME, 'piece length': PIECE, pieces: Buffer.concat(pieces), files: FILES.map((f) => ({ length: f.size, path: [f.path] })) }
const TORRENT = bencode({ info })
const INFO_HASH = createHash('sha1').update(bencode(info)).digest('hex')

type Report = { at: number, progress: number, state: number | null, paused: boolean, totalDone: number, files: number }
type Placed = { path: string, size: number, fill: number }

/** Every engine report of the torrent once it is at the folder, from the first. */
const watchMove = async (page: Page, infoHash: string) => {
  await page.addInitScript((moved) => {
    const w = window as any
    w.__moved = []
    const Original = window.Worker
    window.Worker = class extends Original {
      constructor (url: string | URL, options?: WorkerOptions) {
        super(url, options)
        this.addEventListener('message', (event: MessageEvent) => {
          if (event.data?.type !== 'state') return
          const t = (event.data.torrents ?? []).find((row: any) => row.status?.savePath === moved)
          if (t) w.__moved.push({ at: performance.now(), progress: t.status.progress, state: t.status.state, paused: t.status.paused, totalDone: t.status.totalDone, files: (t.files?.files ?? []).length })
        })
      }
    }
  }, `/native/${infoHash}`)
  return () => page.evaluate(() => (window as any).__moved as Report[])
}

/** A picker that gives a folder, which Firefox and WebKit have none of, so their settings page offers no folder at all. */
const givePicker = (page: Page) => page.addInitScript(() => {
  Object.assign(window, { showDirectoryPicker: async () => (await navigator.storage.getDirectory()).getDirectoryHandle('picked', { create: true }) })
})

/**
 * Opens the page at `opened` with a folder the picker gives, chooses it, and goes to the library. With `ask`, an add
 * asks where its files go.
 */
const chooseFolder = async (page: Page, ask = true, opened: '/' | '/settings' = '/') => {
  await givePicker(page)
  await page.addInitScript(() => { try { localStorage.setItem('ripple:demo-seeded', '1') } catch { /* private mode */ } })
  await page.goto(opened)
  if (opened === '/') await page.getByRole('link', { name: 'Settings', exact: true }).click({ timeout: 30_000 })
  await page.getByRole('button', { name: 'Choose folder', exact: true }).click({ timeout: 10_000 })
  await page.getByRole('button', { name: 'picked', exact: true }).waitFor({ timeout: 10_000 })
  if (ask) {
    await page.getByRole('button', { name: 'Start straight away', exact: true }).click({ timeout: 10_000 })
    await page.getByRole('button', { name: 'Ask what to download', exact: true }).waitFor({ timeout: 10_000 })
  }
  await page.locator('header a.back').click()
}

// a .torrent add saves under `/dl/<infoHash>`, so this is where the engine's first check finds them
const place = (page: Page, infoHash: string, name: string, files: Placed[]) => page.evaluate(async ({ infoHash, name, files }) => {
  const dl = await (await navigator.storage.getDirectory()).getDirectoryHandle('dl', { create: true })
  const dir = await (await dl.getDirectoryHandle(infoHash, { create: true })).getDirectoryHandle(name, { create: true })
  for (const { path, size, fill } of files) {
    const writable = await (await dir.getFileHandle(path, { create: true })).createWritable()
    const chunk = new Uint8Array(Math.min(size, 16 * 1024 * 1024)).fill(fill)
    for (let at = 0; at < size; at += chunk.length) await writable.write(at + chunk.length > size ? chunk.subarray(0, size - at) : chunk)
    await writable.close()
  }
}, { infoHash, name, files })

const addToFolder = async (page: Page, name: string, torrent: Buffer) => {
  await page.locator('input[type=file][accept*=".torrent"]').setInputFiles({ name: `${name}.torrent`, mimeType: 'application/x-bittorrent', buffer: torrent })
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Add torrent' }).waitFor({ timeout: 20_000 })
  await dialog.locator('label.check', { hasText: 'picked' }).locator('input').check()
  await dialog.getByRole('button', { name: 'Add torrent' }).click()
  await dialog.waitFor({ state: 'detached', timeout: 10_000 })
}

const addInBrowserStorage = async (page: Page, name = NAME, torrent = TORRENT) => {
  await page.locator('input[type=file][accept*=".torrent"]').setInputFiles({ name: `${name}.torrent`, mimeType: 'application/x-bittorrent', buffer: torrent })
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Add torrent' }).waitFor({ timeout: 20_000 })
  await dialog.locator('label.check', { hasText: 'Browser storage' }).locator('input').check()
  await dialog.getByRole('button', { name: 'Add torrent' }).click()
  await dialog.waitFor({ state: 'detached', timeout: 10_000 })
}

/** Chooses where the torrent's files go, from its options. */
const pick = async (page: Page, place: 'Move to picked' | 'Keep in browser storage') => {
  await page.getByRole('button', { name: `Options for ${NAME}`, exact: true }).first().click()
  const dialog = page.getByRole('dialog').last()
  await dialog.getByRole('radio', { name: place }).click({ timeout: 10_000 })
  await dialog.getByRole('button', { name: 'Done', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

/** The torrent's row once it shows the engine's report of it finished, which a pick in that tab is decided from. */
const finishedRow = (page: Page) => expect(page.locator('.torrent .badge.seeding, .torrent .badge.completed').first()).toBeVisible({ timeout: 30_000 })

/** A directory where a move writes the torrent's first file, which refuses that write until it is taken away. */
const refuse = (page: Page, on: boolean) => page.evaluate(async ({ name, path, on }) => {
  const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('picked')).getDirectoryHandle(name, { create: true })
  if (on) await dir.getDirectoryHandle(path, { create: true })
  else await dir.removeEntry(path, { recursive: true })
}, { name: NAME, path: FILES[0]!.path, on })

/** Every message the toast shows from now on, in order, since the next one replaces it. */
const watchToasts = async (page: Page) => {
  await page.evaluate(() => {
    const shown: string[] = []
    Object.assign(window, { __toasts: shown })
    new MutationObserver(() => {
      const text = document.querySelector('.toast')?.textContent
      if (text && text !== shown.at(-1)) shown.push(text)
    }).observe(document.body, { childList: true, subtree: true, characterData: true })
  })
  return () => page.evaluate(() => (window as unknown as { __toasts: string[] }).__toasts)
}

/** The save paths the engine reports for the torrent, each time it changes. */
const watchPaths = async (page: Page, infoHash: string) => {
  await page.addInitScript((infoHash) => {
    const w = window as any
    w.__paths = []
    const Original = window.Worker
    window.Worker = class extends Original {
      constructor (url: string | URL, options?: WorkerOptions) {
        super(url, options)
        this.addEventListener('message', (event: MessageEvent) => {
          if (event.data?.type !== 'state') return
          const path = (event.data.torrents ?? []).find((row: any) => row.status?.savePath?.endsWith(infoHash))?.status.savePath
          // a .torrent add starts in its own directory in browser storage, which is no move
          if (!w.__paths.length && path?.startsWith('/dl/')) return
          if (path && path !== w.__paths.at(-1)) w.__paths.push(path)
        })
      }
    }
  }, infoHash)
  return () => page.evaluate(() => (window as any).__paths as string[])
}

/** The progress the engine reports for the torrent, wherever it is, each time it changes. */
const watchProgress = async (page: Page, infoHash: string) => {
  await page.addInitScript((infoHash) => {
    const w = window as any
    w.__progress = []
    const Original = window.Worker
    window.Worker = class extends Original {
      constructor (url: string | URL, options?: WorkerOptions) {
        super(url, options)
        this.addEventListener('message', (event: MessageEvent) => {
          if (event.data?.type !== 'state') return
          const progress = (event.data.torrents ?? []).find((row: any) => row.magnet?.toLowerCase().includes(infoHash))?.status?.progress
          if (progress !== undefined && progress !== w.__progress.at(-1)) w.__progress.push(progress)
        })
      }
    }
  }, infoHash)
  return () => page.evaluate(() => (window as any).__progress as number[])
}

/**
 * In every tab, each move its engine is asked for and each write of the torrent's files. A tab that borrows the engine
 * sends its commands through the tab running it, so a move asked for anywhere reaches that tab's worker.
 */
const watchMoves = (context: BrowserContext) => context.addInitScript((names) => {
  const w = window as unknown as { __relocates: string[], __writes: number }
  w.__relocates = []
  w.__writes = 0
  // oxlint-disable-next-line typescript/unbound-method
  Worker.prototype.postMessage = new Proxy(Worker.prototype.postMessage, {
    apply: (post, worker, args) => {
      if (args[0]?.type === 'relocate') w.__relocates.push(args[0].to)
      return Reflect.apply(post, worker, args)
    },
  })
  // oxlint-disable-next-line typescript/unbound-method
  FileSystemFileHandle.prototype.createWritable = new Proxy(FileSystemFileHandle.prototype.createWritable, {
    apply: (create, handle: FileSystemFileHandle, args) => {
      if (names.includes(handle.name)) w.__writes++
      return Reflect.apply(create, handle, args)
    },
  })
}, FILES.map((f) => f.path))

/** In every tab, each engine it starts, once that engine says it is ready. */
const watchEngines = (context: BrowserContext) => context.addInitScript(() => {
  const w = window as unknown as { __engines: Worker[] }
  w.__engines = []
  const Original = window.Worker
  window.Worker = class extends Original {
    constructor (url: string | URL, options?: WorkerOptions) {
      super(url, options)
      this.addEventListener('message', (event: MessageEvent) => { if (event.data?.type === 'ready') w.__engines.push(this) })
    }
  }
})

const enginesIn = (page: Page) => page.evaluate(() => (window as unknown as { __engines: Worker[] }).__engines.length)

/**
 * The bytes the newest engine of the tab reads from the start of the torrent's first file, once it reports the torrent
 * whole in the folder, or why it could not. A read skips the engine's queue of commands, so it waits for a flush sent
 * through that queue, which runs every command the page sent before it, the folder's offer among them.
 */
const readInFolder = (page: Page) => page.evaluate(async (savePath) => {
  const engine = (window as unknown as { __engines: Worker[] }).__engines.at(-1)!
  const heard = <T>(pick: (data: any) => T | undefined) => new Promise<T>((resolve) => {
    const listen = (event: MessageEvent) => {
      const found = pick(event.data)
      if (found === undefined) return
      engine.removeEventListener('message', listen)
      resolve(found)
    }
    engine.addEventListener('message', listen)
  })
  const handle = await heard<number>((data) => (data?.type === 'state'
    ? data.torrents?.find((t: any) => t.status?.savePath === savePath && t.status.progress >= 1)?.handle
    : undefined))
  // ids the page never gives, so its own reads and asks are not answered by these
  const flushed = heard((data) => (data?.type === 'answer' && data.id === -1 ? true : undefined))
  engine.postMessage({ type: 'flush-resume', id: -1 })
  await flushed
  const read = heard<{ type: string, data?: Uint8Array, error?: string }>((data) => (data?.id === -2 && /^read-/.test(data.type) ? data : undefined))
  engine.postMessage({ type: 'read', id: -2, handle, fileIndex: 0, offset: 0, len: 1_000, prioritize: false })
  const answer = await Promise.race([read, new Promise<{ type: string }>((resolve) => setTimeout(() => resolve({ type: 'none' }), 30_000))])
  return answer.type === 'read-result' ? [...new Set((answer as { data: Uint8Array }).data)] : `${answer.type}: ${(answer as { error?: string }).error ?? ''}`
}, `/native/${INFO_HASH}`)

const movesIn = (page: Page) => page.evaluate(() => (window as unknown as { __relocates: string[] }).__relocates)
const writesIn = (page: Page) => page.evaluate(() => (window as unknown as { __writes: number }).__writes)
const failed = (shown: string[]) => shown.filter((text) => text.includes('failed'))

/** A second tab on the library, once its toasts are watched. It borrows the engine of the tab opened first. */
const openSecondTab = async (context: BrowserContext) => {
  const other = await context.newPage()
  await other.goto('/')
  await other.locator('input[type=file][accept*=".torrent"]').waitFor({ state: 'attached', timeout: 30_000 })
  return { other, toasts: await watchToasts(other) }
}

test('a .torrent add moved into the folder keeps its file list and its progress', async ({ page, context }) => {
  test.setTimeout(180_000)
  await watchMoves(context)
  const reports = await watchMove(page, INFO_HASH)
  await chooseFolder(page)
  const toasts = await watchToasts(page)
  await place(page, INFO_HASH, NAME, FILES)
  const placed = await writesIn(page)
  await addToFolder(page, NAME, TORRENT)

  // THE CONTROL: it reached the folder, so the move ran
  await expect.poll(async () => (await reports()).length, { timeout: 90_000, message: 'the torrent never moved into the folder' }).toBeGreaterThan(0)
  await expect.poll(async () => ((await reports()).at(-1)?.progress ?? 0) >= 1, { timeout: 30_000, message: 'the moved torrent lost its progress' }).toBe(true)
  const seen = await reports()
  // libtorrent's 2 is downloading metadata
  expect(seen.filter((r) => r.state === 2), 'the moved torrent waited for its metadata').toEqual([])
  expect(seen.at(-1)?.files).toBe(FILES.length)
  await expect(page.locator('strong', { hasText: /^Whole$/ }).first()).toBeVisible()
  await expect(page.getByText('Fetching metadata…')).toHaveCount(0)
  // its saved state, which a reload restores it from
  const saved = () => page.evaluate((key) => new Promise<boolean>((resolve) => {
    const open = indexedDB.open('keyval-store')
    open.onsuccess = () => {
      const read = open.result.transaction('keyval', 'readonly').objectStore('keyval').get(key)
      read.onsuccess = () => resolve(!!read.result?.byteLength)
      read.onerror = () => resolve(false)
    }
    open.onerror = () => resolve(false)
  }), `ripple:resume:${INFO_HASH}`)
  await expect.poll(saved, { timeout: 15_000, message: 'the moved torrent saved no state' }).toBe(true)
  expect(await toasts(), 'the toast watcher saw nothing').toContain(`${NAME} added`)
  expect((await toasts()).filter((text) => text.startsWith('Moving')), 'a move that worked said it failed').toEqual([])
  // the move copies each file once, and the copy into the folder of every finished torrent leaves a moving one alone
  expect(await writesIn(page) - placed, 'a file was copied into the folder twice').toBe(FILES.length)
})

/*
 * A magnet add whose metadata landed keeps no .torrent of its own, only its saved state, which the move deletes. The
 * state is made here the way the engine makes it, by a .torrent add in browser storage; the kept file is then dropped
 * and the entry given a magnet, which is what a magnet add looks like once its metadata is in. The reload restores it
 * from that state and the move follows.
 */
test('a magnet add whose metadata landed, moved into the folder, keeps its file list without a peer', async ({ page }) => {
  test.setTimeout(240_000)
  const reports = await watchMove(page, INFO_HASH)
  const stored = (key: string) => page.evaluate((key) => new Promise<number[] | null>((resolve) => {
    const open = indexedDB.open('keyval-store')
    open.onsuccess = () => {
      const read = open.result.transaction('keyval', 'readonly').objectStore('keyval').get(key)
      read.onsuccess = () => resolve(read.result?.byteLength ? [...new Uint8Array(read.result)] : null)
      read.onerror = () => resolve(null)
    }
    open.onerror = () => resolve(null)
  }), key)
  await chooseFolder(page)
  await place(page, INFO_HASH, NAME, FILES)

  await addInBrowserStorage(page)

  // THE CONTROL: the saved state carries the metadata, which is all a magnet add has once it landed
  const carriesInfo = async () => {
    const bytes = await stored(`ripple:resume:${INFO_HASH}`)
    return !!bytes && Buffer.from(bytes).includes('4:info')
  }
  await expect.poll(carriesInfo, { timeout: 60_000, message: 'the torrent saved no state with its metadata' }).toBe(true)

  await page.evaluate(({ hash, magnet }) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('keyval-store')
    open.onsuccess = () => {
      const tx = open.result.transaction('keyval', 'readwrite')
      const store = tx.objectStore('keyval')
      store.delete(`ripple:torrent:${hash}`)
      const list = store.get('ripple:torrents')
      list.onsuccess = () => store.put(list.result.map((e: any) => (e.infoHash === hash ? { ...e, magnet, saveTo: 'folder' } : e)), 'ripple:torrents')
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    }
    open.onerror = () => reject(open.error)
  }), { hash: INFO_HASH, magnet: `magnet:?xt=urn:btih:${INFO_HASH}&dn=${NAME}` })
  expect(await stored(`ripple:torrent:${INFO_HASH}`), 'the .torrent add\'s own file is still kept').toBeNull()
  await page.reload()

  await expect.poll(async () => (await reports()).length, { timeout: 90_000, message: 'the torrent never moved into the folder' }).toBeGreaterThan(0)
  await expect.poll(async () => ((await reports()).at(-1)?.progress ?? 0) >= 1, { timeout: 30_000, message: 'the moved torrent lost its progress' }).toBe(true)
  const seen = await reports()
  expect(seen.filter((r) => r.state === 2), 'the moved torrent waited for its metadata').toEqual([])
  expect(seen.at(-1)?.files).toBe(FILES.length)
  await expect(page.getByText('Fetching metadata…')).toHaveCount(0)
})

test('a torrent checking its files at the folder shows no download speed', async ({ page }) => {
  test.setTimeout(180_000)
  const BIG = 'Large'
  /*
   * A speed is read from engine reports a second apart, which come every 500 ms. Measured 2026-11-28 on Chromium 149
   * (64 KiB pieces took 1,498 ms on 608 MiB, leaving too little margin on smaller CI origins), 16 KiB pieces keep a
   * multi-second check even around 256 to 320 MiB while keeping the .torrent under ~700 KiB.
   */
  const BIG_PIECE = 16 * 1024
  await page.goto('/')
  /*
   * The file sits in browser storage and is copied into the picked folder, which is browser storage here too, so it
   * needs twice its size plus engine headroom. Chromium 149 reports a privacy-bucketed estimate().quota (4 to 5 GiB
   * in incognito) above its actual OPFS write cap (1,232 to 1,600 MiB on 24 GiB macOS, under 1 GiB on 16 GiB CI
   * runners), and hitting the cap mid-stream on Linux can surface as either QuotaExceededError or AbortError ("Failed
   * to write data to data pipe") when the browser closes the Mojo pipe before the error reply lands; measure what a
   * write actually accepts (up to 1,280 MiB, enough for a 512 MiB file) and take 40% of it (80% across both copies).
   */
  const taken = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory()
    const name = 'probe-room.bin'
    const chunk = new Uint8Array(4 * 1024 * 1024)
    const limit = 1280 * 1024 * 1024
    const writable = await (await root.getFileHandle(name, { create: true })).createWritable()
    let at = 0
    try {
      for (; at < limit; at += chunk.length) await writable.write(chunk)
    } catch (error) {
      const dom = error as DOMException
      const quotaStop = dom.name === 'QuotaExceededError' || (dom.name === 'AbortError' && at > 0 && /data pipe/i.test(dom.message))
      if (!quotaStop) throw error
    } finally {
      await writable.abort().catch(() => {})
      await root.removeEntry(name).catch(() => {})
    }
    return at
  })
  const size = Math.min(512 * 1024 * 1024, Math.floor((taken * 0.4) / BIG_PIECE) * BIG_PIECE)
  test.skip(size < 256 * 1024 * 1024, `browser storage took ${taken} bytes (room for ${size} per copy), too few for a check long enough to read a speed`)
  const file = { path: 'large.bin', size, fill: 0x61 }
  // every piece holds the same bytes, so one hash stands for all of them
  const piece = createHash('sha1').update(Buffer.alloc(BIG_PIECE, file.fill)).digest()
  const pieces = Buffer.alloc((file.size / BIG_PIECE) * piece.length)
  for (let at = 0; at < pieces.length; at += piece.length) piece.copy(pieces, at)
  const bigInfo = { name: BIG, 'piece length': BIG_PIECE, pieces, files: [{ length: file.size, path: [file.path] }] }
  const bigHash = createHash('sha1').update(bencode(bigInfo)).digest('hex')
  const reports = await watchMove(page, bigHash)
  await chooseFolder(page)
  await place(page, bigHash, BIG, [file])
  await page.evaluate((name) => {
    const readings: { badge: string, down: string }[] = []
    Object.assign(window, { __readings: readings })
    window.setInterval(() => {
      const row = [...document.querySelectorAll('.torrent')].find((el) => el.querySelector('.title strong')?.textContent === name)
      if (row) readings.push({ badge: row.querySelector('.badge')?.textContent ?? '', down: row.querySelector('.meta .rate')?.textContent ?? '' })
    }, 100)
  }, BIG)
  await addToFolder(page, BIG, bencode({ info: bigInfo }))

  await expect.poll(async () => ((await reports()).at(-1)?.progress ?? 0) >= 1, { timeout: 120_000, message: 'the moved torrent never finished its check' }).toBe(true)
  // THE CONTROL: the check reported a growing total for long enough that a speed could be read from it
  const checks = (await reports()).filter((r) => r.state === 1 && !r.paused)
  expect(checks.length, 'the moved torrent never reported a check').toBeGreaterThan(0)
  expect(checks.at(-1)!.at - checks[0]!.at, 'the check ended before a speed could be read').toBeGreaterThan(1_400)
  expect(checks.at(-1)!.totalDone).toBeGreaterThan(checks[0]!.totalDone)

  const shows = (text: string) => Number(/[\d.,]+/.exec(text)?.[0]?.replaceAll(',', '') ?? 0) > 0
  const readings = await page.evaluate(() => (window as unknown as { __readings: { badge: string, down: string }[] }).__readings)
  expect(readings.filter((r) => r.badge === 'Checking').length, 'the row never read Checking').toBeGreaterThan(0)
  expect(readings.filter((r) => r.badge === 'Checking' && shows(r.down)).map((r) => r.down), 'the row showed a speed while checking').toEqual([])
  // nothing downloaded since the page opened, so the strip's highest download is none
  expect(shows((await page.locator('.stats .stat.rate strong').nth(2).textContent()) ?? ''), 'the peak counted the check as a download').toBe(false)
})

test('a move into a folder that refuses the write says it failed, waits, and moves once the folder takes it', async ({ page }) => {
  test.setTimeout(180_000)
  // every move runs as page work, and nothing else here starts page work once the add is made; a copy takes its own lock
  await page.addInitScript(() => {
    const w = window as unknown as { __locks: [string, number][] }
    w.__locks = []
    // oxlint-disable-next-line typescript/unbound-method
    LockManager.prototype.request = new Proxy(LockManager.prototype.request, {
      apply: (request, locks, args) => {
        w.__locks.push([args[0], Date.now()])
        return Reflect.apply(request, locks, args)
      },
    })
  })
  const locked = async (name: RegExp) => (await page.evaluate(() => (window as unknown as { __locks: [string, number][] }).__locks))
    .filter(([lock]) => name.test(lock)).map(([, at]) => at)
  const work = () => locked(/^ripple:page-work$/)
  const copies = () => locked(/^ripple:folder-sync:/)
  const paths = await watchPaths(page, INFO_HASH)
  await chooseFolder(page)
  const toasts = await watchToasts(page)
  await place(page, INFO_HASH, NAME, FILES)
  await refuse(page, true)
  await addToFolder(page, NAME, TORRENT)

  await expect.poll(toasts, { timeout: 60_000, message: 'the refused move never said it failed' }).toContain(`Moving ${NAME} failed`)
  const failedBy = await page.evaluate(() => Date.now())
  expect(await paths(), 'the torrent moved into a folder that refused the write').toEqual([])
  await refuse(page, false)
  // the page's clock alone, which the wait below is read from too
  await page.clock.install()
  await page.clock.fastForward(27_000)
  await expect.poll(paths, { timeout: 60_000, message: 'the move never ran again once the folder took the write' }).toEqual([`/native/${INFO_HASH}`])
  const tried = (await work()).filter((at) => at <= failedBy).at(-1)!
  const again = (await work()).find((at) => at > failedBy)!
  // the wait is 30 s from the failure, which comes after the move started
  expect(again - tried, 'a refused move was tried again before its wait').toBeGreaterThan(29_000)
  // THE CONTROL: moved back into browser storage, the torrent is copied into the folder, which takes the copy's lock
  await pick(page, 'Keep in browser storage')
  await expect.poll(async () => (await copies()).length, { timeout: 60_000, message: 'the copy into the folder never ran' }).toBeGreaterThan(0)
  // it writes the same files as the move, so it waits with the move rather than writing beside its next try
  expect((await copies()).filter((at) => at < again), 'the copy into the folder ran while a failed move waited').toEqual([])
})

test('a move a folder refused is made at once into another folder chosen during its wait', async ({ page }) => {
  test.setTimeout(180_000)
  const paths = await watchPaths(page, INFO_HASH)
  await chooseFolder(page)
  const toasts = await watchToasts(page)
  await place(page, INFO_HASH, NAME, FILES)
  await refuse(page, true)
  await addToFolder(page, NAME, TORRENT)
  // THE CONTROL: the move was tried, and the folder refused it
  await expect.poll(toasts, { timeout: 60_000, message: 'the refused move never said it failed' }).toContain(`Moving ${NAME} failed`)
  const failedAt = Date.now()

  await page.evaluate(() => Object.assign(window, { showDirectoryPicker: async () => (await navigator.storage.getDirectory()).getDirectoryHandle('another', { create: true }) }))
  await page.getByRole('link', { name: 'Settings', exact: true }).click({ timeout: 30_000 })
  await page.getByRole('button', { name: 'picked', exact: true }).click({ timeout: 10_000 })
  await page.getByRole('button', { name: 'another', exact: true }).waitFor({ timeout: 10_000 })

  // the folder that refused still does, so a move that lands went into the other one
  await expect.poll(paths, { timeout: 60_000, message: 'the torrent never moved into the other folder' }).toEqual([`/native/${INFO_HASH}`])
  // the wait is 30 s from the failure
  expect(Date.now() - failedAt, 'the move into the other folder waited out the refused one\'s wait').toBeLessThan(20_000)
})

test('a torrent finishing while the tab running the engine shows Settings moves into the folder', async ({ page, context }) => {
  test.setTimeout(180_000)
  const paths = await watchPaths(page, INFO_HASH)
  const progress = await watchProgress(page, INFO_HASH)
  await chooseFolder(page)
  await page.getByRole('link', { name: 'Settings', exact: true }).click({ timeout: 30_000 })
  const other = await context.newPage()
  await other.goto('/')
  await place(other, INFO_HASH, NAME, FILES)
  await addToFolder(other, NAME, TORRENT)

  // THE CONTROL: the torrent reached the engine and finished, so it could move
  await expect.poll(progress, { timeout: 60_000, message: 'the torrent never finished' }).toContain(1)
  await expect.poll(paths, { timeout: 30_000, message: 'the tab running the engine did not move the torrent from Settings' }).toEqual([`/native/${INFO_HASH}`])
  expect(new URL(page.url()).pathname).toBe('/settings')
})

// Settings makes no engine, so the tab starts one when it goes to the library, with no reload
test('a tab opened on Settings moves a torrent into the folder once it goes to the library', async ({ page }) => {
  test.setTimeout(180_000)
  const paths = await watchPaths(page, INFO_HASH)
  const progress = await watchProgress(page, INFO_HASH)
  await chooseFolder(page, true, '/settings')
  await place(page, INFO_HASH, NAME, FILES)
  await addToFolder(page, NAME, TORRENT)

  // THE CONTROL: the torrent reached the engine and finished, so it could move
  await expect.poll(progress, { timeout: 60_000, message: 'the torrent never finished' }).toContain(1)
  await expect.poll(paths, { timeout: 30_000, message: 'the tab opened on Settings never moved the torrent' }).toEqual([`/native/${INFO_HASH}`])
})

/*
 * The tab then opens a share link, so its engine starts again on the player and the library never shows. That engine
 * reads the moved files through the folder this tab gives it.
 */
test('a move the folder takes while the tab running the engine shows the player is made, and read from the folder', async ({ page }) => {
  test.setTimeout(180_000)
  const paths = await watchPaths(page, INFO_HASH)
  const reports = await watchMove(page, INFO_HASH)
  await chooseFolder(page)
  const toasts = await watchToasts(page)
  await place(page, INFO_HASH, NAME, FILES)
  await refuse(page, true)
  await addToFolder(page, NAME, TORRENT)
  // THE CONTROL: the torrent finished and its move was tried
  await expect.poll(toasts, { timeout: 60_000, message: 'the refused move never said it failed' }).toContain(`Moving ${NAME} failed`)

  const film = `magnet:?xt=urn:btih:${'0123456789abcdef'.repeat(2)}01234567&dn=Film`
  await page.goto(`/watch?magnet=${encodeURIComponent(Buffer.from(film).toString('base64'))}`)
  await expect(page.locator('.loading-information')).toHaveText('Loading metadata…', { timeout: 30_000 })
  await refuse(page, false)
  await expect.poll(paths, { timeout: 60_000, message: 'the tab running the engine did not move the torrent from the player' }).toEqual([`/native/${INFO_HASH}`])
  await expect.poll(async () => ((await reports()).at(-1)?.progress ?? 0) >= 1, { timeout: 30_000, message: 'the engine could not read the moved files' }).toBe(true)
  expect(new URL(page.url()).pathname).toBe('/watch')
})

/*
 * The second tab holds the folder too, which its add dialog shows by offering it. Only the tab running the engine
 * moves and copies the torrent: the other tab's move ran beside it and read files the first one's had just dropped,
 * and its copy said it failed.
 */
test('with two tabs open, only the tab running the engine moves a torrent into the folder', async ({ page, context }) => {
  test.setTimeout(180_000)
  await watchMoves(context)
  const paths = await watchPaths(page, INFO_HASH)
  await chooseFolder(page)
  const toasts = await watchToasts(page)
  await place(page, INFO_HASH, NAME, FILES)
  const { other, toasts: otherToasts } = await openSecondTab(context)
  await addToFolder(other, NAME, TORRENT)

  // THE CONTROL: the tab opened first runs the engine, which moved the torrent
  await expect.poll(paths, { timeout: 90_000, message: 'the torrent never moved into the folder' }).toEqual([`/native/${INFO_HASH}`])
  // the second tab shows the copy the first made, which is what offers removing the torrent but keeping its files
  await other.getByRole('button', { name: `Options for ${NAME}`, exact: true }).first().click()
  await expect(other.getByRole('dialog').last().getByRole('button', { name: 'Remove from the library' })).toBeVisible({ timeout: 60_000 })

  expect([...await movesIn(page), ...await movesIn(other)], 'the torrent was moved more than once').toEqual(['folder'])
  expect(await writesIn(other), 'the tab not running the engine wrote into the folder').toBe(0)
  expect(failed([...await toasts(), ...await otherToasts()]), 'a move that worked said it failed').toEqual([])
})

test('a move asked for in a tab not running the engine is made once, by the tab running it, and the tab that asked says so', async ({ page, context }) => {
  test.setTimeout(180_000)
  await watchMoves(context)
  const paths = await watchPaths(page, INFO_HASH)
  const progress = await watchProgress(page, INFO_HASH)
  await chooseFolder(page)
  const toasts = await watchToasts(page)
  await place(page, INFO_HASH, NAME, FILES)
  const { other, toasts: otherToasts } = await openSecondTab(context)
  await addInBrowserStorage(other)
  await expect.poll(progress, { timeout: 60_000, message: 'the torrent never finished in browser storage' }).toContain(1)
  await finishedRow(other)

  await pick(other, 'Move to picked')

  await expect.poll(paths, { timeout: 60_000, message: 'the torrent never moved into the folder' }).toEqual([`/native/${INFO_HASH}`])
  await expect.poll(otherToasts, { timeout: 10_000, message: 'the tab that asked never said the torrent moved' }).toContain(`${NAME} moved to picked`)
  // a second move starts on the click or on the next state report, so it is sent within a second of the first
  await page.waitForTimeout(3_000)
  expect([...await movesIn(page), ...await movesIn(other)], 'the torrent was moved more than once').toEqual(['folder'])
  expect(failed([...await toasts(), ...await otherToasts()]), 'a move that worked said it failed').toEqual([])
})

/*
 * The tab not running the engine asks for the folder while the folder refuses the write, and then takes the ask back.
 * The move the tab running the engine is asked for later is said there, and not in the tab that took its ask back.
 */
test('a move asked for and taken back in a tab not running the engine is not said there once another tab makes it', async ({ page, context }) => {
  test.setTimeout(180_000)
  const paths = await watchPaths(page, INFO_HASH)
  const progress = await watchProgress(page, INFO_HASH)
  await chooseFolder(page)
  const toasts = await watchToasts(page)
  await place(page, INFO_HASH, NAME, FILES)
  const { other, toasts: otherToasts } = await openSecondTab(context)
  // before the add, since the copy into the folder writes the same file
  await refuse(page, true)
  await addInBrowserStorage(other)
  await expect.poll(progress, { timeout: 60_000, message: 'the torrent never finished in browser storage' }).toContain(1)
  await finishedRow(other)

  await pick(other, 'Move to picked')
  // THE CONTROL: the tab running the engine tried the move the other tab asked for
  await expect.poll(toasts, { timeout: 30_000 }).toContain(`Moving ${NAME} failed`)
  await pick(other, 'Keep in browser storage')
  // the tab running the engine hears the ask was taken back before the folder takes the write
  await page.waitForTimeout(2_000)
  await refuse(page, false)
  // past the wait of a refused move
  await page.clock.install()
  await page.clock.fastForward(30_000)

  await pick(page, 'Move to picked')
  await expect.poll(paths, { timeout: 60_000, message: 'the torrent never moved into the folder' }).toEqual([`/native/${INFO_HASH}`])
  await expect.poll(toasts, { timeout: 10_000 }).toContain(`${NAME} moved to picked`)
  // the other tab's row reports the new place on the next state report, twice a second
  await other.waitForTimeout(3_000)
  expect(await otherToasts(), 'the tab that took its ask back said the move another tab asked for').not.toContain(`${NAME} moved to picked`)
})

/*
 * The copy out of the folder never ends here, and the tab running the engine closes during it. The tab that asked takes
 * the engine over, and its rows have no engine report while the new engine starts.
 */
test('a tab that asked for a move into browser storage does not say it moved while its new engine starts', async ({ page, context }) => {
  test.setTimeout(180_000)
  await context.addInitScript(() => {
    const w = window as unknown as { __copies: number }
    w.__copies = 0
    // oxlint-disable-next-line typescript/unbound-method
    ReadableStream.prototype.pipeTo = new Proxy(ReadableStream.prototype.pipeTo, {
      apply: () => { w.__copies++; return new Promise<void>(() => {}) },
    })
  })
  const copies = (tab: Page) => tab.evaluate(() => (window as unknown as { __copies: number }).__copies)
  const paths = await watchPaths(page, INFO_HASH)
  await chooseFolder(page)
  await place(page, INFO_HASH, NAME, FILES)
  await addToFolder(page, NAME, TORRENT)
  await expect.poll(paths, { timeout: 90_000, message: 'the torrent never moved into the folder' }).toEqual([`/native/${INFO_HASH}`])
  const other = await context.newPage()
  const otherPaths = await watchPaths(other, INFO_HASH)
  await other.goto('/')
  const otherToasts = await watchToasts(other)
  await finishedRow(other)
  await pick(other, 'Keep in browser storage')
  // THE CONTROL: the tab running the engine started the move
  await expect.poll(() => copies(page), { timeout: 30_000 }).toBeGreaterThan(0)

  await page.close()
  // THE CONTROL: the tab that asked runs the next engine, which has the torrent in the folder and tries the move again
  await expect.poll(otherPaths, { timeout: 90_000 }).toEqual([`/native/${INFO_HASH}`])
  await expect.poll(() => copies(other), { timeout: 30_000 }).toBeGreaterThan(0)
  expect(await otherToasts(), 'the tab that asked said the torrent moved before it did').not.toContain(`${NAME} moved into browser storage`)
})

// the tab running the engine was opened before the folder was chosen, in the other tab
test('a folder chosen in a tab not running the engine reaches the tab running it, which moves into it', async ({ page, context }) => {
  test.setTimeout(180_000)
  const paths = await watchPaths(page, INFO_HASH)
  await page.addInitScript(() => { try { localStorage.setItem('ripple:demo-seeded', '1') } catch { /* private mode */ } })
  await page.goto('/')
  await page.locator('input[type=file][accept*=".torrent"]').waitFor({ state: 'attached', timeout: 30_000 })
  const other = await context.newPage()
  await chooseFolder(other)
  await place(other, INFO_HASH, NAME, FILES)
  await addToFolder(other, NAME, TORRENT)

  await expect.poll(paths, { timeout: 60_000, message: 'the tab running the engine never moved the torrent' }).toEqual([`/native/${INFO_HASH}`])
})

// an add that does not ask has no place of its own, so it goes where the default says, set here in the other tab
test('a default location chosen in a tab not running the engine reaches the tab running it, which moves into it', async ({ page, context }) => {
  test.setTimeout(180_000)
  await watchMoves(context)
  const paths = await watchPaths(page, INFO_HASH)
  const progress = await watchProgress(page, INFO_HASH)
  await chooseFolder(page, false)
  await page.locator('input[type=file][accept*=".torrent"]').waitFor({ state: 'attached', timeout: 30_000 })
  const toasts = await watchToasts(page)
  const other = await context.newPage()
  await givePicker(other)
  await other.goto('/settings')
  await other.getByRole('button', { name: 'Files stay in the browser', exact: true }).click({ timeout: 30_000 })
  await other.getByRole('button', { name: 'Files go to picked', exact: true }).waitFor({ timeout: 10_000 })
  await other.goto('/')
  await place(other, INFO_HASH, NAME, FILES)
  await other.locator('input[type=file][accept*=".torrent"]').setInputFiles({ name: `${NAME}.torrent`, mimeType: 'application/x-bittorrent', buffer: TORRENT })

  // THE CONTROL: the torrent reached the engine and finished, so it could move
  await expect.poll(progress, { timeout: 60_000, message: 'the torrent never finished' }).toContain(1)
  await expect.poll(paths, { timeout: 30_000, message: 'the tab running the engine never moved the torrent' }).toEqual([`/native/${INFO_HASH}`])
  expect([...await movesIn(page), ...await movesIn(other)], 'the torrent was moved more than once').toEqual(['folder'])
  expect(failed(await toasts()), 'a move that worked said it failed').toEqual([])
})

/*
 * The tab running the engine finds every copy's lock taken until the other tab has looked for the copy and found
 * nothing, and then copies while it shows Settings.
 */
test('a tab not running the engine sees a copy into the folder within seconds of it landing', async ({ page, context }) => {
  test.setTimeout(180_000)
  await watchMoves(context)
  await page.addInitScript(() => {
    const w = window as unknown as { __held: boolean }
    w.__held = true
    // oxlint-disable-next-line typescript/unbound-method
    LockManager.prototype.request = new Proxy(LockManager.prototype.request, {
      apply: (request, locks, args) => (w.__held && String(args[0]).startsWith('ripple:folder-sync:')
        ? Promise.resolve(args.at(-1)(null))
        : Reflect.apply(request, locks, args)),
    })
  })
  await chooseFolder(page)
  await page.getByRole('link', { name: 'Settings', exact: true }).click({ timeout: 30_000 })
  const other = await context.newPage()
  await other.addInitScript((name) => {
    const w = window as unknown as { __looks: number }
    w.__looks = 0
    // oxlint-disable-next-line typescript/unbound-method
    FileSystemDirectoryHandle.prototype.getDirectoryHandle = new Proxy(FileSystemDirectoryHandle.prototype.getDirectoryHandle, {
      apply: (get, dir, args) => {
        if (args[0] === name && !args[1]?.create) w.__looks++
        return Reflect.apply(get, dir, args)
      },
    })
  }, NAME)
  await other.goto('/')
  await place(other, INFO_HASH, NAME, FILES)
  await addInBrowserStorage(other)

  // THE CONTROL: the other tab looked before the copy was made
  await expect.poll(() => other.evaluate(() => (window as unknown as { __looks: number }).__looks), { timeout: 60_000 }).toBeGreaterThan(0)
  await page.evaluate(() => { (window as unknown as { __held: boolean }).__held = false })
  await expect.poll(() => writesIn(page), { timeout: 30_000, message: 'the tab running the engine did not copy the torrent from Settings' }).toBe(FILES.length)
  await other.getByRole('button', { name: `Options for ${NAME}`, exact: true }).first().click()
  await expect(other.getByRole('dialog').last().getByRole('button', { name: 'Remove from the library' }), 'the other tab saw the copy late').toBeVisible({ timeout: 10_000 })
})

test('a folder chosen, allowed or dropped in one tab shows in the other', async ({ page, context }) => {
  // the folder's grant follows a flag, the way a browser's grant reaches every tab of a site
  await context.addInitScript(() => {
    const grant = async () => { localStorage.setItem('test:granted', '1'); return 'granted' }
    Object.assign(window, { showDirectoryPicker: async () => { await grant(); return (await navigator.storage.getDirectory()).getDirectoryHandle('picked', { create: true }) } })
    Object.assign(FileSystemHandle.prototype, {
      queryPermission: async () => (localStorage.getItem('test:granted') === '1' ? 'granted' : 'prompt'),
      requestPermission: grant,
    })
  })
  const button = (tab: Page, name: string) => tab.getByRole('button', { name, exact: true })
  await page.goto('/settings')
  const other = await context.newPage()
  await other.goto('/settings')
  await expect(button(page, 'Choose folder')).toBeVisible({ timeout: 30_000 })

  await button(other, 'Choose folder').click({ timeout: 30_000 })
  await expect(button(other, 'Stop')).toBeVisible()
  await expect(button(page, 'Stop'), 'a folder chosen in one tab did not reach the other').toBeVisible()

  // the browser restarted, which keeps the folder and drops its grant
  await page.evaluate(() => localStorage.setItem('test:granted', '0'))
  for (const tab of [page, other]) {
    await tab.reload()
    await expect(button(tab, 'Allow picked')).toBeVisible({ timeout: 30_000 })
  }
  await button(page, 'Allow picked').click()
  await expect(button(page, 'Stop')).toBeVisible()
  await expect(button(other, 'Stop'), 'a folder allowed in one tab is still waiting in the other').toBeVisible()

  await button(other, 'Stop').click()
  await expect(button(other, 'Choose folder')).toBeVisible()
  await expect(button(page, 'Choose folder'), 'a folder dropped in one tab is still in the other').toBeVisible()
})

/*
 * The engine stops between a move's relocate and the row's new place: the relocate never reaches it, and it then
 * reports itself gone, which has the tab start another.
 */
test('a move its engine stopped before making is made by the next engine', async ({ page }) => {
  test.setTimeout(180_000)
  const paths = await watchPaths(page, INFO_HASH)
  await page.addInitScript(() => {
    const w = window as unknown as { __dropped: boolean, __engines: Worker[] }
    w.__dropped = false
    w.__engines = []
    const Original = window.Worker
    window.Worker = class extends Original {
      constructor (url: string | URL, options?: WorkerOptions) {
        super(url, options)
        this.addEventListener('message', (event: MessageEvent) => { if (event.data?.type === 'ready') w.__engines.push(this) })
      }
    }
    // oxlint-disable-next-line typescript/unbound-method
    Worker.prototype.postMessage = new Proxy(Worker.prototype.postMessage, {
      apply: (post, worker, args) => {
        if (args[0]?.type === 'relocate' && !w.__dropped) { w.__dropped = true; return }
        return Reflect.apply(post, worker, args)
      },
    })
  })
  type Seen = { __dropped: boolean, __engines: Worker[] }
  const dropped = () => page.evaluate(() => (window as unknown as Seen).__dropped)
  const engines = () => page.evaluate(() => (window as unknown as Seen).__engines.length)
  await chooseFolder(page)
  await place(page, INFO_HASH, NAME, FILES)
  await addToFolder(page, NAME, TORRENT)
  // THE CONTROL: the move ran, and its relocate never reached the engine
  await expect.poll(dropped, { timeout: 60_000 }).toBe(true)
  expect(await engines()).toBe(1)

  await page.evaluate(() => (window as unknown as Seen).__engines[0]!.dispatchEvent(new MessageEvent('message', { data: { type: 'fatal', message: 'stopped' } })))
  await expect.poll(engines, { timeout: 60_000, message: 'no engine started after the first stopped' }).toBe(2)
  await expect.poll(paths, { timeout: 60_000, message: 'the next engine never made the move' }).toEqual([`/native/${INFO_HASH}`])
})

const WHOLE = [FILES[0]!.fill]

test('a torrent kept in the folder reads after another tab takes the engine over', async ({ page, context }) => {
  test.setTimeout(180_000)
  await watchEngines(context)
  const paths = await watchPaths(page, INFO_HASH)
  await chooseFolder(page)
  await place(page, INFO_HASH, NAME, FILES)
  await addToFolder(page, NAME, TORRENT)
  await expect.poll(paths, { timeout: 90_000, message: 'the torrent never moved into the folder' }).toEqual([`/native/${INFO_HASH}`])
  // THE CONTROL: the engine that moved it reads it from the folder
  expect(await readInFolder(page)).toEqual(WHOLE)
  const other = await context.newPage()
  await other.goto('/')
  await other.locator('input[type=file][accept*=".torrent"]').waitFor({ state: 'attached', timeout: 30_000 })

  await page.close()
  await expect.poll(() => enginesIn(other), { timeout: 60_000, message: 'the other tab never took the engine over' }).toBe(1)
  expect(await readInFolder(other), 'the engine of the tab that took over could not read the folder').toEqual(WHOLE)
})

test('a torrent kept in the folder reads after the engine starts again', async ({ page, context }) => {
  test.setTimeout(180_000)
  await watchEngines(context)
  const paths = await watchPaths(page, INFO_HASH)
  await chooseFolder(page)
  await place(page, INFO_HASH, NAME, FILES)
  await addToFolder(page, NAME, TORRENT)
  await expect.poll(paths, { timeout: 90_000, message: 'the torrent never moved into the folder' }).toEqual([`/native/${INFO_HASH}`])
  // THE CONTROL: the engine that moved it reads it from the folder
  expect(await readInFolder(page)).toEqual(WHOLE)

  // an engine that reports itself gone has the tab start another
  await page.evaluate(() => (window as unknown as { __engines: Worker[] }).__engines[0]!.dispatchEvent(new MessageEvent('message', { data: { type: 'fatal', message: 'stopped' } })))
  await expect.poll(() => enginesIn(page), { timeout: 60_000, message: 'no engine started after the first stopped' }).toBe(2)
  expect(await readInFolder(page), 'the engine started again could not read the folder').toEqual(WHOLE)
})

test('a torrent moved into the folder moves back into browser storage when asked', async ({ page }) => {
  test.setTimeout(180_000)
  const paths = await watchPaths(page, INFO_HASH)
  await chooseFolder(page)
  await place(page, INFO_HASH, NAME, FILES)
  await addToFolder(page, NAME, TORRENT)
  // THE CONTROL: the automatic move ran
  await expect.poll(paths, { timeout: 90_000, message: 'the torrent never moved into the folder' }).toEqual([`/native/${INFO_HASH}`])

  await pick(page, 'Keep in browser storage')
  await expect.poll(paths, { timeout: 60_000, message: 'the torrent never moved back' }).toEqual([`/native/${INFO_HASH}`, `/dl/${INFO_HASH}`])
})

/*
 * Another folder is chosen and then auto-save ended, each before a visit that starts a new engine. Then the person takes
 * the files out of every folder Ripple knows, under other names, and points at the folder they are in.
 */
test('a torrent reads from a folder chosen before, and once its files left it from where the person points', async ({ page, context }) => {
  test.setTimeout(240_000)
  await watchEngines(context)
  const button = (name: string) => page.getByRole('button', { name, exact: true }).first()
  const settings = () => page.getByRole('link', { name: 'Settings', exact: true }).click({ timeout: 30_000 })
  /** What the folder picker gives from now on in this visit. */
  const picks = (folder: string) => page.evaluate((folder) => {
    Object.assign(window, { showDirectoryPicker: async () => (await navigator.storage.getDirectory()).getDirectoryHandle(folder, { create: true }) })
  }, folder)
  /** The next visit, once its engine runs. */
  const visit = async () => {
    await page.goto('/')
    await expect.poll(() => enginesIn(page), { timeout: 60_000 }).toBe(1)
  }
  await chooseFolder(page)
  await place(page, INFO_HASH, NAME, FILES)
  await addToFolder(page, NAME, TORRENT)
  // THE CONTROL: it reads from the folder it moved to
  expect(await readInFolder(page)).toEqual(WHOLE)

  await settings()
  await picks('another')
  await button('picked').click({ timeout: 10_000 })
  await button('another').waitFor({ timeout: 10_000 })
  await visit()
  expect(await readInFolder(page), 'the torrent was lost with another folder chosen').toEqual(WHOLE)

  await settings()
  await button('Stop').click({ timeout: 10_000 })
  await button('Choose folder').waitFor({ timeout: 10_000 })
  await visit()
  expect(await readInFolder(page), 'the torrent was lost with Stop').toEqual(WHOLE)

  await page.evaluate(async ({ name, paths }) => {
    const root = await navigator.storage.getDirectory()
    const dir = await (await root.getDirectoryHandle('picked')).getDirectoryHandle(name)
    const elsewhere = await root.getDirectoryHandle('elsewhere', { create: true })
    for (const path of paths) await (await dir.getFileHandle(path) as FileSystemFileHandle & { move: (to: FileSystemDirectoryHandle, name: string) => Promise<void> }).move(elsewhere, `My ${path}`)
  }, { name: NAME, paths: FILES.map((f) => f.path) })
  await visit()
  await expect(page.locator('.torrent', { hasText: NAME }).first()).toContainText('Files missing', { timeout: 60_000 })

  const pointAt = async (folder: string) => {
    await picks(folder)
    await button(`Options for ${NAME}`).click()
    await page.getByRole('dialog').last().getByRole('button', { name: 'Find the files', exact: true }).click({ timeout: 10_000 })
  }
  await pointAt('another')
  await expect(page.locator('.toast')).toHaveText('No matching files', { timeout: 30_000 })
  await pointAt('elsewhere')
  expect(await readInFolder(page), 'the torrent was not read from where the person pointed').toEqual(WHOLE)
})

/*
 * Whole is moved into the folder, Copied stays in browser storage and is copied into the folder, and Spare is set for
 * the folder but has no bytes anywhere, so it never finishes and its files stay in browser storage, waiting to move. A
 * reload with `ripple:test-no-grant` set finds the folder without its grant, as one does until the person allows it
 * again.
 */
test('a torrent moved into the folder offers one removal, and removing one there says its files stay and leaves them', async ({ page }) => {
  test.setTimeout(240_000)
  const COPIED = 'Copied'
  const SPARE = 'Spare'
  const copied = bencode({ info: { ...info, name: COPIED } })
  const copiedHash = createHash('sha1').update(bencode({ ...info, name: COPIED })).digest('hex')
  const spare = bencode({ info: { name: SPARE, 'piece length': PIECE, pieces: createHash('sha1').update(Buffer.alloc(PIECE, 0x66)).digest(), length: PIECE } })
  await page.addInitScript(() => {
    if (localStorage.getItem('ripple:test-no-grant')) Object.assign(FileSystemDirectoryHandle.prototype, { queryPermission: async () => 'prompt' })
  })
  const paths = await watchPaths(page, INFO_HASH)
  await chooseFolder(page)
  await place(page, INFO_HASH, NAME, FILES)
  await place(page, copiedHash, COPIED, FILES)
  await addToFolder(page, NAME, TORRENT)
  await expect.poll(paths, { timeout: 90_000, message: 'the torrent never moved into the folder' }).toEqual([`/native/${INFO_HASH}`])
  await addInBrowserStorage(page, COPIED, copied)
  await addToFolder(page, SPARE, spare)

  const options = async (name: string) => {
    await page.getByRole('button', { name: `Options for ${name}`, exact: true }).first().click()
    const dialog = page.getByRole('dialog').last()
    await dialog.waitFor({ timeout: 10_000 })
    return dialog
  }
  const optionsText = async (name: string) => {
    const dialog = await options(name)
    const text = await dialog.innerText()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached', timeout: 10_000 })
    return text
  }
  const fromOptions = (name: string, item: string) => async () => {
    await (await options(name)).getByRole('button', { name: item, exact: true }).click()
  }
  const bar = page.locator('.bulk-bar')
  const fromBar = () => bar.getByRole('button', { name: 'Remove', exact: true }).click()
  const tick = (name: string) => page.getByRole('checkbox', { name: `Select ${name}` }).check()
  /** What the confirmation `ask` raises says, its actions and how many "Don't ask again" boxes it has, once cancelled. */
  const confirmation = async (ask: () => Promise<void>) => {
    await ask()
    const dialog = page.getByRole('dialog').last()
    const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true })
    await cancel.waitFor({ timeout: 10_000 })
    const said = { body: await dialog.locator('p').innerText(), actions: await dialog.getByRole('button').allInnerTexts(), remember: await dialog.getByRole('checkbox').count() }
    await cancel.click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    return said
  }
  const STAY = { body: 'The files stay in your folder.', actions: ['Cancel', 'Remove'], remember: 0 }
  /** Each file's size in the directory `root` holds of the torrent `name`, none when it has no directory there. */
  const filesIn = (root: 'picked' | `dl/${string}`, name: string) => page.evaluate(async ({ root, name }) => {
    const sizes: Record<string, number> = {}
    try {
      let dir = await navigator.storage.getDirectory()
      for (const part of [...root.split('/'), name]) dir = await dir.getDirectoryHandle(part)
      for await (const [file, handle] of (dir as any).entries() as AsyncIterable<[string, FileSystemFileHandle]>) sizes[file] = (await handle.getFile()).size
    } catch { /* no directory */ }
    return sizes
  }, { root, name })
  const placed = Object.fromEntries(FILES.map((f) => [f.path, f.size]))

  /** The removals options reading `text` offer, and those of `name`. */
  const removalsIn = (text: string) => text.split('\n').filter((line) => line.startsWith('Remove'))
  const removals = async (name: string) => removalsIn(await optionsText(name))

  // THE CONTROL: Copied's copy in the folder is known whole, which is what offers to delete only Ripple's copy
  await expect.poll(() => removals(COPIED), { timeout: 30_000 }).toEqual(['Remove from the library', 'Remove and delete Ripple\'s copy'])
  // the move deleted Ripple's copy of Whole, so it offers nothing to delete
  expect(await removals(NAME)).toEqual(['Remove from the library'])
  expect(await removals(SPARE)).toEqual(['Remove and delete the files'])
  expect(await confirmation(fromOptions(SPARE, 'Remove and delete the files')))
    .toEqual({ body: 'This deletes the 0 B already downloaded.', actions: ['Cancel', 'Remove and delete'], remember: 1 })
  expect(await confirmation(fromOptions(NAME, 'Remove from the library')))
    .toEqual({ body: 'The downloaded files stay, but its progress is forgotten.', actions: ['Cancel', 'Remove'], remember: 0 })
  expect(await confirmation(fromOptions(COPIED, 'Remove and delete Ripple\'s copy'))).toEqual(STAY)
  await tick(NAME)
  expect(await confirmation(fromBar)).toEqual(STAY)
  await tick(SPARE)
  // Whole's bytes are not counted, since they stay
  expect(await confirmation(fromBar)).toEqual({ body: 'This deletes the 0 B already downloaded.', actions: ['Cancel', 'Remove and delete'], remember: 1 })
  await bar.getByRole('button', { name: 'Clear selection' }).click()

  await page.evaluate(() => localStorage.setItem('ripple:test-no-grant', '1'))
  await page.reload()
  // THE CONTROL: without the grant the options offer no place for the files, and no copy can be known whole
  await expect.poll(async () => {
    const text = await optionsText(NAME)
    return text.includes('Keep in browser storage') || removalsIn(text)
  }, { timeout: 60_000 }).toEqual(['Remove from the library'])
  await tick(NAME)
  expect(await confirmation(fromBar)).toEqual(STAY)
  await bar.getByRole('button', { name: 'Clear selection' }).click()

  await page.evaluate(() => localStorage.removeItem('ripple:test-no-grant'))
  await page.reload()
  await expect.poll(() => removals(NAME), { timeout: 60_000 }).toEqual(['Remove from the library'])
  await expect.poll(() => removals(COPIED), { timeout: 60_000 }).toContain('Remove and delete Ripple\'s copy')
  expect(await filesIn(`dl/${copiedHash}`, COPIED), 'Ripple\'s copy of Copied is not where the control looks').toEqual(placed)
  await tick(NAME)
  await tick(COPIED)
  await fromBar()
  await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click()
  for (const name of [NAME, COPIED]) await expect(page.locator('.torrent', { hasText: name })).toHaveCount(0, { timeout: 15_000 })
  // THE CONTROL: the removal ran in the engine, which deleted Ripple's own copy of Copied
  await expect.poll(() => filesIn(`dl/${copiedHash}`, COPIED), { timeout: 30_000 }).toEqual({})
  expect(await filesIn('picked', NAME)).toEqual(placed)
  expect(await filesIn('picked', COPIED)).toEqual(placed)
})

/*
 * The person sorts one of the torrent's files into another directory of the folder under another name, and deletes it
 * later. The engine goes through the folder in its worker, and keeps the file it found for the next visits.
 */
test('a file renamed and sorted elsewhere in the folder is found again, and the torrent reads Files missing once it is deleted', async ({ page, context }) => {
  test.setTimeout(180_000)
  await watchEngines(context)
  const reports = await watchMove(page, INFO_HASH)
  const states = async () => new Set((await reports()).map((r) => r.state))
  const stored = (key: string) => page.evaluate((key) => new Promise<any>((resolve) => {
    const open = indexedDB.open('keyval-store')
    open.onsuccess = () => {
      const read = open.result.transaction('keyval', 'readonly').objectStore('keyval').get(key)
      read.onsuccess = () => resolve(key.startsWith('ripple:places:') ? Object.entries(read.result ?? {}).map(([index, file]) => `${index} ${(file as File).name}`) : read.result)
    }
  }), key)
  const places = () => stored(`ripple:places:${INFO_HASH}`)
  await chooseFolder(page)
  await place(page, INFO_HASH, NAME, FILES)
  await addToFolder(page, NAME, TORRENT)
  await expect.poll(async () => (await reports()).at(-1)?.progress, { timeout: 90_000, message: 'the torrent never moved into the folder' }).toBe(1)
  await expect.poll(async () => !!await stored(`ripple:resume:${INFO_HASH}`), { timeout: 15_000 }).toBe(true)

  await page.evaluate(async ({ name, path }) => {
    const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('picked')
    const file = await (await folder.getDirectoryHandle(name)).getFileHandle(path) as FileSystemFileHandle & { move: (to: FileSystemDirectoryHandle, name: string) => Promise<void> }
    await file.move(await folder.getDirectoryHandle('Sorted', { create: true }), 'Renamed.bin')
  }, { name: NAME, path: FILES[0]!.path })
  await page.reload()
  await expect.poll(places, { timeout: 60_000, message: 'the renamed file was never found' }).toEqual(['0 Renamed.bin'])
  expect(await readInFolder(page)).toEqual([FILES[0]!.fill])
  // libtorrent's 1 is checking files
  expect(await states(), 'the torrent was shared from a file nobody checked').toContain(1)

  await expect.poll(async () => !!await stored(`ripple:resume:${INFO_HASH}`), { timeout: 15_000 }).toBe(true)
  await page.reload()
  await expect.poll(() => enginesIn(page), { timeout: 60_000 }).toBeGreaterThan(0)
  expect(await readInFolder(page), 'the next visit did not know where the file is').toEqual([FILES[0]!.fill])
  await page.waitForTimeout(2_000)
  expect(await states(), 'a file found before was checked at each visit').not.toContain(1)

  await page.evaluate(async () => (await (await navigator.storage.getDirectory()).getDirectoryHandle('picked')).removeEntry('Sorted', { recursive: true }))
  await page.reload()
  await expect(page.locator('.torrent', { hasText: NAME }).first()).toContainText('Files missing', { timeout: 60_000 })
  expect((await stored('ripple:torrents'))[0]).toMatchObject({ infoHash: INFO_HASH, savePath: `/native/${INFO_HASH}`, started: false })
  expect(await places()).toEqual([])
})
