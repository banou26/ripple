import { expect, it, vi } from 'vitest'

import { DOWNLOADING, installWorkerGlobals } from '../utils/worker-rig'
import { jumpingTime } from '../faster-time'

jumpingTime()

/**
 * Chrome 159 lets a private window write 5 to 7 % of the machine's memory and states 10 GiB (2026-12-23), so a download
 * the person keeps is refused there with gigabytes stated free. The engine calls that an I/O error, as a disk that fails.
 */

const GiB = 1024 ** 3
const rig = installWorkerGlobals({ estimate: async () => ({ usage: 934_000_000, quota: 10 * GiB }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  return {
    createSession: async () => fakeSession({
      // the storage ids of the two are 1 and 2, and both stopped with the engine's own error
      status: () => ({ ...DOWNLOADING, paused: true, errorCode: 5, error: 'I/O error' }),
      files: (h: number) => ({ storageIndex: h, pieceLength: 1 << 20, numPieces: 2048, totalSize: 2 * GiB, contentSize: 2 * GiB, files: [{ path: 'film.mkv', offset: 0, size: 2 * GiB, pad: false }] }),
    }),
    PRIORITY: { skip: 0 },
    TORRENT_FLAG: { uploadMode: 1 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({ usageOf: async () => 0, usageOfStorage: async () => 0, refusedFile: (id: number) => (id === 1 ? 0 : undefined) }),
}))
vi.mock('idb-keyval', () => {
  const store = new Map<string, unknown>()
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
  }
})

type Row = { handle: number, refused?: boolean, recovery: { message?: string } | null }

it('tells a download the browser refused room apart from one whose disk failed', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  for (const letter of ['a', 'b']) rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + letter.repeat(40) })
  const rows = () => (rig.of('state').at(-1)?.torrents ?? []) as Row[]
  // the first ten seconds after an add are its own, before a stop reads as one
  await vi.waitFor(() => expect(rows().map((t) => t.recovery?.message)).toEqual(['I/O error', 'I/O error']), { timeout: 15_000 })
  expect(rows().map((t) => t.refused)).toEqual([true, undefined])
}, 20_000)
