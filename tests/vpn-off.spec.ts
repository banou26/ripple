/*
 * The VPN off, end to end, with nothing leaving this machine: two browsers of this build, each with the VPN
 * off, find each other through a WebSocket tracker on loopback and move a file over WebRTC. One made the torrent
 * from a folder and seeds it; the other has only its magnet, so the metadata arrives over WebRTC too.
 *
 * The torrent names the tracker by a name the browser is told to find on loopback: the engine opens no tracker
 * on the person's own machine or network, and every other name resolves to nothing, so the two default trackers,
 * the STUN host and FKN's own hosts are all out of reach.
 */
import type { BrowserContext, Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'

import { expect, grantLoopbackPeers, test } from './offline'

import { WEBRTC_PEERS } from '../src/torrent/vpn-config'
import { startTracker } from './vpn-off/tracker.mjs'

// the one constant that stops WebRTC peers leaves the VPN on in every page, and nothing here to drive
test.skip(!WEBRTC_PEERS, 'WebRTC peers are stopped in this build')
test.skip(({ browserName }) => browserName === 'webkit', 'WebKit has no --host-resolver-rules for ripple-tracker.test and rejects grantPermissions([microphone]) needed for loopback WebRTC ICE candidates (measured WebKit 26.5)')

test.use({
  launchOptions: {
    executablePath: process.env.RIPPLE_CHROME || undefined,
    args: ['--mute-audio', '--host-resolver-rules=MAP ripple-tracker.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],
  },
})

type Row = { infoHash: string, progress: number, state: number | null, numPeers: number, upload: number, noPeersSince?: number }
type Seen = { transports: string[], rows: Row[], fatal: string[], made: number, engines: number }

const FILE = { name: 'film.mkv', bytes: 6_000_000 }
// beside it in the folder, less than a piece each
const PHOTOS = 12
const PIECE = 64 * 1024

/** Runs in the page before anything: the VPN choice, a file to make a torrent from, and what the engine says. */
const install = ({ file, photos, vpn }: { file: typeof FILE, photos: number, vpn: 'on' | 'off' }) => {
  // Firefox runs this in the empty page each new frame starts as too, which shares ripple's storage: it would undo the switch
  if (window !== window.top) return
  const w = window as any
  const seen: Seen = w.__seen = { transports: [], rows: [], fatal: [], made: 0, engines: 0 }
  try {
    localStorage.setItem('ripple:demo-seeded', '1')
    if (vpn === 'off') localStorage.setItem('ripple:vpn', 'off')
  } catch { /* a page with no storage shows nothing either */ }

  const hear = (data: any) => {
    if (data?.type === 'fatal' || data?.type === 'worker-error') seen.fatal.push(String(data.message ?? data.args))
    if (data?.type !== 'state') return
    if (seen.transports.at(-1) !== data.transport) seen.transports.push(data.transport)
    seen.rows = (data.torrents ?? []).map((t: any): Row => ({
      infoHash: /btih:([0-9a-f]{40})/i.exec(t.magnet)?.[1]?.toLowerCase() ?? '',
      progress: t.status?.progress ?? 0,
      state: t.status?.state ?? null,
      numPeers: t.status?.numPeers ?? 0,
      upload: t.status?.allTimeUpload ?? 0,
      noPeersSince: t.noPeersSince,
    }))
  }
  // a tab that runs the engine hears its worker, and one that borrows it hears the tab that does
  const Original = window.Worker
  window.Worker = class extends Original {
    constructor (url: string | URL, options?: WorkerOptions) {
      super(url, options)
      // the player's and the thumbnails' workers are not engines
      if (!/\/assets\/worker-/.test(String(url))) return
      seen.engines++
      w.__engine = this
      this.addEventListener('message', ({ data }: MessageEvent) => hear(data))
    }
  }
  new BroadcastChannel('ripple:torrent').addEventListener('message', ({ data }) => { if (data?.to === 'all' && !seen.engines) hear(data.msg) })

  const Native = window.RTCPeerConnection
  window.RTCPeerConnection = class extends Native {
    constructor (configuration?: RTCConfiguration) { super(configuration); seen.made++ }
  }

  // not one byte repeated: every piece has its own hash, so a piece put in the wrong place fails
  w.showDirectoryPicker = async () => {
    const bytes = new Uint8Array(file.bytes)
    for (let i = 0, x = 0x9e3779b9; i < bytes.length; i++) { x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + i | 0; bytes[i] = x >>> 24 }
    const root = await navigator.storage.getDirectory()
    const dir = await root.getDirectoryHandle('ripple-vpn-off', { create: true })
    const write = async (name: string, data: Uint8Array) => {
      const writable = await (await dir.getFileHandle(name, { create: true }) as any).createWritable()
      await writable.write(data)
      await writable.close()
    }
    await write(file.name, bytes)
    for (let i = 0; i < photos; i++) await write(`photo ${i}.jpg`, bytes.subarray(i * 40_000, (i + 1) * 40_000))
    return dir
  }
}

const seen = (page: Page) => page.evaluate(() => (window as any).__seen as Seen)
const engines = (page: Page) => page.workers().filter((worker) => /\/assets\/worker-/.test(worker.url()))
const row = async (page: Page, infoHash: string) => (await seen(page)).rows.find((r) => r.infoHash === infoHash)

/** A browser of its own, with its own storage and so its own engine. */
const visitor = async (context: BrowserContext, origin: string, vpn: 'on' | 'off' = 'off', file = FILE) => {
  await grantLoopbackPeers(context, origin)
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(String(error)))
  // the engine's wasm says so on the console when it aborts
  page.on('console', (message) => { if (/Aborted\(|RuntimeError/.test(message.text())) errors.push(message.text()) })
  await page.addInitScript(install, { file, photos: PHOTOS, vpn })
  await page.goto('/')
  return { page, errors }
}

/** Makes the torrent from the page's folder, naming `tracker` alone, and waits until the engine seeds it. */
const seed = async (page: Page, tracker: string) => {
  await page.getByRole('button', { name: 'Create a torrent' }).click()
  await page.getByRole('button', { name: 'Choose a folder', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByLabel('Piece size')).toBeVisible({ timeout: 30_000 })
  await dialog.getByLabel('Piece size').selectOption(String(PIECE))
  await dialog.getByLabel('Trackers, one per line').fill(tracker)
  await dialog.getByRole('button', { name: 'Create and start sharing' }).click()
  await expect(dialog.getByText('is being shared')).toBeVisible({ timeout: 120_000 })
  const infoHash = (await dialog.locator('code').first().textContent())!
  expect(infoHash).toMatch(/^[0-9a-f]{40}$/)
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect.poll(async () => (await row(page, infoHash))?.state, { timeout: 60_000, message: 'the engine never seeded what it made' }).toBe(5)
  return infoHash
}

const add = async (page: Page, magnet: string) => {
  await page.getByPlaceholder('Add a magnet link').fill(magnet)
  await page.getByRole('button', { name: 'Add', exact: true }).click()
}

/** Holds the engine's downloads to `kBps`, and every engine after it, since the limit is kept. */
const limitDownload = async (page: Page, kBps: number) => {
  const button = page.locator('footer .controls button:has-text("down")')
  await button.click()
  const limit = page.getByRole('dialog')
  await limit.getByRole('checkbox').uncheck()
  await limit.getByRole('spinbutton').fill(String(kBps))
  await limit.getByRole('button', { name: /Limit to/ }).click()
  await expect(button).toHaveText(`${kBps} kB/s down`)
}

let tracker: Awaited<ReturnType<typeof startTracker>>
test.beforeEach(async () => { tracker = await startTracker() })
test.afterEach(async () => { await tracker.close() })

// THE CONTROL of the downloads below: the same visit with no seeder moves nothing, makes no connection, and says so
test('with nobody to find, no connection is made, and each row says no peers were found while the search goes on', async ({ browser, baseURL }) => {
  test.setTimeout(240_000)
  const url = `ws://ripple-tracker.test:${tracker.port}`
  const infoHash = 'c'.repeat(40)
  const alone = await visitor(await browser.newContext(), baseURL!)
  await add(alone.page, `magnet:?xt=urn:btih:${infoHash}&tr=${encodeURIComponent(url)}`)
  // and one that names no tracker, so it has the two default ones alone, which nothing here reaches
  await add(alone.page, `magnet:?xt=urn:btih:${'e'.repeat(40)}`)

  await expect.poll(() => tracker.peers(), { timeout: 30_000, message: 'the tracker was never asked' }).toBe(1)
  await expect.poll(async () => (await row(alone.page, infoHash))?.noPeersSince, { timeout: 30_000 }).toBeGreaterThan(0)

  // the switch says Off as the choice it is, and the strip nothing of a relay port, since there is none to dial in through,
  // nor of the DHT, which is off
  const vpn = alone.page.locator('.stats .stat.vpn')
  await expect(vpn).toHaveAttribute('aria-checked', 'false')
  await expect(vpn.locator('strong')).toHaveText('Off')
  await expect(vpn).not.toHaveClass(/error/)
  await expect(alone.page.locator('.stats .readouts .stat', { hasText: 'Inbound' })).toHaveCount(0)
  await expect(alone.page.locator('.stats .readouts .stat.dht')).toHaveCount(0)

  // not yet: the first round of a search, 90 s, is not over, and a row that said so now would say it of every new magnet
  const lines = alone.page.locator('.torrent .meta .retry')
  await alone.page.clock.install()
  await alone.page.clock.fastForward(60_000)
  await alone.page.waitForTimeout(1_500)
  await expect(lines).toHaveCount(0)
  // once it is, each row says so, naming the VPN, and the torrent runs on
  await alone.page.clock.fastForward(30_000)
  await expect(lines).toHaveText(Array(2).fill('No peers found with the VPN off. Still searching.'))
  await expect(alone.page.locator('.torrent .badge')).toHaveText(['Downloading', 'Downloading'])
  expect(tracker.peers(), 'the tracker still counts it as looking').toBe(1)
  const { progress, numPeers } = (await row(alone.page, infoHash))!
  expect({ progress, numPeers }).toEqual({ progress: 0, numPeers: 0 })
  expect(tracker.seen.offers).toBe(0)
  expect((await seen(alone.page)).made).toBe(0)
  expect((await seen(alone.page)).transports).toEqual(['direct'])
})

/** The torrents this storage holds resume data for, by their keys in the engine's store. */
const resumeKeys = () => new Promise<string[]>((resolve, reject) => {
  const open = indexedDB.open('keyval-store')
  open.onerror = () => reject(open.error)
  open.onsuccess = () => {
    const keys = open.result.transaction('keyval').objectStore('keyval').getAllKeys()
    keys.onerror = () => reject(keys.error)
    keys.onsuccess = () => resolve(keys.result.map(String).filter((key) => key.startsWith('ripple:resume:')))
  }
})

/*
 * An engine that starts again still holds a torrent that had found nobody. Resume data is written as a page
 * goes and as the VPN changes, and a magnet has no directory in the browser's storage until its first write:
 * the next engine read the one without the other as storage the browser had cleared, and stopped the torrent.
 */
test('a magnet that has found nobody is still looked for by the engine a reload starts', async ({ browser, baseURL }) => {
  test.setTimeout(180_000)
  const infoHash = 'b'.repeat(40)
  const { page, errors } = await visitor(await browser.newContext(), baseURL!)
  await add(page, `magnet:?xt=urn:btih:${infoHash}&tr=${encodeURIComponent(`ws://ripple-tracker.test:${tracker.port}`)}`)
  await expect.poll(async () => (await row(page, infoHash))?.noPeersSince, { timeout: 30_000 }).toBeGreaterThan(0)
  const asked = tracker.seen.announces

  // what a page asks of its engine as it goes, and a change of the VPN before it replaces one
  await page.evaluate(() => (window as any).__engine.postMessage({ type: 'flush-resume' }))
  await expect
    .poll(() => page.evaluate(resumeKeys), { timeout: 15_000, message: 'no resume data was written, so the reload below proves nothing' })
    .toEqual([`ripple:resume:${infoHash}`])

  await page.reload()
  await expect
    .poll(async () => (await row(page, infoHash))?.state, { timeout: 60_000, message: 'the engine the reload started does not hold the magnet' })
    .toBe(2)
  await expect(page.locator('.torrent .badge')).toHaveText('Downloading')
  await expect.poll(() => tracker.seen.announces, { timeout: 30_000, message: 'the new engine never asked the tracker' }).toBeGreaterThan(asked)
  expect((await seen(page)).fatal).toEqual([])
  expect(errors).toEqual([])
})

/*
 * A torrent a person made from a folder of their own is in no engine by itself: its page hands it over, once for
 * each engine. A change of the VPN is a new engine, and a page that remembered the handing over left the torrent
 * out of the library and shared with nobody until a reload.
 */
test('a torrent made from a folder is still listed and shared after the VPN is switched, each way', async ({ browser, baseURL }) => {
  test.setTimeout(300_000)
  const { page, errors } = await visitor(await browser.newContext(), baseURL!)
  const infoHash = await seed(page, `ws://ripple-tracker.test:${tracker.port}`)
  await expect(page.locator('.torrent')).toHaveCount(1)
  const vpn = page.locator('.stats .stat.vpn')

  // on, where no relay is in reach and the engine starts all the same, then off again
  for (const transport of ['relay', 'direct']) {
    await vpn.click()
    if (transport === 'direct') await page.getByRole('dialog').getByRole('button', { name: 'Turn off' }).click()
    // the rows read below are the new engine's from its first word on
    await expect.poll(async () => (await seen(page)).transports.at(-1), { timeout: 90_000, message: `the engine never followed to ${transport}` }).toBe(transport)
    await expect
      .poll(async () => (await row(page, infoHash))?.state, { timeout: 60_000, message: `the engine on ${transport} was not handed the torrent` })
      .toBe(5)
    await expect(page.locator('.torrent')).toHaveCount(1)
  }
  expect((await seen(page)).transports).toEqual(['direct', 'relay', 'direct'])
  await expect.poll(() => tracker.peers(), { timeout: 30_000, message: 'the torrent is not announced again' }).toBe(1)

  // Its link gives a friend the whole folder in one go. An engine with no piece left to ask for drops its seeds, and this
  // one comes back a minute later, so a save that wanted one file at a time took a minute for each.
  const friend = await visitor(await browser.newContext(), baseURL!)
  await friend.page.addInitScript(() => { delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker })
  const magnet = `magnet:?xt=urn:btih:${infoHash}&tr=${encodeURIComponent(`ws://ripple-tracker.test:${tracker.port}`)}`
  await friend.page.goto(`/download?${new URLSearchParams({ magnet: btoa(magnet) })}`)
  const saving = friend.page.waitForEvent('download', { timeout: 60_000 })
  await friend.page.getByRole('button', { name: `Download ${PHOTOS + 1} files as .zip` }).click({ timeout: 60_000 })
  const finished = (await saving).path().then(async (file) => (await stat(file)).size)
  await expect.poll(() => Promise.race([finished, 0]), { timeout: 45_000, message: 'the folder never came whole' })
    .toBeGreaterThan(FILE.bytes + PHOTOS * 40_000)

  for (const each of [page, friend.page]) expect((await seen(each)).fatal).toEqual([])
  expect([...errors, ...friend.errors]).toEqual([])
})

// THE CONTROL of the readouts above: the same page with the VPN on, and a relay this machine cannot reach
test('with the VPN on and no relay in reach, the switch says so and the strip keeps its inbound and DHT readouts', async ({ browser, baseURL }) => {
  test.setTimeout(120_000)
  const relayed = await visitor(await browser.newContext(), baseURL!, 'on')
  await add(relayed.page, `magnet:?xt=urn:btih:${'d'.repeat(40)}`)
  await expect(relayed.page.locator('.stats .readouts .stat', { hasText: 'Inbound' })).toHaveCount(1, { timeout: 60_000 })
  // with no relay in reach the DHT finds nobody
  await expect(relayed.page.locator('.stats .readouts .stat.dht strong')).toHaveText('0')
  const vpn = relayed.page.locator('.stats .stat.vpn')
  await expect(vpn).toHaveAttribute('aria-checked', 'true')
  await expect(vpn.locator('strong')).not.toHaveText('Off')
  await expect(vpn).toHaveClass(/error/)
  expect((await seen(relayed.page)).transports).toEqual(['relay'])
  expect(tracker.seen.announces, 'an engine behind the relay opened a tracker from the browser').toBe(0)
})

const SENTENCE = 'Peers and trackers of every running torrent will see your IP address.'
const COUNTRY = 'In your country, sharing copyrighted files this way can lead to a demand for money.'

/*
 * What a person does, start to end: the library with the VPN on, the switch pressed and the warning confirmed, a
 * magnet a WebRTC seeder holds added and seen complete, and the VPN switched back on. The device is in a listed
 * country, so the warning carries its second sentence.
 */
test('on the library, the VPN is switched off after its warning, a torrent a WebRTC seeder holds arrives, and it is switched back on', async ({ browser, baseURL }) => {
  test.setTimeout(300_000)
  const url = `ws://ripple-tracker.test:${tracker.port}`
  const seeder = await visitor(await browser.newContext(), baseURL!)
  const infoHash = await seed(seeder.page, url)
  await expect.poll(() => tracker.peers(), { timeout: 30_000, message: 'the seeder never announced' }).toBe(1)
  expect((await seen(seeder.page)).made, 'a swarm with nobody in it costs no connection').toBe(0)

  const { page, errors } = await visitor(await browser.newContext({ timezoneId: 'Europe/Berlin' }), baseURL!, 'on')
  const vpn = page.getByRole('switch', { name: /^VPN/ })
  await expect(vpn).toHaveAttribute('aria-checked', 'true')
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('ripple:vpn')))).toEqual([])

  // cancelled first: nothing changes, and no connection is made
  await vpn.click()
  const warning = page.getByRole('dialog')
  await expect(warning.locator('p')).toHaveText([SENTENCE, COUNTRY])
  await expect(warning.getByRole('checkbox', { name: 'Remember this decision' })).not.toBeChecked()
  await warning.getByRole('button', { name: 'Cancel' }).click()
  await expect(warning).toHaveCount(0)
  await expect(vpn).toHaveAttribute('aria-checked', 'true')
  expect(await page.evaluate(() => localStorage.getItem('ripple:vpn'))).toBeNull()

  await vpn.click()
  await warning.getByRole('button', { name: 'Turn off' }).click()
  await expect(warning).toHaveCount(0)
  // drawn from the choice at once, and the word once the engine has followed
  await expect(vpn).toHaveAttribute('aria-checked', 'false')
  await expect(vpn.locator('strong')).toHaveText('Off', { timeout: 60_000 })
  expect((await seen(page)).transports.at(-1)).toBe('direct')
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('ripple:vpn')))).toEqual(['ripple:vpn'])

  await add(page, `magnet:?xt=urn:btih:${infoHash}&tr=${encodeURIComponent(url)}`)
  // every piece passed its hash in the engine, or the progress would be short of 1
  await expect
    .poll(async () => (await row(page, infoHash))?.progress, { timeout: 120_000, message: 'the file never arrived' })
    .toBe(1)
  await expect(page.locator('.torrent .badge')).toHaveText('Seeding')
  await expect.poll(async () => (await row(seeder.page, infoHash))!.upload, { timeout: 15_000 }).toBeGreaterThanOrEqual(FILE.bytes)
  // over a connection the tracker introduced and each page made itself
  expect(tracker.seen.offers).toBeGreaterThan(0)
  expect(tracker.seen.answers).toBeGreaterThan(0)
  for (const each of [seeder.page, page]) expect((await seen(each)).made).toBeGreaterThan(0)

  // back on asks nothing, and the engine follows once no page's work needs it, as this one's does here (src/utils/page-work.ts).
  // Until it has, peers still see the address, and the switch stays drawn off
  await page.evaluate(() => new Promise<void>((saving) => {
    void navigator.locks.request('ripple:page-work', { mode: 'shared' }, () => new Promise<void>((saved) => { Object.assign(window, { __saved: saved }); saving() }))
  }))
  await vpn.click()
  await expect(warning).toHaveCount(0)
  await expect(vpn.locator('strong')).toHaveText('Waiting')
  await expect(vpn).toHaveAttribute('aria-checked', 'false')
  await page.evaluate(() => (window as unknown as { __saved: () => void }).__saved())
  await expect.poll(async () => (await seen(page)).transports.at(-1), { timeout: 60_000, message: 'no engine behind the relay took over' }).toBe('relay')
  await expect(vpn).toHaveAttribute('aria-checked', 'true')
  // no relay is in reach of this machine, and the switch says that rather than Off
  await expect(vpn.locator('strong')).toHaveText(/Unreachable|Reconnecting/, { timeout: 60_000 })
  expect(await page.evaluate(() => localStorage.getItem('ripple:vpn'))).toBeNull()

  // the torrent came through both changes of engine, whole
  await expect(page.locator('.torrent')).toHaveCount(1)
  await expect.poll(async () => (await row(page, infoHash))?.progress, { timeout: 60_000 }).toBe(1)
  expect(engines(page), 'an engine worker was left behind').toHaveLength(1)
  expect((await seen(page)).fatal).toEqual([])
  expect(errors).toEqual([])
  expect(seeder.errors).toEqual([])
})

/*
 * The switch itself, as it reaches an engine: the stored choice changes 20 times in a row, from a tab that only
 * borrows the engine, while the engine's tab downloads from the seeder, held to a speed that leaves most of the
 * file to come. Each change the engine's tab catches replaces its worker, so engines are ended while they start,
 * restore the torrent, announce and connect. The last change leaves the VPN off, and the rest of the file arrives.
 */
test('20 changes of the VPN in a row from another tab, while peers connect, leave one engine and the torrent', async ({ browser, baseURL }) => {
  test.setTimeout(300_000)
  const url = `ws://ripple-tracker.test:${tracker.port}`
  const seeder = await visitor(await browser.newContext(), baseURL!)
  const infoHash = await seed(seeder.page, url)

  const context = await browser.newContext()
  const engine = await visitor(context, baseURL!)
  await expect.poll(async () => (await seen(engine.page)).transports, { timeout: 60_000 }).toEqual(['direct'])
  const borrower = await visitor(context, baseURL!)
  await expect.poll(async () => (await seen(borrower.page)).transports, { timeout: 60_000, message: 'the second tab never heard the engine' }).toEqual(['direct'])
  expect(engines(borrower.page), 'the second tab started an engine of its own').toHaveLength(0)

  // the 6 MB take 40 s
  await limitDownload(engine.page, 150)

  await add(engine.page, `magnet:?xt=urn:btih:${infoHash}&tr=${encodeURIComponent(url)}`)
  await expect.poll(async () => (await row(engine.page, infoHash))?.progress, { timeout: 60_000, message: 'nothing arrived before the changes' }).toBeGreaterThan(0)
  const before = (await row(engine.page, infoHash))!.progress
  expect(before, 'the file was already here, so nothing was connecting during the changes').toBeLessThan(0.6)

  // some within a step of the engine's tab, some long enough for an engine to announce and be answered
  const gaps = [0, 50, 150, 400, 900, 30, 250, 1_500, 80, 600]
  for (let i = 0; i < 20; i++) {
    await borrower.page.evaluate((off) => {
      if (off) localStorage.setItem('ripple:vpn', 'off')
      else localStorage.removeItem('ripple:vpn')
    }, i % 2 === 1)
    await borrower.page.waitForTimeout(gaps[i % gaps.length]!)
  }

  // the limit has done its part, and the rest of the file would take half a minute under it
  await engine.page.locator('footer .controls button:has-text("down")').click()
  const limit = engine.page.getByRole('dialog')
  await limit.getByRole('checkbox').check()
  await limit.getByRole('button', { name: 'Remove limit' }).click()
  await expect
    .poll(async () => (await row(engine.page, infoHash))?.progress, { timeout: 180_000, message: 'the file never arrived after the changes' })
    .toBe(1)
  for (const { page, errors } of [engine, borrower]) {
    const told = await seen(page)
    expect(told.transports.at(-1), 'the last change turned the VPN off').toBe('direct')
    expect(told.rows.map((r) => r.infoHash), 'the torrent is gone from a tab').toEqual([infoHash])
    await expect(page.locator('.torrent')).toHaveCount(1)
    expect(told.fatal).toEqual([])
    expect(errors).toEqual([])
  }
  const started = (await seen(engine.page)).engines
  console.log(`[vpn-off] 20 changes started ${started} engines in the engine's tab`)
  expect(started, 'the changes were all folded into one, so no engine was replaced while it started').toBeGreaterThan(4)
  expect((await seen(borrower.page)).engines, 'the tab that borrows the engine started one').toBe(0)
  expect([...engines(engine.page), ...engines(borrower.page)], 'an engine worker was left behind').toHaveLength(1)
  expect((await seen(seeder.page)).fatal).toEqual([])
})

/*
 * A file saved from its link comes whole, whatever happens to the engine that reads it: the tab that runs it closes,
 * the VPN goes on, where nobody has the file, and off again. Each is another engine, which gives the torrent a number of
 * its own. A save used to end with its engine, and so held back a change of the VPN for its whole length, which is for
 * good when nobody has the file.
 */
test('a file being saved comes whole, though the tab that runs the engine closes and the VPN is switched', async ({ browser, baseURL }) => {
  test.setTimeout(300_000)
  // more than the 8 MiB that a save reads at a time
  const file = { ...FILE, bytes: 12_000_000 }
  const url = `ws://ripple-tracker.test:${tracker.port}`
  const seeder = await visitor(await browser.newContext(), baseURL!, 'off', file)
  const infoHash = await seed(seeder.page, url)
  const film = await seeder.page.evaluate(async (name) => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('ripple-vpn-off')
    const sum = await crypto.subtle.digest('SHA-256', await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer())
    return [...new Uint8Array(sum)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  }, file.name)

  const context = await browser.newContext()
  const library = await visitor(context, baseURL!)
  await expect.poll(async () => (await seen(library.page)).transports, { timeout: 60_000 }).toEqual(['direct'])
  // 30 s for all of it, and the last read has 9 of them
  await limitDownload(library.page, 400)

  const { page, errors } = await visitor(context, baseURL!)
  const saved = page.waitForEvent('download', { timeout: 240_000 })
    .then(async (download) => createHash('sha256').update(await readFile(await download.path())).digest('hex'))
    .catch((error: unknown) => `the browser's download failed: ${error}`)
  const state = () => Promise.race([
    saved, page.locator('.failure').textContent({ timeout: 0 }).catch(() => 'the page is gone'), new Promise((resolve) => { setTimeout(resolve, 100, 'still saving') }),
  ])
  const magnet = `magnet:?xt=urn:btih:${infoHash}&tr=${encodeURIComponent(url)}`
  await page.goto(`/download?${new URLSearchParams({ magnet: btoa(magnet), fileIndex: '0' })}`)
  await page.locator('button.cta').click({ timeout: 60_000 })
  await expect.poll(async () => (await row(page, infoHash))?.progress, { timeout: 90_000, message: 'the last read was never reached' }).toBeGreaterThan(0.72)
  expect(engines(page), 'the page that saves runs the engine, so closing the other proves nothing').toHaveLength(0)

  await library.page.close()
  await expect.poll(() => engines(page).length, { timeout: 60_000, message: 'no engine took over' }).toBe(1)
  const vpn = page.getByRole('switch', { name: /^VPN/ })
  await vpn.click()
  await expect.poll(async () => (await seen(page)).transports.at(-1), { timeout: 30_000, message: 'the engine never followed the switch' }).toBe('relay')
  await vpn.click()
  await page.getByRole('dialog').getByRole('button', { name: 'Turn off' }).click()
  await expect.poll(async () => (await seen(page)).transports.at(-1), { timeout: 30_000, message: 'the engine never followed the switch back' }).toBe('direct')
  expect(await state(), 'the file was in before the last engine started, or the save has ended').toBe('still saving')

  await expect.poll(state, { timeout: 120_000 }).toBe(film)
  await expect(page.getByText(`Saved ${file.name}`)).toBeVisible()
  expect((await seen(page)).fatal).toEqual([])
  expect(errors).toEqual([])
})
