/*
 * A restored torrent's pause state comes from the library entry, never from the resume blob.
 *
 * libtorrent writes its own `paused` flag into resume data and `addTorrentWithResume` restores it,
 * so a torrent that was stopped when its blob was written comes back stopped. Ripple pauses
 * torrents for reasons the user never asked for (parking a cache entry nobody is watching), and
 * deliberately does not record those in the entry, so the blob and the entry disagreed and nothing
 * reconciled them. Ten seconds later, exactly the hold the restore places, `recovery` read a
 * torrent that had never failed as one that stopped on its own.
 *
 * The owner's report: refresh, wait 10s, and "A download hit a problem / Stopped unexpectedly -
 * retrying in 9s" appears with nothing in the console.
 *
 * The rig drives the engine worker directly, pauses two torrents, saves both and reloads once, with
 * the library's entry changed for one of them alone:
 *
 *   the magnet  its entry says paused: true   -> stays stopped, and is never flagged
 *   the film    its entry says paused: false  -> is started, and is never flagged
 *
 * MEASURED ON THE BROKEN CODE, so this is known to be able to fail: the film was flagged at 9,999ms
 * with reason "stopped", paused true, autoManaged false and an empty error string, while one paused
 * in its entry too was never flagged at all over the same time. That one is the control in both
 * directions: it must still honour a real pause, and it proves the rig is not simply blind.
 *
 * No network and no transfer: the bundled .torrent gives metadata locally, so this is headless.
 */
import { expect, test } from './offline'

const FILM = '08ada5a7a6183aae1e09d831df6748d566095a10'
const PAUSED = 'c'.repeat(40)

type Row = {
  infoHash: string
  handle: number
  state: number | null
  paused: boolean | null
  autoManaged: boolean | null
  error: string
  recovery: { reason: string, attempt: number } | null
  userPaused: boolean
}
type Frame = { at: number, torrents: Row[] }

const probe = () => {
  const w = window as any
  w.__states = [] as Frame[]
  w.__engine = null
  const Original = window.Worker
  class Probe extends Original {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options)
      this.addEventListener('message', (event: MessageEvent) => {
        const data = event.data
        if (!data || typeof data !== 'object') return
        // the engine worker is the only one that speaks this protocol; libav's never does
        if (data.type === 'ready' || data.type === 'state') w.__engine = this
        if (data.type !== 'state') return
        w.__states.push({
          at: Date.now(),
          torrents: (data.torrents ?? []).map((t: any) => ({
            infoHash: /btih:([0-9a-f]{40})/i.exec(t.magnet)?.[1]?.toLowerCase() ?? '',
            handle: t.handle,
            state: t.status?.state ?? null,
            paused: t.status?.paused ?? null,
            autoManaged: t.status?.autoManaged ?? null,
            error: t.status?.error ?? '',
            recovery: t.recovery ? { reason: t.recovery.reason, attempt: t.recovery.attempt } : null,
            userPaused: t.userPaused === true,
          })),
        })
      })
    }
  }
  window.Worker = Probe
  // the demo would add a second torrent on its own eight seconds in, which is inside every window
  // this test measures
  try { localStorage.setItem('ripple:demo-seeded', '1') } catch { /* private mode */ }
}

/** Raw idb-keyval store, so the library entry can be edited the way a previous session left it. */
const patchPaused = (infoHash: string) => new Promise<string>((resolve) => {
  const request = indexedDB.open('keyval-store')
  request.onerror = () => resolve('open failed')
  request.onsuccess = () => {
    const tx = request.result.transaction('keyval', 'readwrite')
    const store = tx.objectStore('keyval')
    const read = store.get('ripple:torrents')
    read.onsuccess = () => {
      const list = read.result as any[] | undefined
      if (!list || !list.length) { resolve('no list'); return }
      for (const entry of list) entry.paused = entry.infoHash === infoHash
      store.put(list, 'ripple:torrents')
      tx.oncomplete = () => resolve(`patched ${list.length}`)
    }
    read.onerror = () => resolve('read failed')
  }
})

const resumeKeys = () => new Promise<string[]>((resolve) => {
  const request = indexedDB.open('keyval-store')
  request.onerror = () => resolve([])
  request.onsuccess = () => {
    const all = request.result.transaction('keyval', 'readonly').objectStore('keyval').getAllKeys()
    all.onsuccess = () => resolve((all.result as string[]).filter((k) => String(k).startsWith('ripple:resume:')))
    all.onerror = () => resolve([])
  }
})

// the flag came 10 s after the first state
const PAST_THE_FLAG_MS = 13_000

/** What the frames so far say of `infoHash`: its last row, and the first one carrying a recovery entry. */
const saidOf = (page: import('@playwright/test').Page, infoHash: string) => page.evaluate((infoHash) => {
  const frames = (window as any).__states as Frame[]
  const zero = frames[0]?.at ?? 0
  const rows = frames.map(({ at, torrents }) => ({ at, row: torrents.find((t) => t.infoHash === infoHash) }))
  const flagged = rows.find(({ row }) => row?.recovery)
  return {
    // when the first recovery entry appeared, measured from the first state broadcast
    flaggedAtMs: flagged ? flagged.at - zero : null,
    flaggedRow: flagged?.row,
    last: rows.at(-1)?.row,
  }
}, infoHash)

test('the library entry decides whether a restored torrent runs, not its resume blob', async ({ page }) => {
  test.setTimeout(300_000)
  await page.addInitScript(probe)

  await page.goto('/')
  await page.waitForFunction(() => (window as any).__engine, undefined, { timeout: 90_000 })

  // the film's metadata comes from the bundled file, so this needs no peers and no network
  await page.evaluate(async (magnet) => {
    const bytes = new Uint8Array(await (await fetch('/assets/sintel.torrent')).arrayBuffer())
    ;(window as any).__engine.postMessage({ type: 'add-torrent-file', bytes })
    ;(window as any).__engine.postMessage({ type: 'add-magnet', magnet })
  }, `magnet:?xt=urn:btih:${PAUSED}&dn=Paused`)

  const handles = await page
    .waitForFunction(
      (film) => {
        const frames = (window as any).__states as Frame[]
        const rows = frames[frames.length - 1]?.torrents ?? []
        // 2 is downloadingMetadata, which a .torrent skips; anything else means the layout is known
        return rows.length === 2 && rows.some((t) => t.infoHash === film && t.state !== null && t.state !== 2) ? rows.map((t) => t.handle) : null
      },
      FILM,
      { timeout: 90_000 },
    )
    .then((h) => h.jsonValue() as Promise<number[]>)

  // the pause Ripple itself performs, followed by the snapshot it takes right after
  await page.evaluate((handles) => { for (const handle of handles) (window as any).__engine.postMessage({ type: 'pause', handle }) }, handles)
  await page.waitForFunction(
    () => {
      const frames = (window as any).__states as Frame[]
      const rows = frames[frames.length - 1]?.torrents ?? []
      return rows.length === 2 && rows.every((t) => t.paused === true)
    },
    undefined,
    { timeout: 30_000 },
  )
  await page.evaluate(() => (window as any).__engine.postMessage({ type: 'flush-resume' }))
  // the whole hypothesis rests on these blobs existing, so prove it before reading anything into what the reload says
  await expect
    .poll(() => page.evaluate(resumeKeys), { timeout: 15_000, message: 'no resume blob was written, so the reload below would be measuring the .torrent path instead' })
    .toEqual([`ripple:resume:${FILM}`, `ripple:resume:${PAUSED}`])

  // The magnet's entry agrees with its blob: a pause the user asked for, which has to survive. The film's says it is
  // meant to be running, so its blob's flag must be overruled rather than believed.
  expect(await page.evaluate(patchPaused, PAUSED)).toBe('patched 2')
  await page.reload()
  await page.waitForFunction(() => ((window as any).__states as Frame[])?.length > 0, undefined, { timeout: 90_000 })
  await page.waitForTimeout(PAST_THE_FLAG_MS)
  const [kept, started] = [await saidOf(page, PAUSED), await saidOf(page, FILM)]
  console.log('[entry paused:true ]', JSON.stringify(kept, null, 1))
  console.log('[entry paused:false]', JSON.stringify(started, null, 1))

  // a pause the user chose is still a pause, and is still not a failure
  expect(kept.last?.paused, 'a user pause was overruled, so Ripple now restarts torrents somebody stopped on purpose').toBe(true)
  expect(kept.last?.userPaused).toBe(true)
  expect(kept.flaggedAtMs, 'a paused-on-purpose torrent was reported as having stopped').toBeNull()

  // and the blob's flag does not outlive the entry that disagrees with it
  expect(started.last?.paused, 'the resume blob kept this torrent stopped even though the library says it is running').toBe(false)
  expect(started.last?.userPaused).toBe(false)
  expect(started.flaggedAtMs, 'flagged as stopped: this is the 10s banner the fix is for').toBeNull()
})
