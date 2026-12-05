/*
 * Deleting one file of a torrent, against the real engine and the built page. Three files of 2.5, 3 and 2.5 pieces of
 * 16 KiB, so b.bin shares piece 2 with a.bin and piece 5 with c.bin. Every byte is placed in browser storage before
 * the add, so the torrent finishes as a seed with no peer and no transfer: headless.
 *
 * Deleting b keeps its part of piece 2 at the head of b.bin and moves its part of piece 5 into a parts file, so a and
 * c stay whole, and the torrent stops being a seed. A Force recheck hashes every piece from disk, so it reads 100% for
 * a and c only if those two places hold the shared bytes exactly.
 */
import { createHash } from 'node:crypto'

import { expect, test } from './offline'

const PIECE = 16_384
const NAME = 'Trio'

const bencode = (value: unknown): Buffer => {
  if (typeof value === 'number') return Buffer.from(`i${value}e`)
  if (typeof value === 'string' || Buffer.isBuffer(value)) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value)
    return Buffer.concat([Buffer.from(`${bytes.length}:`), bytes])
  }
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(bencode), Buffer.from('e')])
  const record = value as Record<string, unknown>
  return Buffer.concat([Buffer.from('d'), ...Object.keys(record).sort().flatMap((key) => [bencode(key), bencode(record[key])]), Buffer.from('e')])
}

// bytes that differ from one offset to the next, so a byte read from the wrong place shows
const FILES = [
  { path: 'a.bin', size: 2.5 * PIECE, seed: 3 },
  { path: 'b.bin', size: 3 * PIECE, seed: 5 },
  { path: 'c.bin', size: 2.5 * PIECE, seed: 7 },
].map((f) => ({ ...f, bytes: Buffer.from(Array.from({ length: f.size }, (_, i) => (i * 31 + f.seed) % 251)) }))
const B = FILES[1]!.bytes
const HEAD = 0.5 * PIECE
const TAIL = 2.5 * PIECE

const all = Buffer.concat(FILES.map((f) => f.bytes))
const pieces: Buffer[] = []
for (let at = 0; at < all.length; at += PIECE) pieces.push(createHash('sha1').update(all.subarray(at, at + PIECE)).digest())
const INFO = { name: NAME, 'piece length': PIECE, pieces: Buffer.concat(pieces), files: FILES.map((f) => ({ length: f.size, path: [f.path] })) }
const INFO_HASH = createHash('sha1').update(bencode(INFO)).digest('hex')

test('deleting a file keeps what the others share, stops seeding, and passes a recheck', async ({ page }) => {
  test.setTimeout(180_000)
  await page.addInitScript(() => {
    const w = window as any
    try { localStorage.setItem('ripple:demo-seeded', '1') } catch { /* private mode */ }
    w.__states = {}
    const Original = window.Worker
    window.Worker = class extends Original {
      constructor (url: string | URL, options?: WorkerOptions) {
        super(url, options)
        this.addEventListener('message', (event: MessageEvent) => {
          if (event.data?.type !== 'state') return
          for (const t of event.data.torrents ?? []) w.__states[String(t.magnet ?? '').toLowerCase()] = t.status?.state ?? null
        })
      }
    }
  })
  /** libtorrent's state of the torrent as the engine last reported it: 5 is seeding, 4 finished. */
  const state = () => page.evaluate((hash) => Object.entries((window as any).__states as Record<string, number | null>)
    .find(([magnet]) => magnet.includes(hash))?.[1], INFO_HASH)
  /** Each file's size and bytes under the torrent's directory in browser storage, null where one is locked or absent. */
  const stored = (path: string) => page.evaluate(async (path) => {
    let dir = await navigator.storage.getDirectory()
    const parts = path.split('/')
    const name = parts.pop()!
    try {
      for (const part of parts) dir = await dir.getDirectoryHandle(part)
      return [...new Uint8Array(await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer())]
    } catch { return null }
  }, `dl/${INFO_HASH}/${path}`)

  await page.goto('/')
  await page.locator('input[type=file][accept*=".torrent"]').waitFor({ state: 'attached', timeout: 30_000 })
  // a .torrent add saves under `/dl/<infoHash>`, where its first check finds them
  await page.evaluate(async ({ hash, name, files }) => {
    const dl = await (await navigator.storage.getDirectory()).getDirectoryHandle('dl', { create: true })
    const dir = await (await dl.getDirectoryHandle(hash, { create: true })).getDirectoryHandle(name, { create: true })
    for (const { path, bytes } of files) {
      const writable = await (await dir.getFileHandle(path, { create: true })).createWritable()
      await writable.write(new Uint8Array(bytes))
      await writable.close()
    }
  }, { hash: INFO_HASH, name: NAME, files: FILES.map(({ path, bytes }) => ({ path, bytes: [...bytes] })) })
  await page.locator('input[type=file][accept*=".torrent"]').setInputFiles({ name: `${NAME}.torrent`, mimeType: 'application/x-bittorrent', buffer: bencode({ info: INFO }) })
  await expect.poll(state, { timeout: 60_000, message: 'the torrent never finished its check as a seed' }).toBe(5)

  const dock = page.getByRole('region', { name: `Details for ${NAME}` })
  // a click on the name before the page has drawn its row can go nowhere, so it is made again until the panel opens
  const open = async () => {
    await expect(async () => {
      if (!await dock.isVisible()) await page.locator('strong', { hasText: new RegExp(`^${NAME}$`) }).first().click()
      await expect(dock).toBeVisible({ timeout: 2_000 })
    }).toPass({ timeout: 30_000 })
    await dock.getByRole('button', { name: /^Content/ }).click({ timeout: 10_000 })
  }
  const row = (path: string) => dock.locator('.row.file', { hasText: path })
  const percents = () => Promise.all(FILES.map(({ path }) => row(path).locator('.num').first().innerText()))
  const card = page.locator('.torrent', { hasText: NAME }).first()
  await expect(card.locator('.badge')).toHaveText('Seeding')
  await expect(card.locator('button.temp.incomplete')).toHaveCount(0)
  await open()
  await expect.poll(percents, { timeout: 15_000 }).toEqual(['100%', '100%', '100%'])

  await row('b.bin').getByRole('button', { name: 'Delete', exact: true }).click()
  const asked = page.getByRole('dialog').last()
  await expect(asked.getByRole('heading')).toHaveText(/^Delete ⁨?b\.bin⁩?\?$/u)
  await expect(asked).toContainText('This deletes the 32.8 kB already downloaded.')
  await expect(asked.getByRole('checkbox'), 'a delete must never be remembered').toHaveCount(0)
  await asked.getByRole('button', { name: 'Delete', exact: true }).click()

  // b keeps half of piece 2 and half of piece 5, a third of it
  await expect.poll(percents, { timeout: 15_000 }).toEqual(['100%', '33%', '100%'])
  await expect.poll(state, { timeout: 15_000, message: 'the torrent still reads as a seed with a file deleted' }).toBe(4)
  await expect(row('b.bin').locator('input[type=checkbox]')).not.toBeChecked()
  // the row keeps "Seeding" and adds an "Incomplete" tag whose tooltip explains how to get the rest back
  await expect(card.locator('.badge')).toHaveText('Seeding')
  const incomplete = card.locator('button.temp.incomplete')
  await expect(incomplete).toBeVisible()
  await expect(incomplete).toHaveText('Incomplete')
  await expect(incomplete).toHaveAttribute('data-tooltip-content', 'Not all of this torrent is downloaded. Open options to download the rest.')
  await incomplete.hover()
  await expect(page.locator('#ripple-hint')).toContainText('Not all of this torrent is downloaded. Open options to download the rest.')
  // the bytes are gone once the browser storage it is charged reads a, c and the two parts of b
  await dock.getByRole('button', { name: /^General/ }).click()
  await expect(dock.locator('.fact', { hasText: 'Browser storage' })).toContainText('98.3 kB', { timeout: 20_000 })

  await page.reload()
  await open()
  await expect.poll(percents, { timeout: 30_000 }).toEqual(['100%', '33%', '100%'])
  expect(await state()).toBe(4)
  await expect(card.locator('.badge')).toHaveText('Seeding')
  await expect(card.locator('button.temp.incomplete')).toBeVisible()
  // read once the engine holds no handle on them, as after a load that has checked nothing
  await expect.poll(() => stored(`${NAME}/b.bin`), { timeout: 15_000 }).toEqual([...B.subarray(0, HEAD)])
  expect(await stored(`.ripple-parts/1-${TAIL}`)).toEqual([...B.subarray(TAIL)])
  expect(await stored(`${NAME}/a.bin`)).toEqual([...FILES[0]!.bytes])
  expect(await stored(`${NAME}/c.bin`)).toEqual([...FILES[2]!.bytes])

  // clicking Incomplete opens Options with Download all files and Delete local files
  await card.locator('button.temp.incomplete').click()
  const opts = page.getByRole('dialog').last()
  await expect(opts.getByRole('button', { name: 'Download all files' })).toBeVisible()
  await expect(opts.getByRole('button', { name: /Delete local files/ })).toBeVisible()
  await opts.getByRole('button', { name: 'Download all files' }).click()
  await expect(row('b.bin').locator('input[type=checkbox]')).toBeChecked()
  await expect.poll(state, { timeout: 15_000 }).toBe(3)

  // Delete local files frees OPFS bytes while leaving the torrent in the library as Files missing
  await page.getByRole('button', { name: `Options for ${NAME}`, exact: true }).first().click()
  await page.getByRole('dialog').last().getByRole('button', { name: /Delete local files/ }).click()
  const confirmDelete = page.getByRole('dialog').last()
  await expect(confirmDelete.getByRole('heading')).toHaveText(`Delete local files for ${NAME}?`)
  await expect(confirmDelete).toContainText('You can download it again later.')
  await confirmDelete.getByRole('button', { name: 'Delete local files', exact: true }).click()
  await expect(card.locator('.badge')).toHaveText('Files missing', { timeout: 15_000 })
  await expect(card.getByRole('button', { name: `Download ${NAME}`, exact: true })).toBeVisible()
  await expect.poll(() => stored(`${NAME}/a.bin`), { timeout: 15_000 }).toBeNull()

  await page.reload()
  await expect(card.locator('.badge')).toHaveText('Files missing', { timeout: 30_000 })
  await expect(card.getByRole('button', { name: `Download ${NAME}`, exact: true })).toBeVisible()
})

test('deleting a file keeps shared pieces valid across a recheck', async ({ page }) => {
  test.setTimeout(180_000)
  await page.addInitScript(() => {
    const w = window as any
    try { localStorage.setItem('ripple:demo-seeded', '1') } catch { /* private mode */ }
    w.__states = {}
    const Original = window.Worker
    window.Worker = class extends Original {
      constructor (url: string | URL, options?: WorkerOptions) {
        super(url, options)
        this.addEventListener('message', (event: MessageEvent) => {
          if (event.data?.type !== 'state') return
          for (const t of event.data.torrents ?? []) w.__states[String(t.magnet ?? '').toLowerCase()] = t.status?.state ?? null
        })
      }
    }
  })
  const state = () => page.evaluate((hash) => Object.entries((window as any).__states as Record<string, number | null>)
    .find(([magnet]) => magnet.includes(hash))?.[1], INFO_HASH)
  await page.goto('/')
  await page.locator('input[type=file][accept*=".torrent"]').waitFor({ state: 'attached', timeout: 30_000 })
  await page.evaluate(async ({ hash, name, files }) => {
    const dl = await (await navigator.storage.getDirectory()).getDirectoryHandle('dl', { create: true })
    const dir = await (await dl.getDirectoryHandle(hash, { create: true })).getDirectoryHandle(name, { create: true })
    for (const { path, bytes } of files) {
      const writable = await (await dir.getFileHandle(path, { create: true })).createWritable()
      await writable.write(new Uint8Array(bytes))
      await writable.close()
    }
  }, { hash: INFO_HASH, name: NAME, files: FILES.map(({ path, bytes }) => ({ path, bytes: [...bytes] })) })
  await page.locator('input[type=file][accept*=".torrent"]').setInputFiles({ name: `${NAME}.torrent`, mimeType: 'application/x-bittorrent', buffer: bencode({ info: INFO }) })
  await expect.poll(state, { timeout: 60_000 }).toBe(5)

  const dock = page.getByRole('region', { name: `Details for ${NAME}` })
  await expect(async () => {
    if (!await dock.isVisible()) await page.locator('strong', { hasText: new RegExp(`^${NAME}$`) }).first().click()
    await expect(dock).toBeVisible({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
  await dock.getByRole('button', { name: /^Content/ }).click({ timeout: 10_000 })
  const row = (path: string) => dock.locator('.row.file', { hasText: path })
  const percents = () => Promise.all(FILES.map(({ path }) => row(path).locator('.num').first().innerText()))
  await expect.poll(percents, { timeout: 15_000 }).toEqual(['100%', '100%', '100%'])

  await row('b.bin').getByRole('button', { name: 'Delete', exact: true }).click()
  await page.getByRole('dialog').last().getByRole('button', { name: 'Delete', exact: true }).click()
  await expect.poll(percents, { timeout: 15_000 }).toEqual(['100%', '33%', '100%'])
  await expect.poll(state, { timeout: 15_000 }).toBe(4)

  // THE CONTROL: a byte of a's first piece changed on disk, which only a recheck that reads the disk sees
  await page.evaluate(async ({ hash, name }) => {
    const dl = await (await navigator.storage.getDirectory()).getDirectoryHandle('dl')
    const file = await (await (await dl.getDirectoryHandle(hash)).getDirectoryHandle(name)).getFileHandle('a.bin')
    const writable = await file.createWritable({ keepExistingData: true })
    await writable.write({ type: 'write', position: 0, data: new Uint8Array([255]) })
    await writable.close()
  }, { hash: INFO_HASH, name: NAME })
  await page.getByRole('button', { name: `Options for ${NAME}`, exact: true }).first().click()
  await page.getByRole('dialog').last().getByRole('button', { name: 'Force recheck', exact: true }).click()
  // a loses its first piece, and b and c keep the two pieces read from b's head and its parts file
  await expect.poll(percents, { timeout: 60_000, message: 'a recheck dropped a piece b shares' }).toEqual(['60%', '33%', '100%'])
  await expect.poll(state, { timeout: 15_000 }).not.toBe(5)
})
