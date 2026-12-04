import type { Persisted } from '../../src/torrent/library'

import { expect, it, vi } from 'vitest'

import { MARGIN_BYTES } from '../../src/torrent/storage-budget'
import { ALLOWANCE_CHUNKS } from '../../src/torrent/window-plan'
import { DOWNLOADING, installWorkerGlobals, sessions } from '../utils/worker-rig'

/**
 * On a floating ceiling a cache film bigger than the room is never windowed while its writes land:
 * the whole film is wanted, nothing of it drops or trickles, and it is planned exactly as before
 * windows existed. A refused write shows where the ceiling is, and from then on the film is
 * windowed into it and restarted instead of being called too big, and the downloads the person keeps
 * are held to it too.
 *
 * Chromium raises its quota by what was written (measured on Chromium 149 in a frame, 2026-10-19),
 * so a 25 GiB film that grows a chunk at a time is bigger than the room at every step and has the
 * room all the same, until a write is refused at a limit it never states: off the record, in Stub's
 * frame, Chrome stated usage + 10 GiB and refused at 3.81 GiB (2026-12-05). The control of
 * `worker-window.test.ts` and `worker-window-room.test.ts`: the same film, cache and refusal, with
 * the quota floating.
 */

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const C = 64 * MiB
const PIECE = 16 * MiB
const FILM = 25 * GiB
const EARLIER = 1_200_000_000
const FILM_HASH = 'f'.repeat(40)
const EARLIER_HASH = 'e'.repeat(40)
const OLDER_HASH = 'd'.repeat(40)

const state = vi.hoisted(() => ({
  used: 0, held: 0, refused: false, keeps: [] as unknown[], events: [] as unknown[][], limits: [] as unknown[],
  chunks: [0, 1, 2, 200, 399], status: null as unknown, resumed: [] as number[], ahead: 0,
}))

// time moved on without waiting for it, past the add's hold, so recovery has the stopped film
const realNow = Date.now.bind(Date)
vi.spyOn(Date, 'now').mockImplementation(() => realNow() + state.ahead)

// what a film whose write was refused reports: stopped, with the error
const stopped = {
  paused: true, autoManaged: true, state: 3, totalDone: 0, downloadRate: 0, numPeers: 4, errorCode: 28, error: 'short write',
  activeSeconds: 0, seedingSeconds: 0, allTimeDownload: 0, allTimeUpload: 0, wasted: 0,
}

// two episodes watched before, cold and past their grace, more than the floor between them
const episode = (infoHash: string, lastUsedAt: number): Persisted => ({
  infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/cache/' + infoHash, addedAt: 1, lastUsedAt, started: true, ephemeral: true,
})

const usage = () => state.used + EARLIER * [1, 2].filter((h) => !sessions[0]?.removed.includes(h)).length
const reads: number[] = []
// what Chromium states: about 10 GiB of headroom above whatever is held
const rig = installWorkerGlobals({ estimate: async () => { reads.push(usage()); return { usage: usage(), quota: usage() + 10 * GiB } } })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  return {
    createSession: async () => fakeSession({
      // the restored episodes are handles 1 and 2, the film handle 3
      files: (h: number) => h === 3
        ? { storageIndex: 0, pieceLength: PIECE, numPieces: FILM / PIECE, totalSize: FILM, contentSize: FILM, files: [{ path: 'remux.mkv', offset: 0, size: FILM, pad: false }] }
        : { storageIndex: h, pieceLength: PIECE, numPieces: 84, totalSize: EARLIER, contentSize: EARLIER, files: [{ path: 'e01.mkv', offset: 0, size: EARLIER, pad: false }] },
      status: (h: number) => (h === 3 ? state.status : null),
      setStreamWindow: (h: number, _claims: unknown, opts: { keep?: unknown }) => { if (h === 3) state.keeps.push(opts.keep); return true },
      clearStreamWindow: () => {},
      cancelPieceRequests: () => {},
      pauseTorrent: () => {},
      resumeTorrent: (h: number) => { state.resumed.push(h) },
      // a watched torrent is started outside libtorrent's queue, by clearing its paused flag
      setFlags: (h: number, flags: number, mask: number) => { if (mask & 16 && !(flags & 16)) state.resumed.push(h) },
      bitfield: () => ({ numPieces: FILM / PIECE, pieceLength: PIECE, length: FILM, pieces: new Uint8Array(FILM / PIECE / 8).fill(0xff) }),
      setDownloadLimit: (...args: unknown[]) => { state.limits.push(args) },
      saveResumeData: async () => new Uint8Array([1]),
      forgetPieces: (...args: unknown[]) => { state.events.push(args); return { forgotten: 0, busy: 0 } },
    }),
    PRIORITY: { skip: 0 },
    TORRENT_FLAG: { uploadMode: 1, paused: 16, autoManaged: 32 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({
    usageOf: async (savePath: string) => (savePath.endsWith(FILM_HASH) ? state.held : savePath.endsWith(EARLIER_HASH) || savePath.endsWith(OLDER_HASH) ? EARLIER : 0),
    usageOfStorage: async (id: number) => (id === 0 ? state.held : 0),
    refusedFile: (id: number) => (state.refused && id === 0 ? 0 : undefined),
  }),
}))
vi.mock('../../src/torrent/chunked-storage', () => ({
  createChunkedStorage: () => ({
    chunkBytesOf: () => 64 * 1024 * 1024,
    chunksOf: () => [...state.chunks],
    footprint: () => state.held,
    drop: async (_savePath: string, _fileIndex: number, chunk: number) => {
      state.events.push(['drop', chunk])
      state.chunks = state.chunks.filter((k) => k !== chunk)
    },
  }),
}))
vi.mock('idb-keyval', () => {
  const store = new Map<string, unknown>([['ripple:torrents', [episode(OLDER_HASH, 1), episode(EARLIER_HASH, 2)]]])
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
  }
})

const chunks = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i)
// the chunks the window holds or wants
const kept = () => new Set([...state.chunks, ...((state.keeps.at(-1) ?? []) as { start: number, end: number }[])
  .flatMap(({ start, end }) => chunks(start, end).map((piece) => Math.floor(piece * PIECE / C)))])
const windowed = () => (rig.of('state').at(-1)?.torrents as { handle: number, windowed: boolean }[] | undefined)
  ?.find((t) => t.handle === 3)?.windowed

it('wants the whole film, keeps the cache, and drops and trickles nothing while its writes land', async () => {
  state.held = 2 * C
  state.used = 2 * C + MiB
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + FILM_HASH, ephemeral: true })
  await vi.waitFor(() => expect(rig.of('added')).toHaveLength(1))
  rig.send({ type: 'watch', viewer: 'player', handle: 3, fileIndex: 0, fromOffset: 0 })
  for (let step = 0; step < 3; step++) {
    state.used += C
    state.held += C
    rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + String(step).repeat(40) })
    rig.send({ type: 'watch', viewer: 'player', handle: 3, fileIndex: 0, fromOffset: (step + 1) * 100 * C })
    // a pass has read the usage after this move: the ponyfill's estimate and the platform's own
    await vi.waitFor(() => expect(reads.filter((used) => used === usage()).length).toBeGreaterThanOrEqual(2))
  }
  await new Promise((resolve) => setTimeout(resolve, 700))
  expect(state.keeps.length).toBeGreaterThan(3)
  expect(state.keeps.every((keep) => keep === undefined)).toBe(true)
  expect(rig.of('state').flatMap((s) => s.torrents as { windowed: boolean }[]).some((t) => t.windowed)).toBe(false)
  expect(state.events).toEqual([])
  // the restore's own: an episode whose entry holds no limit takes none, whatever its blob carried
  expect(state.limits).toEqual([[1, 0], [2, 0]])
  expect(sessions[0]!.removed, 'the cache went for a film that does not window').toEqual([])

  // ten more GiB in the origin: past the quota the worker first read, and every write still lands
  state.used += 10 * GiB
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + '8'.repeat(40) })
  await vi.waitFor(() => expect(reads.filter((used) => used === usage()).length).toBeGreaterThanOrEqual(2))
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(rig.of('storage-full').filter((m) => m.full), 'a film the browser has room for was called too big').toEqual([])
  state.used -= 10 * GiB

  // a write refused 10 GiB under the stated quota shows where the ceiling is: the film is windowed
  // into the room the refusal left it, the cache goes for it, and the film restarts at once rather
  // than at its backoff's first try, 5 s away
  const room = Math.floor((state.held + 2 * EARLIER - MARGIN_BYTES) / C) - ALLOWANCE_CHUNKS
  state.refused = true
  state.status = stopped
  state.resumed.length = 0
  state.ahead = 16_000
  await new Promise((resolve) => setTimeout(resolve, 700))
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + '9'.repeat(40) })
  await vi.waitFor(() => expect(windowed()).toBe(true), { timeout: 8_000 })
  expect(state.keeps.at(-1)).toBeDefined()
  expect(kept().size).toBeLessThanOrEqual(room)
  expect(sessions[0]!.removed).toEqual([1, 2])
  await vi.waitFor(() => expect(state.resumed).toContain(3), { timeout: 2_000 })

  // and once the film fills the room the cache left, the window gives back what is farthest from the reader
  state.status = DOWNLOADING
  state.used += 32 * C
  state.held += 32 * C
  state.chunks = [0, ...chunks(105, 300), 399]
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + 'a'.repeat(40) })
  await vi.waitFor(() => expect(kept().size).toBeLessThanOrEqual(room))
  expect(windowed()).toBe(true)
  expect(rig.of('storage-full').filter((m) => m.full), 'a film that plays through a window was called too big').toEqual([])

  // writes that land past where the refusal stopped are no full room either
  state.used += 4 * C
  state.held += 4 * C
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + 'b'.repeat(40) })
  await vi.waitFor(() => expect(reads.filter((used) => used === usage()).length).toBeGreaterThanOrEqual(2))
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(rig.of('storage-full').filter((m) => m.full), 'writes past the refusal were called a full room').toEqual([])

  // a download the person keeps, open on its download page, owes more than any cache: it is held to
  // the reserve as on a fixed ceiling, so it takes nothing from the film
  const page = rig.of('added').find((m) => String(m.magnet).endsWith('0'.repeat(40)))!.handle as number
  const from = reads.length
  rig.send({ type: 'watch', viewer: 'page', handle: page, fileIndex: 0, fromOffset: 0, held: true })
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + 'c'.repeat(40) })
  await vi.waitFor(() => expect(reads.length - from).toBeGreaterThanOrEqual(2))
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(rig.of('storage-full').filter((m) => m.full === true), 'a kept download took the film\'s room').toEqual([])
  expect(windowed()).toBe(true)
}, 15_000)
