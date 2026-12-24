// A link to one episode of a pack, saved by the download page. The page fetches that episode and nothing else, also where
// the library lists the pack as not on this device, and the person who then takes the pack themselves gets all of it.
import type { Persisted } from '../../src/torrent/library'

import { beforeAll, expect, it, vi } from 'vitest'

import { installWorkerGlobals } from '../utils/worker-rig'
import { jumpingTime } from '../faster-time'

jumpingTime()

const SYNCED = 'a'.repeat(40)
const UNKNOWN = 'b'.repeat(40)
const PASTED = 'c'.repeat(40)
const DROPPED = 'd'.repeat(40)
const CLEARED = 'e'.repeat(40)
const CLEARED_PASTED = 'f'.repeat(40)
const CLEARED_DROPPED = '1'.repeat(40)
const UPLOAD = 1
const MiB = 1024 * 1024

// what the engine holds of each torrent: whether it is stopped or only uploads, and the priority of each piece
const engine = vi.hoisted(() => ({
  ids: new Map<string, number>(), withFiles: new Set<number>(), stopped: new Set<number>(), upload: new Set<number>(),
  pieces: new Map<number, number[]>(),
}))
const store = vi.hoisted(() => new Map<string, unknown>())

const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 100 * 1024 ** 3 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  // three episodes of 10 pieces each
  const layout = {
    storageIndex: 0, pieceLength: MiB, numPieces: 30, totalSize: 30 * MiB, contentSize: 30 * MiB,
    files: [1, 2, 3].map((n) => ({ path: `Pack/E0${n}.mkv`, offset: (n - 1) * 10 * MiB, size: 10 * MiB, pad: false })),
  }
  const every = () => Array.from({ length: 30 }, () => 4)
  // a magnet and a save path both end in the hash
  const add = (named: string) => {
    const known = engine.ids.get(named.slice(-40))
    if (known) return known
    const h = engine.ids.size + 1
    engine.ids.set(named.slice(-40), h)
    // as libtorrent starts a torrent: running, every piece wanted
    engine.pieces.set(h, every())
    return h
  }
  return {
    createSession: async () => fakeSession({
      addMagnet: (magnet: string) => add(magnet),
      addTorrentFile: (_: Uint8Array, savePath: string) => add(savePath),
      infohash: (h: number) => [...engine.ids].find(([, id]) => id === h)?.[0],
      infohashV2: () => null,
      status: (h: number) => ({ ...DOWNLOADING, ...(engine.stopped.has(h) ? { paused: true, autoManaged: false } : {}) }),
      files: (h: number) => (engine.withFiles.has(h) ? layout : null),
      setFlags: (h: number, flags: number, mask: number) => {
        if (mask & UPLOAD) { if (flags & UPLOAD) engine.upload.add(h); else engine.upload.delete(h) }
      },
      pauseTorrent: (h: number) => { engine.stopped.add(h) },
      resumeTorrent: (h: number) => { engine.stopped.delete(h) },
      // as libtorrent-wasm's own: every piece back to normal, and every file no claim is on skipped
      clearStreamWindow: (h: number) => { engine.pieces.set(h, every()) },
      setStreamWindow: (h: number, claims: { fileIndex: number }[]) => {
        engine.pieces.set(h, every().map((p, piece) => (claims.some((c) => c.fileIndex === Math.floor(piece / 10)) ? p : 0)))
        return true
      },
      prioritizePieces: (h: number, map: Uint8Array) => { engine.pieces.set(h, [...map]) },
      saveResumeData: async () => new Uint8Array([1]),
      cancelPieceRequests: () => {},
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: UPLOAD },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({ usageOf: async () => 0, usageOfStorage: async () => 0, refusedFile: () => undefined }),
}))
vi.mock('idb-keyval', () => {
  const entry = (infoHash: string, over: Partial<Persisted>): Persisted => ({
    infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/cache/' + infoHash, addedAt: 1, started: false, ...over,
  })
  store.set('ripple:torrents', [
    // as the list import writes a torrent of another device
    entry(SYNCED, { savePath: '/dl/' + SYNCED, ephemeral: false }),
    // one episode saved from a link, then deleted for room
    ...[CLEARED, CLEARED_PASTED, CLEARED_DROPPED].map((infoHash) => entry(infoHash, { ephemeral: true, wantedFiles: [1] })),
  ])
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
  }
})

const PACK = ['E01', 'E02', 'E03']
/** The files the engine asks peers for now: none while it is stopped or only uploads. */
const fetches = (h: number) => (engine.stopped.has(h) || engine.upload.has(h) ? []
  : PACK.filter((_, file) => engine.pieces.get(h)!.slice(file * 10, (file + 1) * 10).some((p) => p > 0)))
const entryOf = (infoHash: string) => (store.get('ripple:torrents') as Persisted[]).find((e) => e.infoHash === infoHash)
const magnetOf = (infoHash: string) => 'magnet:?xt=urn:btih:' + infoHash

/** What the download page sends as it opens: the held add, then a held claim once the torrent has a handle. */
const openLink = async (infoHash: string) => {
  rig.send({ type: 'add-magnet', magnet: magnetOf(infoHash), ephemeral: true, hold: true })
  await vi.waitFor(() => expect(entryOf(infoHash)?.started).toBe(true))
  const handle = engine.ids.get(infoHash)!
  rig.send({ type: 'watch', viewer: 'page', handle, fileIndex: 0, fromOffset: 0, held: true })
  engine.withFiles.add(handle)
  await vi.waitFor(() => expect(engine.stopped.has(handle)).toBe(true), { timeout: 3_000 })
  return handle
}

/** What it sends for its Download of the second episode, up to the end of the save or its Cancel. */
const saveEpisode = async (handle: number) => {
  rig.send({ type: 'set-plan', handle, wanted: [1], firstLast: false })
  rig.send({ type: 'watch', viewer: 'page', handle, fileIndex: 1, held: false, bulk: true })
  await vi.waitFor(() => expect(fetches(handle)).toEqual(['E02']), { timeout: 3_000 })
  rig.send({ type: 'watch', viewer: 'page', handle, fileIndex: 0, fromOffset: 0, held: true })
  await vi.waitFor(() => expect(engine.stopped.has(handle)).toBe(true), { timeout: 3_000 })
}

beforeAll(async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
})

it.each([
  ['a torrent this browser never heard of', UNKNOWN],
  ['one listed as not on this device', SYNCED],
])('fetches only the episode the page saves, for %s', async (_, infoHash) => {
  const handle = await openLink(infoHash)
  await saveEpisode(handle)
  // the passes of the pump that follow leave it parked
  await new Promise((resolve) => setTimeout(resolve, 1_200))
  expect(fetches(handle)).toEqual([])
  expect(entryOf(infoHash)).toMatchObject({ ephemeral: true, started: true, wantedFiles: [1] })
  expect([...rig.of('worker-error'), ...rig.of('error'), ...rig.of('add-failed')]).toEqual([])
}, 20_000)

it.each([
  ['its magnet', PASTED, { type: 'add-magnet', magnet: magnetOf(PASTED) }],
  ['its .torrent', DROPPED, { type: 'add-torrent-file', bytes: new Uint8Array([1]), savePath: '/dl/' + DROPPED }],
])('fetches the whole pack once the person adds %s after the page\'s save', async (_, infoHash, message) => {
  const handle = await openLink(infoHash)
  await saveEpisode(handle)
  rig.send(message)
  await vi.waitFor(() => expect(fetches(handle)).toEqual(PACK), { timeout: 3_000 })
  await vi.waitFor(() => expect(entryOf(infoHash)?.ephemeral).toBe(false))
  // the next load restores from the entry
  expect(entryOf(infoHash)?.wantedFiles).toBeUndefined()
}, 20_000)

it.each([
  ['downloads it', CLEARED, { type: 'start', infoHash: CLEARED }],
  ['adds its magnet', CLEARED_PASTED, { type: 'add-magnet', magnet: magnetOf(CLEARED_PASTED) }],
  ['adds its .torrent', CLEARED_DROPPED, { type: 'add-torrent-file', bytes: new Uint8Array([1]), savePath: '/dl/' + CLEARED_DROPPED }],
])('fetches the whole pack once the page\'s episode was deleted for room and the person %s', async (_, infoHash, message) => {
  rig.send(message)
  await vi.waitFor(() => expect(entryOf(infoHash)?.started).toBe(true))
  const handle = engine.ids.get(infoHash)!
  engine.withFiles.add(handle)
  // past the pass that writes the choice of a torrent whose files are just known
  await new Promise((resolve) => setTimeout(resolve, 1_200))
  expect(fetches(handle)).toEqual(PACK)
  expect(entryOf(infoHash)).toMatchObject({ ephemeral: false, started: true })
  expect(entryOf(infoHash)?.wantedFiles).toBeUndefined()
}, 20_000)
