// The first state after `ready` says what each restored torrent is: with no status a finished film reads as a download at 0%.
import type { Persisted } from '../../src/torrent/library'

import { expect, it, vi } from 'vitest'

import { fakeDir, installWorkerGlobals } from '../utils/worker-rig'

const HASHES = ['a', 'b', 'c'].map((c) => c.repeat(40))
const rig = installWorkerGlobals({
  estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }),
  root: fakeDir('', [fakeDir('dl', HASHES.map((hash) => fakeDir(hash)))]),
})

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  // the engine's rule: a torrent is known to have files once an alert pump has read its add, and a status once one was
  // asked for, answered inside a tick, and read by a pump
  let next = 1
  const added = new Set<number>(), known = new Set<number>(), asked = new Set<number>(), answered = new Set<number>(), reported = new Set<number>()
  const layout = { storageIndex: 0, pieceLength: 16_384, numPieces: 1, totalSize: 9, contentSize: 9, files: [{ path: 'film.mkv', offset: 0, size: 9, pad: false }] }
  return {
    createSession: async () => fakeSession({
      addTorrentFile: () => { added.add(next); return next++ },
      postStatus: (h: number) => { asked.add(h) },
      tick: () => { for (const h of asked) answered.add(h); asked.clear() },
      popAlerts: () => { for (const h of added) known.add(h); for (const h of answered) reported.add(h); return [] },
      files: (h: number) => (known.has(h) ? layout : null),
      status: (h: number) => (reported.has(h) ? { ...DOWNLOADING, state: 5 } : null),
      resumeTorrent: () => {},
      saveResumeData: async () => new Uint8Array([1]),
      clearStreamWindow: () => {},
      prioritizePieces: () => {},
      setSequential: () => {},
    }),
    PRIORITY: { skip: 0 },
    TORRENT_FLAG: { uploadMode: 1 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({ usageOf: async () => 0, usageOfStorage: async () => 0, refusedFile: () => undefined }),
}))
vi.mock('idb-keyval', () => {
  const hashes = ['a', 'b', 'c'].map((c) => c.repeat(40))
  const store = new Map<string, unknown>([
    ['ripple:torrents', hashes.map((infoHash): Persisted => ({ infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/dl/' + infoHash, addedAt: 1, lastUsedAt: 1, started: true }))],
    ...hashes.map((hash) => ['ripple:torrent:' + hash, new Uint8Array([1])] as const),
  ])
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
  }
})

it('sends every restored torrent with its status and its files in the first state', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('state').length).toBeGreaterThan(0), { timeout: 5_000 })
  const first = rig.of('state')[0]!.torrents as { status: unknown, files: unknown }[]
  expect(first).toHaveLength(3)
  expect(first.filter((t) => t.status && t.files)).toHaveLength(3)
})
