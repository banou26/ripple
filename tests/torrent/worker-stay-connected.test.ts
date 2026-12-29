// A torrent keeps its peers for as long as somebody watches it, also once every piece it wants is here, and lets them go
// like any other when nobody does: after the window is given up, as a finished torrent would close them on the spot.
import type { Persisted } from '../../src/torrent/library'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { fakeDir, installWorkerGlobals } from '../utils/worker-rig'

const MiB = 1024 * 1024
const HASH = 'a'.repeat(40)
const STAY = 1 << 30

const engine = vi.hoisted(() => ({ log: [] as string[] }))
const store = vi.hoisted(() => new Map<string, unknown>())

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  const layout = { storageIndex: 0, pieceLength: MiB, numPieces: 40, totalSize: 40 * MiB, contentSize: 40 * MiB, files: [
    { path: 'Film.mkv', offset: 0, size: 40 * MiB, pad: false },
  ] }
  return {
    createSession: async () => fakeSession({
      addMagnet: () => 1,
      status: () => DOWNLOADING,
      files: () => layout,
      setFlags: (_h: number, flags: number, mask: number) => { if (mask & STAY) engine.log.push(flags & STAY ? 'stay' : 'let go') },
      setStreamWindow: () => { engine.log.push('window'); return true },
      clearStreamWindow: () => { engine.log.push('no window') },
      prioritizePieces: () => {},
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 2, sequentialDownload: 512, stayConnected: STAY },
  }
})
vi.mock('idb-keyval', () => ({
  get: async (key: string) => structuredClone(store.get(key)),
  set: async (key: string, value: unknown) => { store.set(key, structuredClone(value)) },
  del: async (key: string) => { store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(structuredClone(store.get(key)))) },
}))

beforeEach(() => {
  vi.useFakeTimers()
  store.set('ripple:torrents', [{
    infoHash: HASH, magnet: 'magnet:?xt=urn:btih:' + HASH, savePath: '/dl/' + HASH, addedAt: 1, started: true, paused: false,
  }] satisfies Persisted[])
})
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

it('keeps its peers while somebody watches it, and lets them go once the window is given up', async () => {
  const rig = installWorkerGlobals({
    estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }),
    root: fakeDir('', [fakeDir('dl', [fakeDir(HASH)])]),
  })
  await import('../../src/torrent/worker')
  await vi.advanceTimersByTimeAsync(2_000)
  expect(rig.of('ready')).toHaveLength(1)
  engine.log.length = 0

  rig.send({ type: 'watch', viewer: 'page:1', handle: 1, fileIndex: 0, fromOffset: 0 })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(engine.log.slice(0, 2)).toEqual(['stay', 'window'])
  expect(engine.log).not.toContain('let go')

  engine.log.length = 0
  rig.send({ type: 'unwatch', viewer: 'page:1' })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(engine.log).toEqual(['no window', 'let go'])
  expect([...rig.of('worker-error'), ...rig.of('error')]).toEqual([])
})
