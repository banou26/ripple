import type { Persisted } from '../../src/torrent/library'

import { describe, expect, it, vi } from 'vitest'

import { installWorkerGlobals } from '../utils/worker-rig'
import { jumpingTime } from '../faster-time'

jumpingTime()

/**
 * Deleting one file of a torrent: the file is left out, the engine forgets the pieces only it holds, the resume blob is
 * saved without them, they are forgotten again, and only then do its bytes go. a of 2.5 MiB, b of 3 and c of 2.5 in
 * pieces of 1 MiB, so b shares piece 2 with a and piece 5 with c, and holds pieces 3 and 4 alone.
 */

const MiB = 1024 * 1024
const TORRENT_FILE = 1000
const TORRENT_FILE_HASH = 'e'.repeat(40)
const LAYOUT = [
  { path: 'P/a.bin', offset: 0, size: 2.5 * MiB, pad: false },
  { path: 'P/b.bin', offset: 2.5 * MiB, size: 3 * MiB, pad: false },
  { path: 'P/c.bin', offset: 5.5 * MiB, size: 2.5 * MiB, pad: false },
]

const state = vi.hoisted(() => ({
  events: [] as unknown[][],
  maps: new Map<number, number[]>(),
  busy: false,
  // forgets answered null, as while the engine checks the torrent
  nulls: 0,
  saveMs: 0,
  store: new Map<string, unknown>(),
  // .torrent adds the engine has not reported on yet: their hash and layout come with its next alerts
  unreported: new Set<number>(),
}))

const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 100 * 1024 * MiB }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  return {
    createSession: async () => fakeSession({
      status: () => DOWNLOADING,
      addTorrentFile: () => { state.unreported.add(TORRENT_FILE); return TORRENT_FILE },
      infohash: (h: number) => (h === TORRENT_FILE && !state.unreported.has(h) ? TORRENT_FILE_HASH : null),
      infohashV2: () => null,
      popAlerts: () => { state.unreported.clear(); return [] },
      files: (h: number) => (state.unreported.has(h) ? null : { storageIndex: h, pieceLength: MiB, numPieces: 8, totalSize: 8 * MiB, contentSize: 8 * MiB, files: LAYOUT }),
      prioritizePieces: (h: number, map: Uint8Array) => { state.maps.set(h, [...map]) },
      setStreamWindow: () => true,
      clearStreamWindow: () => {},
      pauseTorrent: () => {},
      resumeTorrent: () => {},
      cancelPieceRequests: (h: number, piece: number) => { state.events.push(['cancel', h, piece]) },
      saveResumeData: async (h: number) => {
        state.events.push(['save', h])
        await new Promise((resolve) => setTimeout(resolve, state.saveMs))
        return new Uint8Array([1])
      },
      forgetPieces: (h: number, pieces: Iterable<number>) => {
        state.events.push(['forget', h, [...pieces]])
        if (state.nulls) { state.nulls--; return null }
        return { forgotten: 0, busy: state.busy ? 1 : 0 }
      },
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({
    usageOf: async () => 0,
    usageOfStorage: async () => 0,
    refusedFile: () => undefined,
    cutFile: async (id: number, fileIndex: number, head: number, tail: number | null) => { state.events.push(['cut', id, fileIndex, head, tail]) },
  }),
}))
// chunks of 1 MiB, b's three of them held
vi.mock('../../src/torrent/chunked-storage', () => ({
  createChunkedStorage: () => ({
    chunkBytesOf: () => 1024 * 1024,
    chunksOf: (_savePath: string, fileIndex: number) => (fileIndex === 1 ? [0, 1, 2] : []),
    footprint: () => 0,
    drop: async (_savePath: string, fileIndex: number, chunk: number) => { state.events.push(['drop', fileIndex, chunk]) },
  }),
}))
vi.mock('idb-keyval', () => ({
  get: async (key: string) => state.store.get(key),
  set: async (key: string, value: unknown) => { state.store.set(key, value) },
  del: async (key: string) => { state.store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => { state.store.set(key, fn(state.store.get(key))) },
}))

let hashes = 0
/** A torrent added by magnet, at `/dl/<infoHash>` unless `savePath` says where, `<hash>` standing for its hash. */
const add = async (options: { savePath?: string, ephemeral?: boolean } = {}) => {
  const hash = (++hashes).toString(16).padStart(40, '0')
  rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${hash}`, ...options, savePath: options.savePath?.replace('<hash>', hash) })
  await vi.waitFor(() => expect(rig.of('added').some((m) => String(m.magnet).endsWith(hash))).toBe(true))
  return { h: rig.of('added').find((m) => String(m.magnet).endsWith(hash))!.handle as number, hash }
}
const of = (h: number, ...what: string[]) => state.events.filter(([kind, on]) => on === h && (!what.length || what.includes(kind as string)))
// the cut that deletes b's own bytes, after its tail was moved
const DELETED = (h: number) => ['cut', h, 1, 0.5 * MiB, 2.5 * MiB]
const entry = (hash: string) => (state.store.get('ripple:torrents') as Persisted[]).find((e) => e.infoHash === hash)
const settled = () => new Promise((resolve) => setTimeout(resolve, 1_500))

describe('deleting one file of a torrent', () => {
  it('moves its tail out, forgets its own pieces, saves, forgets again and only then cuts it to the bytes it shares', async () => {
    await import('../../src/torrent/worker')
    await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
    const { h, hash } = await add()
    rig.send({ type: 'delete-file', handle: h, fileIndex: 1 })
    await vi.waitFor(() => expect(of(h).at(-1)).toEqual(DELETED(h)))
    expect(of(h)).toEqual([
      ['cut', h, 1, 2.5 * MiB, 2.5 * MiB],
      ['forget', h, [3, 4]],
      ['save', h],
      ['forget', h, [3, 4]],
      DELETED(h),
    ])
    expect(state.maps.get(h)).toEqual([4, 4, 4, 0, 0, 4, 4, 4])
    expect(entry(hash)?.wantedFiles).toEqual([0, 2])
  })

  it('takes the piece it shares with a file already left out, and keeps no tail', async () => {
    const { h } = await add()
    rig.send({ type: 'set-plan', handle: h, wanted: [0, 1] })
    rig.send({ type: 'delete-file', handle: h, fileIndex: 1 })
    await vi.waitFor(() => expect(of(h).at(-1)).toEqual(['cut', h, 1, 0.5 * MiB, null]))
    expect(of(h)).toEqual([['forget', h, [3, 4, 5]], ['save', h], ['forget', h, [3, 4, 5]], ['cut', h, 1, 0.5 * MiB, null]])
  })

  it('takes back the requests of a piece still downloading, and cuts once none is', async () => {
    state.busy = true
    const { h } = await add()
    rig.send({ type: 'delete-file', handle: h, fileIndex: 1 })
    await vi.waitFor(() => expect(of(h)).toContainEqual(['cancel', h, 4]))
    expect(of(h, 'save')).toEqual([])
    expect(of(h)).not.toContainEqual(DELETED(h))
    state.busy = false
    await vi.waitFor(() => expect(of(h).at(-1)).toEqual(DELETED(h)), { timeout: 3_000 })
  })

  it('tries again while the engine checks the torrent', async () => {
    state.nulls = 1
    const { h } = await add()
    rig.send({ type: 'delete-file', handle: h, fileIndex: 1 })
    await vi.waitFor(() => expect(of(h).at(-1)).toEqual(DELETED(h)), { timeout: 3_000 })
    expect(of(h, 'forget')).toHaveLength(3)
  })

  it('waits for a player on the file to leave', async () => {
    const { h } = await add()
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 1, fromOffset: 0 })
    rig.send({ type: 'delete-file', handle: h, fileIndex: 1 })
    await settled()
    expect(of(h, 'forget')).toEqual([])
    rig.send({ type: 'unwatch', viewer: 'player' })
    await vi.waitFor(() => expect(of(h).at(-1)).toEqual(DELETED(h)), { timeout: 3_000 })
  })

  it('deletes nothing of a file chosen again before the player on it left, even once left out again', async () => {
    const { h } = await add()
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 1, fromOffset: 0 })
    rig.send({ type: 'delete-file', handle: h, fileIndex: 1 })
    rig.send({ type: 'set-plan', handle: h, wanted: [0, 1, 2] })
    rig.send({ type: 'set-plan', handle: h, wanted: [0, 2] })
    rig.send({ type: 'unwatch', viewer: 'player' })
    await settled()
    expect(of(h, 'forget')).toEqual([])
    expect(of(h)).not.toContainEqual(DELETED(h))
  })

  it('refuses the last file chosen, a temporary torrent and one in the person\'s folder', async () => {
    const last = await add()
    rig.send({ type: 'set-plan', handle: last.h, wanted: [1] })
    await vi.waitFor(() => expect(entry(last.hash)?.wantedFiles).toEqual([1]))
    const temporary = await add({ ephemeral: true })
    const folder = await add({ savePath: '/native/<hash>' })
    for (const { h } of [last, temporary, folder]) rig.send({ type: 'delete-file', handle: h, fileIndex: 1 })
    await settled()
    for (const { h } of [last, temporary, folder]) {
      expect(of(h, 'forget')).toEqual([])
      expect(of(h, 'cut').filter(([, , fileIndex]) => fileIndex === 1)).toEqual([])
    }
    expect(entry(last.hash)?.wantedFiles).toEqual([1])
    expect(entry(folder.hash)?.wantedFiles).toBeUndefined()
  })

  it('runs again for a file deleted while another one\'s save runs', async () => {
    state.saveMs = 400
    const { h } = await add()
    rig.send({ type: 'delete-file', handle: h, fileIndex: 1 })
    await vi.waitFor(() => expect(of(h, 'save')).toHaveLength(1))
    rig.send({ type: 'delete-file', handle: h, fileIndex: 2 })
    await vi.waitFor(() => expect(of(h).at(-1)).toEqual(['cut', h, 2, 0, null]), { timeout: 3_000 })
    state.saveMs = 0
    expect(of(h, 'forget')).toEqual([['forget', h, [3, 4]], ['forget', h, [3, 4]], ['forget', h, [5, 6, 7]], ['forget', h, [5, 6, 7]]])
  })

  it('cuts nothing of a file chosen again while its save runs', async () => {
    state.saveMs = 400
    const { h } = await add()
    rig.send({ type: 'delete-file', handle: h, fileIndex: 1 })
    await vi.waitFor(() => expect(of(h, 'save')).toHaveLength(1))
    rig.send({ type: 'set-plan', handle: h, wanted: [0, 1, 2] })
    await settled()
    state.saveMs = 0
    expect(of(h, 'forget')).toEqual([['forget', h, [3, 4]]])
    expect(of(h)).not.toContainEqual(DELETED(h))
  })

  it('moves the tail of a file a .torrent add leaves out, though the engine reports its hash after the plan', async () => {
    rig.send({ type: 'add-torrent-file', bytes: new Uint8Array([1]), savePath: `/dl/${TORRENT_FILE_HASH}`, wanted: [0, 2] })
    await vi.waitFor(() => expect(rig.of('added').some((m) => m.handle === TORRENT_FILE)).toBe(true), { timeout: 3_000 })
    await vi.waitFor(() => expect(of(TORRENT_FILE, 'cut')).toEqual([['cut', TORRENT_FILE, 1, 2.5 * MiB, 2.5 * MiB]]))
    expect(state.maps.get(TORRENT_FILE)).toEqual([4, 4, 4, 0, 0, 4, 4, 4])
  })

  it('drops only the chunks of a kept cache torrent that hold nothing it shares', async () => {
    const { h } = await add({ savePath: '/cache/<hash>' })
    rig.send({ type: 'delete-file', handle: h, fileIndex: 1 })
    await vi.waitFor(() => expect(state.events).toContainEqual(['drop', 1, 1]))
    await settled()
    expect(state.events.filter(([what]) => what === 'drop')).toEqual([['drop', 1, 1]])
    expect(of(h, 'cut')).toEqual([])
  })
})
