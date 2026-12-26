// While the page says that torrents wait for Wi-Fi, one runs only for somebody, or by a Start its person gave it there.
import type { Persisted } from '../../src/torrent/library'
import type { TorrentSnapshot } from '../../src/torrent/worker-report'

import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { jumpingTime } from '../faster-time'
import { installWorkerGlobals } from '../utils/worker-rig'

jumpingTime()

const MiB = 1024 * 1024
const CHECKING = 1
const DOWNLOADING = 3
const SEEDING = 5

type Fake = { state: number, paused: boolean, autoManaged: boolean, listed: boolean }
const torrents = vi.hoisted(() => new Map<number, Fake>())
const store = vi.hoisted(() => {
  const entry = (letter: string, over: Partial<Persisted> = {}): Persisted => ({
    infoHash: letter.repeat(40), magnet: `magnet:?xt=urn:btih:${letter.repeat(40)}`, savePath: `/dl/${letter.repeat(40)}`,
    addedAt: 1, started: true, ephemeral: false, ...over,
  })
  return new Map<string, unknown>([
    // started on mobile data before the page was loaded again
    ['ripple:torrents', [entry('a'), entry('b', { overMobile: true }), entry('c'), entry('d', { paused: true })]],
  ])
})
const [FILM, STARTED, FINISHED, PAUSED] = [1, 2, 3, 4] as const

const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
let saveMs = 0
const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession, DOWNLOADING: status } = await import('../utils/worker-rig')
  const layout = {
    storageIndex: 0, pieceLength: MiB, numPieces: 4, totalSize: 4 * MiB, contentSize: 4 * MiB,
    files: [{ path: 'film.mp4', offset: 0, size: 4 * MiB, pad: false }],
  }
  return {
    createSession: async () => fakeSession({
      addMagnet: () => {
        const h = torrents.size + 1
        torrents.set(h, { state: h === FINISHED ? SEEDING : DOWNLOADING, paused: false, autoManaged: true, listed: h < 5 })
        return h
      },
      status: (h: number) => {
        const { state, paused, autoManaged } = torrents.get(h)!
        return { ...status, state, paused, autoManaged }
      },
      files: (h: number) => (torrents.get(h)?.listed ? layout : null),
      read: async () => { await after(2_000); return new Uint8Array(1) },
      setStreamWindow: () => true,
      clearStreamWindow: () => {},
      forceRecheck: (h: number) => { Object.assign(torrents.get(h)!, { state: CHECKING, paused: false, autoManaged: true }) },
      saveResumeData: async () => { await after(saveMs); return new Uint8Array([1]) },
      pauseTorrent: (h: number) => { Object.assign(torrents.get(h)!, { paused: true, autoManaged: false }) },
      resumeTorrent: (h: number) => { Object.assign(torrents.get(h)!, { paused: false, autoManaged: true }) },
      setFlags: (h: number, flags: number, mask: number) => {
        if (mask & 16) torrents.get(h)!.paused = !!(flags & 16)
        if (mask & 32) torrents.get(h)!.autoManaged = !!(flags & 32)
      },
    }),
    PRIORITY: { skip: 0 },
    TORRENT_FLAG: { seedMode: 1, uploadMode: 2, paused: 16, autoManaged: 32, sequentialDownload: 512 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({ usageOf: async () => 0, usageOfStorage: async () => 0, refusedFile: () => undefined }),
}))
vi.mock('idb-keyval', () => ({
  get: async (key: string) => store.get(key),
  set: async (key: string, value: unknown) => { store.set(key, value) },
  del: async (key: string) => { store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
}))

const runs = (h: number) => !torrents.get(h)!.paused
const running = () => [...torrents.keys()].filter(runs)
const allowed = () => (store.get('ripple:torrents') as Persisted[]).filter((e) => e.overMobile).map((e) => e.infoHash[0])
const waits = async (on: boolean) => { rig.send({ type: 'wait-for-wifi', on }); await after(1_100) }

beforeAll(async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  await after(1_100)
})
afterEach(() => { expect([...rig.of('worker-error'), ...rig.of('error')]).toEqual([]) })

it('stops downloads and sharing at once, but not what its person started on mobile data', async () => {
  expect(running()).toEqual([FILM, STARTED, FINISHED])
  // a command that takes its time
  saveMs = 5_000
  rig.send({ type: 'flush-resume' })
  rig.send({ type: 'wait-for-wifi', on: true })
  await after(1)
  expect(running()).toEqual([STARTED])
  await after(5_000)
  saveMs = 0
  expect(running()).toEqual([STARTED])
  const rows = rig.of('state').at(-1)!.torrents as TorrentSnapshot[]
  expect(rows.filter((row) => row.waitsForWifi).map((row) => row.handle)).toEqual([FILM, FINISHED])
})

it('goes on looking for a file list, and stops once it is there', async () => {
  rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${'e'.repeat(40)}`, ephemeral: false })
  await after(1_100)
  expect(runs(5)).toBe(true)
  torrents.get(5)!.listed = true
  await after(1_100)
  expect(runs(5)).toBe(false)
})

it('runs what somebody watches from the press on, and stops it after them', async () => {
  rig.send({ type: 'watch', viewer: 'tab:1', handle: FILM, fileIndex: 0, fromOffset: 0 })
  await after(1)
  expect(runs(FILM)).toBe(true)
  await after(1_100)
  expect(runs(FILM)).toBe(true)
  rig.send({ type: 'unwatch', viewer: 'tab:1' })
  await after(1_100)
  expect(runs(FILM)).toBe(false)
})

it('runs what a page reads, for as long as it does', async () => {
  rig.send({ type: 'read', id: 1, handle: FILM, fileIndex: 0, offset: 0, len: 1 })
  await after(1_100)
  expect(runs(FILM)).toBe(true)
  await vi.waitFor(() => expect(rig.of('read-result')).toHaveLength(1), { timeout: 3_000 })
  await after(1_100)
  expect(runs(FILM)).toBe(false)
})

it('lets a check finish first', async () => {
  rig.send({ type: 'recheck', handle: FILM })
  await after(1_100)
  expect(runs(FILM)).toBe(true)
  torrents.get(FILM)!.state = DOWNLOADING
  await after(1_100)
  expect(runs(FILM)).toBe(false)
})

it('lets a download run that its person had paused and starts there', async () => {
  rig.send({ type: 'pause', handle: 5 })
  await after(1_100)
  rig.send({ type: 'resume', handle: 5 })
  await after(1_100)
  expect(runs(5)).toBe(true)
})

it('lets a download run that its person starts, and shares it afterwards only when started again', async () => {
  rig.send({ type: 'resume', handle: FILM })
  await after(1_100)
  expect(runs(FILM)).toBe(true)
  expect(allowed()).toEqual(['a', 'b', 'e'])
  rig.send({ type: 'pause', handle: FILM })
  await after(1_100)
  expect(runs(FILM)).toBe(false)
  rig.send({ type: 'resume', handle: FILM })
  await after(1_100)
  expect(runs(FILM)).toBe(true)

  torrents.get(FILM)!.state = SEEDING
  await after(1_100)
  expect(runs(FILM)).toBe(false)
  rig.send({ type: 'resume', handle: FILM })
  await after(1_100)
  expect(runs(FILM)).toBe(true)
})

it('runs all but the ones their person paused once Wi-Fi is back, and each waits again the next time', async () => {
  torrents.get(FILM)!.state = DOWNLOADING
  rig.send({ type: 'pause', handle: 5 })
  await waits(false)
  expect(running()).toEqual([FILM, STARTED, FINISHED])
  expect(allowed()).toEqual([])
  await waits(true)
  expect(running()).toEqual([])
  await waits(false)
  expect(torrents.get(PAUSED)!.paused).toBe(true)
})

it('brings one started by force back outside the queue', async () => {
  rig.send({ type: 'force-start', handle: FILM })
  await after(1)
  expect(torrents.get(FILM)).toMatchObject({ paused: false, autoManaged: false })
  await waits(true)
  expect(runs(FILM)).toBe(false)
  await waits(false)
  expect(torrents.get(FILM)).toMatchObject({ paused: false, autoManaged: false })
})
