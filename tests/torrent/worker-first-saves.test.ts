// A page reloaded soon after an add goes on from the last save of the download's state, and with none it waits for a peer to
// send the file list again and hashes the whole torrent. So the first saves follow closely, and no others do.
import type { Persisted } from '../../src/torrent/library'

import { expect, it, vi } from 'vitest'

import { fakeDir, installWorkerGlobals } from '../utils/worker-rig'

const [KNOWN, BARE, NEW] = ['a', 'b', 'c'].map((c) => c.repeat(40)) as [string, string, string]
const engine = vi.hoisted(() => ({ ids: new Map<string, number>(), fetched: new Set<number>(), saves: [] as { h: number, at: number }[] }))

vi.useFakeTimers()
const rig = installWorkerGlobals({
  estimate: async () => ({ usage: 0, quota: 100 * 1024 ** 3 }),
  // or the restore takes the browser's storage for cleared
  root: fakeDir('', [fakeDir('dl', [fakeDir('a'.repeat(40))])]),
})

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  const add = (hash: string) => { engine.ids.set(hash, engine.ids.size + 1); return engine.ids.size }
  return {
    createSession: async () => fakeSession({
      addMagnet: (magnet: string) => add(/btih:(\w+)/.exec(magnet)![1]!),
      addTorrentWithResume: (_: unknown, savePath: string) => { const h = add(savePath.slice(-40)); engine.fetched.add(h); return h },
      // each has more by the moment, once it has its file list
      status: (h: number) => ({ ...DOWNLOADING, state: engine.fetched.has(h) ? 3 : 2, totalDone: Date.now(), allTimeDownload: Date.now() }),
      files: (h: number) => (engine.fetched.has(h)
        ? { storageIndex: 0, pieceLength: 1e6, numPieces: 100, totalSize: 100e6, contentSize: 100e6, files: [{ path: 'film.mkv', offset: 0, size: 100e6, pad: false }] }
        : null),
      saveResumeData: async (h: number) => { engine.saves.push({ h, at: Date.now() }); return new Uint8Array([1]) },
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
  const entry = (infoHash: string): Persisted => ({ infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/dl/' + infoHash, addedAt: 1, started: true })
  const store = new Map<string, unknown>([
    ['ripple:torrents', [entry('a'.repeat(40)), entry('b'.repeat(40))]],
    ['ripple:resume:' + 'a'.repeat(40), new Uint8Array([1])],
  ])
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, structuredClone(fn(structuredClone(store.get(key))))) },
  }
})

/** The seconds after `from` at which the torrent's state was saved. */
const savesOf = (hash: string, from: number) => engine.saves.filter(({ h }) => h === engine.ids.get(hash)).map(({ at }) => (at - from) / 1_000)

it('saves a new download as soon as its files are known and closely at first, and one that came back every 15 s', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  const start = Date.now()
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + NEW })
  await vi.advanceTimersByTimeAsync(10_000)
  // nothing to save before there are files, nor of one whose state is stored
  expect(engine.saves).toEqual([])

  // one restored by its magnet alone was reloaded before its files were known, and is as new
  const landed = Date.now()
  for (const hash of [NEW, BARE]) engine.fetched.add(engine.ids.get(hash)!)
  await vi.advanceTimersByTimeAsync(61_000)
  for (const hash of [NEW, BARE]) {
    const [first, ...later] = savesOf(hash, landed) as [number, ...number[]]
    expect(first).toBeLessThanOrEqual(0.5)
    expect(later.map((at) => at - first)).toEqual([1, 3, 7, 15, 30, 45, 60])
  }
  expect(savesOf(KNOWN, start).map(Math.round)).toEqual([15, 30, 45, 60])
  expect([...rig.of('worker-error'), ...rig.of('error')]).toEqual([])
})
