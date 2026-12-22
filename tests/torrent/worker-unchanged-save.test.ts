// What the worker writes by itself: a start writes the library once whatever its size, a download is saved when it has
// something new to say, and the totals of all that run go down in one write.
import type { Persisted } from '../../src/torrent/library'

import { expect, it, vi } from 'vitest'

import { installWorkerGlobals } from '../utils/worker-rig'

const HASHES = ['1', '2', '3'].map((c) => c.repeat(40))
const engine = vi.hoisted(() => ({ added: 0, running: false, checking: false, seconds: 0, saves: [] as number[], bytes: { allTimeDownload: 50e6, totalDone: 40e6 } }))
const store = vi.hoisted(() => new Map<string, unknown>())
const listWrites = vi.hoisted(() => ({ count: 0 }))

vi.useFakeTimers()
const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 100 * 1024 ** 3 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  setInterval(() => { if (engine.running) engine.seconds++ }, 1000)
  return {
    createSession: async () => fakeSession({
      addMagnet: () => ++engine.added,
      status: () => ({ ...DOWNLOADING, ...engine.bytes, state: engine.checking ? 1 : 3, paused: !engine.running, autoManaged: engine.running, activeSeconds: engine.seconds }),
      files: () => ({ storageIndex: 0, pieceLength: 1e6, numPieces: 100, totalSize: 100e6, contentSize: 100e6, files: [{ path: 'film.mkv', offset: 0, size: 100e6, pad: false }] }),
      saveResumeData: async (h: number) => { engine.saves.push(h); return new Uint8Array([1]) },
      forceRecheck: () => { engine.checking = true },
      clearStreamWindow: () => {},
      pauseTorrent: () => {},
      resumeTorrent: () => {},
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1, autoManaged: 64 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({ usageOf: async () => 0, usageOfStorage: async () => 0, refusedFile: () => undefined }),
}))
vi.mock('idb-keyval', () => {
  store.set('ripple:torrents', ['1', '2', '3'].map((c): Persisted => ({
    infoHash: c.repeat(40), magnet: 'magnet:?xt=urn:btih:' + c.repeat(40), savePath: '/dl/' + c.repeat(40), addedAt: 1, started: true, paused: true,
  })))
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => {
      if (key === 'ripple:torrents') listWrites.count++
      store.set(key, structuredClone(fn(structuredClone(store.get(key)))))
    },
  }
})

const minutes = async (n: number) => {
  engine.saves.length = 0
  listWrites.count = 0
  const lists = rig.of('list').length
  await vi.advanceTimersByTimeAsync(n * 60_000)
  return { saves: engine.saves.length, writes: listWrites.count, lists: rig.of('list').length - lists }
}

it('writes the library once as it starts, then leaves paused downloads alone', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  expect(await minutes(1)).toEqual({ saves: HASHES.length, writes: 1, lists: 2 })
  expect((store.get('ripple:torrents') as Persisted[]).map((e) => e.name)).toEqual(['film.mkv', 'film.mkv', 'film.mkv'])
  // the list still goes out every five minutes: a page left open reads the account's other devices on it
  expect(await minutes(10)).toEqual({ saves: 0, writes: 0, lists: 2 })
})

it('saves a download again as a piece arrives, one that took the place of another included', async () => {
  engine.bytes = { allTimeDownload: 51e6, totalDone: 41e6 }
  expect((await minutes(2)).saves).toBe(HASHES.length)
  engine.bytes = { allTimeDownload: 52e6, totalDone: 41e6 }
  expect((await minutes(2)).saves).toBe(HASHES.length)
})

it('saves a download again after a recheck that found what it had, since the recheck forgets its saved state', async () => {
  const saved = () => store.has('ripple:resume:' + HASHES[0])
  expect(saved()).toBe(true)
  rig.send({ type: 'recheck', handle: 1 })
  await minutes(1)
  expect(saved()).toBe(false)
  engine.checking = false
  await minutes(1)
  expect(saved()).toBe(true)
})

it('writes the totals of every running torrent at once', async () => {
  engine.running = true
  const ran = await minutes(10)
  // a write each half minute, whatever the number of torrents
  expect(ran.writes).toBeLessThanOrEqual(20)
  expect(ran.writes).toBeGreaterThanOrEqual(18)
  const kept = store.get('ripple:torrents') as Persisted[]
  expect(kept.map((e) => (e.activeSeconds ?? 0) > 500)).toEqual([true, true, true])
})
