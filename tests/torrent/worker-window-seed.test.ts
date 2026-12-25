import { describe, expect, it, vi } from 'vitest'

import { installWorkerGlobals } from '../utils/worker-rig'

/**
 * A temporary film that holds every piece, watched through a window, now that the engine forgets a seed's pieces
 * (libtorrent-wasm 0.3.36). Its slack stays held, since forgetting it would fetch again bytes it has. What its window
 * no longer keeps is given back as from any windowed film, and once: no chunk dropped is one the window wants. The
 * numbers are worker-window.test.ts's: a 25 GiB film of 16 MiB pieces in 64 MiB chunks, a ceiling of 10 GiB.
 */

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const C = 64 * MiB
const PIECE = 16 * MiB
const FILM = 25 * GiB
const FILM_HASH = 'f'.repeat(40)
const LAST = FILM / C - 1
const PER_CHUNK = C / PIECE

const state = vi.hoisted(() => ({
  used: 0,
  held: 0,
  refused: false,
  chunks: [] as number[],
  events: [] as (string | number)[][],
  keeps: [] as unknown[],
  pieces: new Uint8Array(0),
  // a state other than what the pieces held say, for the control
  forced: null as number | null,
}))

const rig = installWorkerGlobals({ estimate: async () => ({ usage: state.used, quota: 10 * GiB }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  const all = () => state.pieces.every((byte) => byte === 0xff)
  return {
    createSession: async () => fakeSession({
      // libtorrent's seeding (5) while every piece is held, and finished (4) once one is forgotten
      status: (h: number) => ({ ...DOWNLOADING, state: h === 1 ? state.forced ?? (all() ? 5 : 4) : 3 }),
      files: (h: number) => h === 1
        ? { storageIndex: 0, pieceLength: PIECE, numPieces: FILM / PIECE, totalSize: FILM, contentSize: FILM, files: [{ path: 'remux.mkv', offset: 0, size: FILM, pad: false }] }
        : { storageIndex: 1, pieceLength: PIECE, numPieces: 1, totalSize: PIECE, contentSize: PIECE, files: [{ path: 'small.mkv', offset: 0, size: PIECE, pad: false }] },
      setStreamWindow: (h: number, _claims: unknown, opts: { keep?: unknown }) => { if (h === 1) state.keeps.push(opts.keep); return true },
      clearStreamWindow: () => {},
      cancelPieceRequests: () => {},
      pauseTorrent: () => {},
      resumeTorrent: () => {},
      setDownloadLimit: () => {},
      bitfield: (h: number) => (h === 1 ? { numPieces: FILM / PIECE, pieceLength: PIECE, length: FILM, pieces: state.pieces } : null),
      saveResumeData: async (h: number) => { if (h === 1) state.events.push(['save']); return new Uint8Array([1]) },
      read: () => new Promise(() => {}),
      forgetPieces: (_h: number, pieces: Iterable<number>) => {
        const list = [...pieces]
        let forgotten = 0
        for (const p of list) {
          const bit = 0x80 >> (p & 7)
          if (state.pieces[p >> 3]! & bit) { state.pieces[p >> 3]! &= ~bit; forgotten++ }
        }
        state.events.push(['forget', Math.floor(list[0]! / PER_CHUNK), forgotten])
        return { forgotten, busy: 0 }
      },
    }),
    PRIORITY: { skip: 0 },
    TORRENT_FLAG: { uploadMode: 1 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({
    usageOf: async (savePath: string) => (savePath.endsWith(FILM_HASH) ? state.held : 0),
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
      state.chunks = state.chunks.filter((c) => c !== chunk)
    },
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

let dummies = 0
// a budget pass, which an add asks for
const pass = async () => {
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + (++dummies).toString(16).padStart(40, '0') })
  await new Promise((resolve) => setTimeout(resolve, 700))
}
const drops = () => state.events.filter(([what]) => what === 'drop').map(([, chunk]) => chunk)
const chunks = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i)
/** What happened to `chunk`, and the saves of the film among it, from the moment it was given up. */
const of = (chunk: number) => state.events.slice(state.events.findIndex(([what, at]) => what === 'forget' && at === chunk))
  .filter(([, at]) => at === undefined || at === chunk)

describe('a temporary film that holds every piece, watched through a window', () => {
  it('keeps its slack, and forgets it once the film is no longer a seed', async () => {
    state.pieces = new Uint8Array(FILM / PIECE / 8).fill(0xff)
    // its two ends on disk, all the window keeps of it, so nothing is dropped
    state.chunks = [0, LAST]
    state.held = 2 * C
    state.used = 2 * C + MiB
    await import('../../src/torrent/worker')
    await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
    rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + FILM_HASH, ephemeral: true })
    await vi.waitFor(() => expect(rig.of('added')).toHaveLength(1))
    rig.send({ type: 'watch', viewer: 'player', handle: 1, fileIndex: 0, fromOffset: 0 })
    // the browser refuses a write at the stated 10 GiB, which windows the film
    state.held = 10 * GiB - MiB
    state.used = 10 * GiB
    state.refused = true
    await pass()
    await vi.waitFor(() => expect(state.keeps.at(-1)).toBeDefined())
    state.held = 3 * C
    state.used = 3 * C + MiB
    state.refused = false
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(state.events.filter(([what]) => what === 'forget'), 'a seed forgot pieces it holds').toEqual([])

    // THE CONTROL: the same film read as finished, as one with a chunk given back is, forgets its held slack
    state.forced = 4
    await vi.waitFor(() => expect(state.events.some(([what]) => what === 'forget')).toBe(true))
    state.forced = null
  })

  it('gives back the chunks its window does not keep, in the order a restore trusts, and never again', async () => {
    state.pieces.fill(0xff)
    state.events.length = 0
    state.chunks = [...chunks(0, 20), ...chunks(200, 340), LAST]
    await pass()
    await vi.waitFor(() => expect(drops()).toEqual(chunks(334, 340)))
    expect(of(339)).toEqual([['forget', 339, PER_CHUNK], ['save'], ['forget', 339, 0], ['drop', 339]])

    // the window wants none of what went, so nothing of it is fetched and given back again
    const want = state.keeps.at(-1) as { start: number, end: number }[]
    expect(want.filter(({ start, end }) => start < 340 * PER_CHUNK && 334 * PER_CHUNK < end)).toEqual([])
    state.events.length = 0
    await pass()
    await pass()
    expect(drops()).toEqual([])
  })
})
