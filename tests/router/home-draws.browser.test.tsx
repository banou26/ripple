import type { TorrentSnapshot } from '../../src/torrent/client'

import { Profiler } from 'react'
import { expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'

/** How often the library page draws, on a made-up engine: once for each update, and a save draws its own row alone. */

const MiB = 1 << 20
const HASHES = ['a'.repeat(40), 'b'.repeat(40)] as const
const film = (handle: number, downloadRate: number): TorrentSnapshot => ({
  handle, magnet: `magnet:?xt=urn:btih:${HASHES[handle - 1]}&dn=Film${handle}`,
  files: { storageIndex: handle, pieceLength: MiB, numPieces: 40, totalSize: 40 * MiB, contentSize: 40 * MiB, files: [{ path: `Film${handle}.mkv`, size: 40 * MiB, offset: 0, pad: false }] },
  status: { state: 5, progress: 1, totalDone: 40 * MiB, totalWanted: 40 * MiB, totalWantedDone: 40 * MiB, downloadRate, uploadRate: 0, numPeers: 0, numSeeds: 0, paused: false, flags: 0, activeSeconds: 0, seedingSeconds: 0, savePath: '/dl/' + HASHES[handle - 1] },
  bitfield: { numPieces: 40, pieceLength: MiB, length: 40 * MiB, pieces: new Uint8Array(5).fill(255) },
  recovery: null, userPaused: false, displayDownloadRate: downloadRate,
} as unknown as TorrentSnapshot)

const heard: Record<string, Set<(value: unknown) => void>> = {}
let engine: TorrentSnapshot[] | null = null
const methods: Record<string, unknown> = {
  owns: () => false,
  // with what the engine said last, at once
  onState: (cb: (value: unknown) => void) => { (heard.onState ??= new Set()).add(cb); if (engine) cb(engine); return () => { heard.onState!.delete(cb) } },
  read: async (_handle: number, _file: number, _offset: number, length: number) => { await new Promise((resolve) => setTimeout(resolve, 20)); return new Uint8Array(length) },
}
const client = new Proxy({}, {
  get: (_, key: string) => methods[key] ??= key.startsWith('on')
    ? (cb: (value: unknown) => void) => { (heard[key] ??= new Set()).add(cb); return () => { heard[key]!.delete(cb) } }
    : () => Promise.resolve(),
})
vi.mock('../../src/torrent/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/client')>()),
  getTorrentClient: () => client, runningTorrentClient: () => null,
}))
// a row asks for its picture each time it draws
const drawn: Record<string, number> = {}
vi.mock('../../src/torrent/use-thumbnails', () => ({
  useThumbnail: (hash: string) => { drawn[hash] = (drawn[hash] ?? 0) + 1; return null },
  useThumbnailGeneration: () => {},
}))
const { default: Home } = await import('../../src/router/home')

const settled = () => new Promise((resolve) => setTimeout(resolve, 200))

it('draws the page once for each engine update, and a save draws its own row alone', async () => {
  let draws = 0
  const update = (rate: number) => { engine = [film(1, rate), film(2, rate)]; for (const cb of heard.onState ?? []) cb(engine) }
  await render(<IntlRoot><MemoryRouter><Profiler id="home" onRender={() => { draws++ }}><Home/></Profiler></MemoryRouter></IntlRoot>)
  update(0)
  await expect.poll(() => document.querySelectorAll('.torrent').length).toBe(2)
  await settled()

  // the least of four, as FKN's answer on the account draws too and may land within one
  const each: number[] = []
  for (const rate of [1000, 2000, 3000, 4000]) { draws = 0; update(rate); await settled(); each.push(draws) }
  expect(Math.min(...each)).toBeGreaterThanOrEqual(1)
  // the readouts' line looks at its own width after each draw, which is one more
  expect(Math.min(...each)).toBeLessThanOrEqual(2)

  Object.assign(window, { showSaveFilePicker: async () => ({ createWritable: async () => ({ write: async () => {}, close: async () => {}, abort: async () => {} }) }) })
  for (const hash of HASHES) drawn[hash] = 0
  document.querySelector<HTMLElement>('button[aria-label^="Save Film1"]')!.click()
  await expect.poll(() => drawn[HASHES[0]], { timeout: 5000 }).toBeGreaterThan(4)
  await settled()
  expect(drawn[HASHES[1]], 'the other row was drawn for a save that is not its own').toBe(0)
})
