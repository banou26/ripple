// Separate prepared torrents plan at once under a download cap; same-torrent packs still wait until held.
import { expect, it, vi } from 'vitest'

import { READ_SIZE } from '../../src/torrent/stream-plan'
import { CHUNK_BYTES } from '../../src/torrent/window-plan'
import { installWorkerGlobals } from '../utils/worker-rig'

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const PIECE = 16 * MiB
const BIG_FILM = 25 * GiB
const PREPARE_CAP = 128 * 1024

const PLAYING = 'a'.repeat(40)
const NEXT = 'b'.repeat(40)
const PACK = 'c'.repeat(40)
const AUTO_NEXT = 'd'.repeat(40)
const BIG = 'e'.repeat(40)
const NEXT_AFTER_BIG = 'f'.repeat(40)

const state = vi.hoisted(() => ({
  hashes: new Map<number, string>(),
  held: new Map<number, Set<number>>(),
  autoMetaReady: false,
  refusedStorage: -1,
  storageUsed: 0,
  fileUsed: 0,
  chunks: new Map<string, number[]>(),
  readWait: new Map<string, { resolve: (u8: Uint8Array) => void }>(),
  keeps: new Map<number, { start: number, end: number }[][]>(),
  setStreamWindow: vi.fn((_h: number, _claims: unknown, _opts: unknown) => true),
  clearStreamWindow: vi.fn(),
  setDownloadLimit: vi.fn((_h: number, _limit: number) => {}),
}))
const rig = installWorkerGlobals({ estimate: async () => ({ usage: state.storageUsed, quota: 10 * GiB }) })

const layout = (sizes: number[], pieceLength = MiB, names?: string[], storageIndex = 0) => {
  const files = sizes.map((size, i) => ({
    path: names?.[i] ?? `e${i + 1}.mkv`,
    offset: sizes.slice(0, i).reduce((a, b) => a + b, 0),
    size,
    pad: false,
  }))
  const total = sizes.reduce((a, b) => a + b, 0)
  return { storageIndex, pieceLength, numPieces: Math.ceil(total / pieceLength), totalSize: total, contentSize: total, files }
}

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  return {
    createSession: async () => fakeSession({
      status: () => DOWNLOADING,
      addMagnet: (magnet: string) => { const h = state.hashes.size + 1; state.hashes.set(h, /btih:(\w{40})/.exec(magnet)![1]!); return h },
      files: (h: number) => {
        const hash = state.hashes.get(h)
        if (hash === PLAYING) return layout([10 * MiB])
        if (hash === NEXT) return layout([20 * MiB])
        if (hash === PACK) return layout([10 * MiB, 20 * MiB])
        if (hash === AUTO_NEXT) return state.autoMetaReady ? layout([MiB, 15 * MiB], MiB, ['readme.nfo', 'ep02.mkv']) : null
        if (hash === BIG) return layout([BIG_FILM, 2 * PIECE], PIECE, ['film.mkv', 'extra.mkv'], 9)
        if (hash === NEXT_AFTER_BIG) return layout([20 * MiB])
        return null
      },
      bitfield: (h: number) => {
        const hash = state.hashes.get(h)
        const numPieces = hash === BIG ? Math.ceil((BIG_FILM + 2 * PIECE) / PIECE) : 64
        const pieces = new Uint8Array(Math.ceil(numPieces / 8))
        for (const p of state.held.get(h) ?? []) pieces[p >> 3]! |= 0x80 >> (p & 7)
        return { pieces }
      },
      setStreamWindow: (h: number, claims: unknown, opts: { keep?: { start: number, end: number }[] }) => {
        if (opts.keep) state.keeps.set(h, [...(state.keeps.get(h) ?? []), opts.keep])
        return state.setStreamWindow(h, claims, opts)
      },
      clearStreamWindow: state.clearStreamWindow,
      setDownloadLimit: state.setDownloadLimit,
      read: (h: number, fileIndex: number, offset: number, len: number) =>
        new Promise<Uint8Array>((resolve) => {
          state.readWait.set(`${h}:${fileIndex}:${offset}`, { resolve: () => resolve(new Uint8Array(len)) })
        }),
      pauseTorrent: () => {},
      resumeTorrent: () => {},
      setSequential: () => {},
      prioritizePieces: () => {},
      saveResumeData: async () => new Uint8Array(),
      cancelPieceRequests: () => {},
    }),
    PRIORITY: { skip: 0 },
    TORRENT_FLAG: { uploadMode: 1 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({
    usageOf: async () => 0,
    usageOfStorage: async (id: number) => (id === 9 ? state.fileUsed : 0),
    refusedFile: (id: number) => (state.refusedStorage === id ? 0 : undefined),
  }),
}))
vi.mock('../../src/torrent/chunked-storage', () => ({
  createChunkedStorage: () => ({
    chunkBytesOf: () => CHUNK_BYTES,
    chunksOf: (savePath: string, fileIndex: number) => (fileIndex === 0 ? [...state.chunks.get(savePath.slice(-40)) ?? []] : []),
    footprint: () => state.storageUsed,
    drop: async () => {},
  }),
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

const range = (from: number, to: number) => new Set(Array.from({ length: to - from }, (_, i) => from + i))
const plansOf = (h: number) => state.setStreamWindow.mock.calls.filter(([handle]) => handle === h)
const limitsOfHandle = (h: number) => state.setDownloadLimit.mock.calls.filter(([handle]) => handle === h).map(([, limit]) => limit)
const add = async (hash: string, hold = false) => {
  const before = rig.of('added').length
  rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${hash}`, ephemeral: true, hold })
  await vi.waitFor(() => expect(rig.of('added')).toHaveLength(before + 1))
  return rig.of('added').at(-1)!.handle as number
}

it('plans a separate prepared torrent at once under a download cap that stays steady during player reads and lifts when held', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  const playing = await add(PLAYING)
  const next = await add(NEXT)
  state.held.set(playing, range(0, 6))

  rig.send({ type: 'watch', viewer: 'player', handle: playing, fileIndex: 0, fromOffset: 0 })
  rig.send({ type: 'watch', viewer: 'next', handle: next, fileIndex: 0, fromOffset: 0, prepare: true })

  await vi.waitFor(() => expect(plansOf(next)).toHaveLength(1), { timeout: 2_000 })
  expect(plansOf(next)[0]).toEqual([
    next,
    [{ fileIndex: 0, offset: 0 }, { fileIndex: 0, offset: 20 * MiB - READ_SIZE }],
    expect.objectContaining({ unclaimedPriority: 0, keep: [], deadlines: false }),
  ])
  expect(limitsOfHandle(next).at(-1)).toBe(PREPARE_CAP)

  // An in-flight playing read waiting on unheld pieces must keep the prepared cap steady at PREPARE_CAP.
  rig.send({ type: 'read', id: 77, viewer: 'player', handle: playing, fileIndex: 0, offset: 6 * MiB, len: MiB })
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(limitsOfHandle(next).at(-1)).toBe(PREPARE_CAP)
  expect(limitsOfHandle(next)).toEqual([PREPARE_CAP])

  // Resolving that read keeps PREPARE_CAP unchanged before the playing file reaches EOF.
  state.held.set(playing, range(0, 8))
  state.readWait.get(`${playing}:0:${6 * MiB}`)!.resolve(new Uint8Array(MiB))
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(limitsOfHandle(next).at(-1)).toBe(PREPARE_CAP)

  // Holding the whole playing file lifts the prepared cap without replanning or clearing the window.
  const clearedBefore = state.clearStreamWindow.mock.calls.filter(([h]) => h === next).length
  const plannedBefore = plansOf(next).length
  state.held.set(playing, range(0, 10))
  await vi.waitFor(() => expect(limitsOfHandle(next).at(-1)).toBe(0), { timeout: 2_000 })

  // Seeking back into unheld ground re-applies the cap without dropping the prepared window.
  state.held.set(playing, range(0, 6))
  rig.send({ type: 'watch', viewer: 'player', handle: playing, fileIndex: 0, fromOffset: 5 * MiB })
  await vi.waitFor(() => expect(limitsOfHandle(next).at(-1)).toBe(PREPARE_CAP), { timeout: 2_000 })
  expect(state.clearStreamWindow.mock.calls.filter(([h]) => h === next)).toHaveLength(clearedBefore)
  expect(plansOf(next)).toHaveLength(plannedBefore)

  rig.send({ type: 'unwatch', viewer: 'player' })
  rig.send({ type: 'unwatch', viewer: 'next' })
  expect(rig.of('worker-error')).toEqual([])
})

it('resolves omitted prepare fileIndex via pickVideoFile once metadata lands on a separate torrent', async () => {
  const autoNext = await add(AUTO_NEXT)
  rig.send({ type: 'watch', viewer: 'next-auto', handle: autoNext, fromOffset: 0, prepare: true })
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(plansOf(autoNext)).toEqual([])

  state.autoMetaReady = true
  await vi.waitFor(() => expect(plansOf(autoNext)).toHaveLength(1), { timeout: 2_000 })
  expect(plansOf(autoNext)[0]).toEqual([
    autoNext,
    [{ fileIndex: 1, offset: 0 }, { fileIndex: 1, offset: 15 * MiB - READ_SIZE }],
    expect.objectContaining({ unclaimedPriority: 0, keep: [], deadlines: false }),
  ])

  rig.send({ type: 'unwatch', viewer: 'next-auto' })
  expect(rig.of('worker-error')).toEqual([])
})

it('prepares the next file of the torrent playing beside the player only once held, keeping the rest skipped', async () => {
  const pack = await add(PACK)
  // read from where the player is: the start of its file is not what it still has to play
  state.held.set(pack, range(2, 5))
  rig.send({ type: 'watch', viewer: 'player', handle: pack, fileIndex: 0, fromOffset: 2 * MiB })
  rig.send({ type: 'watch', viewer: 'next', handle: pack, fileIndex: 1, fromOffset: 0, prepare: true })
  await new Promise(resolve => setTimeout(resolve, 1_200))
  // never once, not even before the next pass reads the gate again
  expect(plansOf(pack).filter(([, claims]) => (claims as { fileIndex: number }[]).some(claim => claim.fileIndex === 1))).toEqual([])
  state.held.set(pack, range(2, 10))
  await vi.waitFor(() => expect(plansOf(pack).at(-1)).toEqual([pack, [
    { fileIndex: 0, offset: 2 * MiB },
    { fileIndex: 0, offset: 10 * MiB - 1 },
    { fileIndex: 1, offset: 0 },
    { fileIndex: 1, offset: 20 * MiB - READ_SIZE },
  ], expect.objectContaining({ keep: [{ start: 0, end: 10 }], deadlines: true })]), { timeout: 2_000 })
  rig.send({ type: 'unwatch', viewer: 'player' })
  rig.send({ type: 'unwatch', viewer: 'next' })
  expect(rig.of('worker-error')).toEqual([])
})

it('treats a windowed player as held once its ahead stretch is held, uncapping separate prepare and enabling pack prepare', async () => {
  // Refused write at 2 GiB (with big itself holding 2 GiB) sets refusedCeiling = 2 GiB -> pool ~1,964 MiB -> window ahead = keep[1].
  state.storageUsed = 2 * GiB
  state.fileUsed = 2 * GiB
  state.refusedStorage = 9
  const big = await add(BIG)
  const nextBig = await add(NEXT_AFTER_BIG)

  rig.send({ type: 'watch', viewer: 'big-player', handle: big, fileIndex: 0, fromOffset: 0 })
  rig.send({ type: 'watch', viewer: 'big-pack-next', handle: big, fileIndex: 1, fromOffset: 0, prepare: true })
  rig.send({ type: 'watch', viewer: 'big-sep-next', handle: nextBig, fileIndex: 0, fromOffset: 0, prepare: true })

  await vi.waitFor(() => expect(plansOf(nextBig)).toHaveLength(1), { timeout: 2_000 })
  await vi.waitFor(() => expect((state.keeps.get(big)?.at(-1)?.length ?? 0)).toBeGreaterThanOrEqual(3), { timeout: 2_000 })
  const aheadEnd = state.keeps.get(big)!.at(-1)![1]!.end
  expect(aheadEnd).toBeLessThan(200)

  // One piece short of w.ahead must keep prepare capped and pack file 1 unplanned.
  state.held.set(big, range(0, aheadEnd - 1))
  await new Promise((resolve) => setTimeout(resolve, 1_100))
  expect(limitsOfHandle(nextBig).at(-1)).toBe(PREPARE_CAP)
  expect(plansOf(big).some(([, claims]) => (claims as { fileIndex: number }[]).some((c) => c.fileIndex === 1))).toBe(false)

  // Hold w.ahead completely (0..aheadEnd), leaving slack + trailing pieces (aheadEnd..1601) unheld.
  state.held.set(big, range(0, aheadEnd))
  await vi.waitFor(() => expect(limitsOfHandle(nextBig).at(-1)).toBe(0), { timeout: 2_000 })
  await vi.waitFor(
    () => expect(plansOf(big).at(-1)![1]).toEqual(expect.arrayContaining([{ fileIndex: 1, offset: 0 }])),
    { timeout: 2_000 },
  )

  rig.send({ type: 'unwatch', viewer: 'big-player' })
  rig.send({ type: 'unwatch', viewer: 'big-pack-next' })
  rig.send({ type: 'unwatch', viewer: 'big-sep-next' })
  expect(rig.of('worker-error')).toEqual([])
})
