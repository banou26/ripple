// Opening a download page must not kill the engine before the metadata arrives.
//
// The download page registers a HELD claim the moment its handle exists, so the person sees the
// torrent's name and size and nothing downloads until they press the button. A held claim is
// deliberately not an ACTIVE viewer, which means `applyViewing` takes its no-viewers branch at
// `watch` time, which is before any metadata exists.
//
// That branch called `session.clearStreamWindow(h)` unguarded. It ends in
// `lt_torrent_clear_piece_deadlines`, which walks the piece list, so on a handle with no metadata it
// trapped the wasm:
//
//   RuntimeError: memory access out of bounds
//     at _lt_torrent_clear_piece_deadlines
//     at Session.clearStreamWindow
//     at applyViewing / watch / handleMessage
//
// Not a soft failure: the wasm instance is finished afterwards, so the whole engine is gone for the
// life of the page, on every pump.
//
// HEADLESS ON PURPOSE, against the usual rule for this repo. The bug needs a torrent whose metadata
// has NOT arrived, and headless reaching no peers is exactly that state, deterministically, in a
// couple of seconds. A headful run would race the fix by fetching metadata before the assertion.

import { expect, test } from './offline'

// same probe multi-tab.spec.ts uses: the engine is a Worker, so counting constructions is the
// cheapest proof that one actually started
const recordWorkers = () => {
  const scope = window as unknown as { __workers: string[] }
  scope.__workers = []
  const Original = window.Worker
  class Probe extends Original {
    constructor (url: string | URL, options?: WorkerOptions) {
      super(url, options)
      scope.__workers.push(String(url))
    }
  }
  window.Worker = Probe
}

// Real infohash, no trackers and no web seeds on purpose: nothing must ever answer, so the torrent
// stays in the pre-metadata state this test is about.
const NO_PEERS = 'magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Nothing%20Answers'

const downloadUrl = () => `/download?magnet=${Buffer.from(NO_PEERS).toString('base64')}`

test('a download page for a torrent with no metadata yet does not trap the engine', async ({ page }) => {
  const engineErrors: string[] = []
  const pageErrors: string[] = []
  page.on('console', (message) => {
    const text = message.text()
    if (/memory access out of bounds|RuntimeError|torrent engine/i.test(text)) engineErrors.push(text)
  })
  page.on('pageerror', (error) => pageErrors.push(String(error)))

  await page.addInitScript(recordWorkers)
  await page.goto(downloadUrl())

  // the card renders from the magnet alone, so this is up long before any metadata could arrive.
  // The button itself is not the anchor: it is deliberately disabled until the layout lands, which
  // in this test is never.
  await page.waitForSelector('.card', { timeout: 30_000 })

  // The engine pumps every 500ms and the crash fired from the pump as well as from `watch`, so the
  // window has to cover several passes. Before the fix the first one was enough.
  await page.waitForTimeout(3_000)

  expect(engineErrors, `the engine reported:\n${engineErrors.join('\n')}`).toEqual([])
  expect(pageErrors, `the page threw:\n${pageErrors.join('\n')}`).toEqual([])

  // The control, and the reason the two empty arrays above mean anything: an engine has to have
  // STARTED. A page that never built one also reports no engine errors, and would pass every
  // assertion above while testing nothing at all.
  const workers = await page.evaluate(() =>
    (window as unknown as { __workers: string[] }).__workers.filter((url) => !/libav|jassub/.test(url)))
  expect(workers.length, 'no engine worker was ever constructed, so this test proved nothing').toBeGreaterThan(0)
})

const SINTEL_MAGNET = 'magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel'

const capturePauseState = () => {
  const scope = window as unknown as {
    __engine: Worker | null
    __added: number[]
    __answers: string[]
    __states: { torrents: { handle: number, userPaused: boolean, paused: boolean, state: number | null, filesCount: number }[] }[]
    __readErrors: string[]
    showSaveFilePicker?: unknown
  }
  try { localStorage.setItem('ripple:demo-seeded', '1') } catch { /* private mode */ }
  delete scope.showSaveFilePicker
  scope.__engine = null
  scope.__added = []
  scope.__answers = []
  scope.__states = []
  scope.__readErrors = []
  const Original = window.Worker
  class Probe extends Original {
    constructor (url: string | URL, options?: WorkerOptions) {
      super(url, options)
      this.addEventListener('message', (event: MessageEvent) => {
        const data = event.data
        if (!data || typeof data !== 'object') return
        if (data.type === 'ready' || data.type === 'state') scope.__engine = this
        if (data.type === 'added' && typeof data.handle === 'number') scope.__added.push(data.handle)
        if (data.type === 'answer' && data.id !== undefined) scope.__answers.push(String(data.id))
        if (data.type === 'read-error') {
          scope.__readErrors.push(typeof data.error === 'string' ? data.error : String(data.error?.message ?? data.error))
        }
        if (data.type !== 'state') return
        scope.__states.push({
          torrents: (data.torrents ?? []).map((t: { handle: number, userPaused?: boolean, status?: { paused?: boolean, state?: number }, files?: { files?: unknown[] } | null }) => ({
            handle: t.handle,
            userPaused: t.userPaused === true,
            paused: t.status?.paused === true,
            state: t.status?.state ?? null,
            filesCount: t.files?.files?.length ?? 0,
          })),
        })
      })
    }
  }
  window.Worker = Probe
}

test('a download page resumes a torrent that is paused in the library when a download starts', async ({ page }) => {
  await page.addInitScript(capturePauseState)
  await page.goto('/')
  await page.waitForFunction(() => (window as unknown as { __engine: Worker | null }).__engine !== null, undefined, { timeout: 30_000 })

  await page.evaluate(async () => {
    const bytes = new Uint8Array(await (await fetch('/assets/sintel.torrent')).arrayBuffer())
    ;(window as unknown as { __engine: Worker }).__engine.postMessage({ type: 'add-torrent-file', bytes })
  })

  const handle = await page
    .waitForFunction(() => {
      const scope = window as unknown as {
        __added: number[]
        __states: { torrents: { handle: number, state: number | null, filesCount: number }[] }[]
      }
      if (!scope.__added.length) return null
      const row = scope.__states.at(-1)?.torrents.find((t) =>
        t.filesCount > 0 && t.state !== null && t.state !== 1 && t.state !== 2 && t.state !== 7)
      return row ? row.handle : null
    }, undefined, { timeout: 30_000 })
    .then((h) => h.jsonValue() as Promise<number>)

  await page.evaluate((h) => (window as unknown as { __engine: Worker }).__engine.postMessage({ type: 'pause', handle: h }), handle)

  await page.waitForFunction(
    (h) => new Promise<boolean>((resolve) => {
      const states = (window as unknown as { __states: { torrents: { handle: number, userPaused: boolean, paused: boolean }[] }[] }).__states
      const row = states.at(-1)?.torrents.find((t) => t.handle === h)
      if (!row?.userPaused || !row.paused) { resolve(false); return }
      const req = indexedDB.open('keyval-store')
      req.onerror = () => resolve(false)
      req.onsuccess = () => {
        const getReq = req.result.transaction('keyval', 'readonly').objectStore('keyval').get('ripple:torrents')
        getReq.onerror = () => resolve(false)
        getReq.onsuccess = () => {
          const list = getReq.result as { infoHash?: string, paused?: boolean }[] | undefined
          resolve(list?.some((e) => e.infoHash === '08ada5a7a6183aae1e09d831df6748d566095a10' && e.paused === true) ?? false)
        }
      }
    }),
    handle,
    { timeout: 15_000 },
  )

  await page.evaluate(() => (window as unknown as { __engine: Worker }).__engine.postMessage({ type: 'flush-resume', id: 'flush-before-download' }))
  await page.waitForFunction(
    () => (window as unknown as { __answers: string[] }).__answers.includes('flush-before-download'),
    undefined,
    { timeout: 15_000 },
  )

  await page.goto(`/download?magnet=${Buffer.from(SINTEL_MAGNET).toString('base64')}&files=0`)

  const cancel = page.getByRole('button', { name: 'Cancel', exact: true })
  const download = page.getByRole('button', { name: 'Download', exact: true })

  await expect(async () => {
    const isCancel = await cancel.isVisible().catch(() => false)
    if (isCancel) return
    await expect(download).toBeEnabled()
  }).toPass({ timeout: 30_000 })

  if (!(await cancel.isVisible().catch(() => false))) {
    await download.click()
  }
  await expect(cancel).toBeVisible({ timeout: 15_000 })

  await page.waitForFunction(() => {
    const states = (window as unknown as { __states: { torrents: { userPaused: boolean, paused: boolean }[] }[] }).__states
    const row = states.at(-1)?.torrents[0]
    return row ? (!row.userPaused && !row.paused) : false
  }, undefined, { timeout: 15_000 })

  // Exceed the 6 s 4-attempt READ_ATTEMPTS backoff window where unfixed reads fail with `torrent paused`.
  await page.waitForTimeout(7_000)

  const after = await page.evaluate(() => {
    const scope = window as unknown as {
      __states: { torrents: { userPaused: boolean, paused: boolean }[] }[]
      __readErrors: string[]
    }
    return {
      readErrors: scope.__readErrors,
      latest: scope.__states.at(-1)?.torrents[0] ?? null,
    }
  })

  expect(after.readErrors.filter((e) => /torrent paused/i.test(e))).toEqual([])
  await expect(page.locator('.failure')).toHaveCount(0)
  expect(after.latest).toEqual({
    userPaused: false,
    paused: false,
    state: expect.any(Number),
    handle: expect.any(Number),
    filesCount: expect.any(Number),
  })

  if (await cancel.isVisible().catch(() => false)) await cancel.click()
})
