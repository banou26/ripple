// A torrent's name, size and files are stored with its entry, for the row before the engine runs and for the person's other
// devices. A .torrent has them from its add on, so a pass over the torrents can come between that and its entry's first
// write: they were written into an entry that was not there, and never again before the next start (2026-12-26).
import type { Persisted } from '../../src/torrent/library'

import { afterEach, expect, it, vi } from 'vitest'

import { installWorkerGlobals } from '../utils/worker-rig'

const MiB = 1024 * 1024
const HASH = 'a'.repeat(40)

const store = vi.hoisted(() => new Map<string, unknown>())
const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  return {
    createSession: async () => fakeSession({
      infohash: () => HASH,
      infohashV2: () => null,
      status: () => DOWNLOADING,
      files: () => ({ storageIndex: 0, pieceLength: MiB, numPieces: 20, totalSize: 20 * MiB, contentSize: 20 * MiB, files: [
        { path: 'Pack/E01.mkv', offset: 0, size: 20 * MiB, pad: false },
      ] }),
      clearStreamWindow: () => {},
      prioritizePieces: () => {},
      setFlags: () => {},
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1, sequentialDownload: 4 },
  }
})
vi.mock('idb-keyval', () => ({
  get: async (key: string) => store.get(key),
  // a busy disk: a pass over the torrents comes every half second
  set: async (key: string, value: unknown) => { await new Promise((resolve) => setTimeout(resolve, 800)); store.set(key, value) },
  del: async (key: string) => { store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
}))

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

it('stores the name, size and files of a .torrent whose entry is written late', async () => {
  vi.useFakeTimers()
  await import('../../src/torrent/worker')
  await vi.advanceTimersByTimeAsync(2_000)
  expect(rig.of('ready')).toHaveLength(1)

  rig.send({ type: 'add-torrent-file', bytes: new Uint8Array([1]) })
  await vi.advanceTimersByTimeAsync(3_000)
  expect(rig.of('added')).toHaveLength(1)
  expect(store.get('ripple:torrents') as Persisted[]).toMatchObject([
    { infoHash: HASH, name: 'Pack', rootEntry: 'Pack', size: 20 * MiB, files: [{ name: 'Pack/E01.mkv', size: 20 * MiB }] },
  ])
  expect([...rig.of('worker-error'), ...rig.of('error')]).toEqual([])
})
