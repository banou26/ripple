/*
 * Run time survives a reload.
 *
 * libtorrent counts `active_duration` and `seeding_duration` itself and writes them into resume data,
 * so this looks like it should already work and does not. A finished torrent's resume blob is written
 * ONCE, because the periodic saver in worker.ts is `state === 3`, downloading, so the number that
 * comes back is whatever it was a few seconds after that torrent finished. A torrent created from the
 * user's own files has no blob at all by design, so its counters restart from nothing every time.
 *
 * That second case is what this drives, because it is the strongest version of the failure: with no
 * resume data anywhere, anything the reloaded page reports has to have come from Ripple's own record.
 *
 * A created torrent also seeds from the instant it exists, so the clock starts without a swarm, a
 * transfer or a network. That the time is written to the library as it runs is worker-lifetime-totals.test.ts's; here
 * the library holds it already, as after half an hour of seeding.
 */
import { expect, test } from './offline'

const PACK = [
  { path: ['E01.mkv'], bytes: 120_000, fill: 0x11 },
  { path: ['E02.mkv'], bytes: 80_000, fill: 0x22 },
]

const SEEDED_FOR = 1_800

const install = (pack: typeof PACK) => {
  // ripple's page only: the frames FKN's lib adds load nothing in this lane, and an error page has no storage, nor has
  // the empty page Firefox passes through at a reload
  if (window !== window.top || !navigator.storage) return
  const w = window as any
  w.__states = []
  const Original = window.Worker
  class Probe extends Original {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options)
      this.addEventListener('message', (event: MessageEvent) => {
        const data = event.data
        if (data?.type !== 'state') return
        w.__states.push((data.torrents ?? []).map((t: any) => ({
          savePath: t.status?.savePath,
          engineSeeding: t.status?.seedingSeconds ?? 0,
          engineActive: t.status?.activeSeconds ?? 0,
          seeding: t.uptime?.seedingSeconds ?? -1,
          active: t.uptime?.activeSeconds ?? -1,
        })))
      })
    }
  }
  window.Worker = Probe
  try { localStorage.setItem('ripple:demo-seeded', '1') } catch { /* private mode */ }

  const buildSource = async () => {
    const root = await navigator.storage.getDirectory()
    const dir = await root.getDirectoryHandle('ripple-uptime-source', { create: true })
    for (const file of pack) {
      const handle = await dir.getFileHandle(file.path[file.path.length - 1]!, { create: true })
      const writable = await (handle as any).createWritable()
      await writable.write(new Uint8Array(file.bytes).fill(file.fill))
      await writable.close()
    }
    return dir
  }
  w.__sourceReady = buildSource()
  ;(window as any).showDirectoryPicker = async () => w.__sourceReady
  ;(window as any).showOpenFilePicker = async () => [await (await w.__sourceReady).getFileHandle('E01.mkv')]
}

const source = (page: import('@playwright/test').Page) =>
  page.evaluate(() => {
    const frames = (window as any).__states as any[][]
    const rows = frames[frames.length - 1] ?? []
    return rows.find((t) => (t.savePath ?? '').startsWith('/source/')) ?? null
  })

/** Gives the one torrent of the library `seconds` of seeding, and says how many it had. */
const seededFor = (page: import('@playwright/test').Page, seconds: number) =>
  page.evaluate((seconds) => new Promise<number>((resolve, reject) => {
    const request = indexedDB.open('keyval-store')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const transaction = request.result.transaction('keyval', 'readwrite')
      const store = transaction.objectStore('keyval')
      const read = store.get('ripple:torrents')
      read.onsuccess = () => {
        const [entry] = read.result as any[]
        store.put([{ ...entry, activeSeconds: seconds, seedingSeconds: seconds }], 'ripple:torrents')
        transaction.oncomplete = () => resolve(entry.seedingSeconds ?? 0)
      }
      transaction.onerror = () => reject(transaction.error)
    }
  }), seconds)

test('a torrent keeps the time it has been seeding across a reload', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'WebKit has no showDirectoryPicker and throws DataCloneError cloning FileSystemDirectoryHandle in IndexedDB (measured WebKit 26.5)')
  test.setTimeout(300_000)
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  await page.addInitScript(install, PACK)

  await page.goto('/')
  await page.getByRole('button', { name: 'Create a torrent' }).click()
  await page.getByRole('button', { name: 'Choose a folder', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Create and start sharing' }).click()
  await expect(dialog.getByText('is being shared')).toBeVisible({ timeout: 120_000 })
  await dialog.getByRole('button', { name: 'Close' }).click()

  await expect.poll(() => source(page), { message: 'the engine never seeded it' }).toMatchObject({ seeding: expect.any(Number) })
  expect(await seededFor(page, SEEDED_FOR), 'the control: the library held less before').toBeLessThan(SEEDED_FOR)

  await page.reload()

  const after = await page
    .waitForFunction(
      () => {
        const frames = (window as any).__states as any[][]
        const rows = frames[frames.length - 1] ?? []
        const row = rows.find((t: any) => (t.savePath ?? '').startsWith('/source/'))
        return row && row.seeding >= 0 ? row : null
      },
      undefined,
      { timeout: 120_000 },
    )
    .then((h) => h.jsonValue())

  console.log('[after reload ]', JSON.stringify(after))

  /*
   * THE CONTROL IS IN THE SAME ROW. `engineSeeding` is libtorrent's own counter, which restarts from
   * nothing here because this torrent has no resume data at all, so it is what the readout used to
   * show. If the accumulated figure were coming from the same place it would have collapsed to it.
   */
  expect(after.engineSeeding, 'the engine kept its own counter, so this proves nothing about ours')
    .toBeLessThan(SEEDED_FOR - 10)
  expect(after.seeding, 'the seeding time reset on reload, which is the whole bug')
    .toBeGreaterThanOrEqual(SEEDED_FOR - 15)
  expect(after.active).toBeGreaterThanOrEqual(after.seeding)

  // and the row says so, which is the half of this anybody actually sees
  await expect(page.locator('.torrent .seeded').first()).toHaveText(/seeded for 30m/)
  expect(pageErrors).toEqual([])
})
