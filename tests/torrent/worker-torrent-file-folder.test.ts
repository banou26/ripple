import { describe, expect, it, vi } from 'vitest'

import { fakeDir, installWorkerGlobals } from '../utils/worker-rig'

/**
 * A .torrent add writes into `/dl/<infoHash>` from the add, while the engine reports the torrent's hash up to ten
 * seconds later, and an orphan sweep in between must leave that directory alone. The identical directory nobody adds
 * is the control: it goes, which proves a sweep ran (see worker-sweep-reservation.test.ts for the full-origin pass).
 */

const GB = 1_000_000_000
const QUOTA = 10 * GB
const FULL = QUOTA - 32 * 1024 * 1024
const ADDED = 'b'.repeat(40)
const CONTROL = 'c'.repeat(40)

const dl = fakeDir('dl', [fakeDir(ADDED), fakeDir(CONTROL)])
const state = vi.hoisted(() => ({ hashKnown: false, addedAt: [] as string[] }))

let afterSweep = 0
const rig = installWorkerGlobals({
  estimate: async () => {
    if (!dl.removed.length) return { usage: FULL, quota: QUOTA }
    afterSweep++
    return { usage: 6.8 * GB, quota: QUOTA }
  },
  root: fakeDir('', [dl]),
})

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  return {
    createSession: async () => fakeSession({
      addTorrentFile: (_bytes: Uint8Array, savePath: string) => { state.addedAt.push(savePath); return 2 },
      infohash: (h: number) => (h === 2 && state.hashKnown ? ADDED : null),
      infohashV2: () => null,
      files: (h: number) => (h === 1
        ? { storageIndex: 0, pieceLength: 1_048_576, numPieces: 954, totalSize: GB, contentSize: GB, files: [{ path: 'film.mkv', offset: 0, size: GB, pad: false }] }
        : null),
      setStreamWindow: () => true,
      clearStreamWindow: () => {},
      cancelPieceRequests: () => {},
    }),
    PRIORITY: { skip: 0 },
    TORRENT_FLAG: { uploadMode: 1 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({ usageOf: async () => 0, usageOfStorage: async () => 0, refusedFile: () => 0 }),
}))
vi.mock('idb-keyval', () => ({
  get: async () => undefined,
  set: async () => {},
  del: async () => {},
  update: async () => {},
}))

describe('a .torrent added in its own directory', () => {
  it('keeps that directory through a sweep that runs before the engine reports its hash', async () => {
    await import('../../src/torrent/worker')
    await vi.waitFor(() => expect(rig.of('ready'), 'the engine never started').toHaveLength(1))

    rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${'a'.repeat(40)}`, ephemeral: true })
    await vi.waitFor(() => expect(rig.of('added')).toHaveLength(1))
    rig.send({ type: 'add-torrent-file', bytes: new Uint8Array([1]), savePath: `/dl/${ADDED}` })
    await vi.waitFor(() => expect(state.addedAt).toEqual([`/dl/${ADDED}`]))
    rig.send({ type: 'watch', viewer: 'player', handle: 1, fileIndex: 0, fromOffset: 0 })

    await vi.waitFor(() => expect(afterSweep, 'no sweep ever completed').toBeGreaterThan(0))
    expect(dl.removed, 'the sweep deleted the directory a .torrent add writes into').toEqual([CONTROL])
    state.hashKnown = true
  })
})
