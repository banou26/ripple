import { afterEach, beforeEach, expect, vi } from 'vitest'

import { DOWNLOADING, fakeSession, installWorkerGlobals, sessions } from './worker-rig'

/**
 * A worker over temporary batch torrents, for `worker-window-batch*.test.ts`. Each torrent is a list of files held as
 * 64 MiB chunks in 16 MiB pieces, its handle is its storage id, and the origin holds 60 MiB of other data besides.
 *
 * `vi.mock` is hoisted per test file, so each file mocks the engine, the two storages and IndexedDB itself, with the
 * factories here ({@link engine}, {@link hybridStorage}, {@link chunkedStorage}, {@link keyval}), and then calls
 * {@link installBatch} with the quota its browser states.
 */

export const MiB = 1024 * 1024
export const GiB = 1024 * MiB
export const C = 64 * MiB
const PIECE = 16 * MiB
const OTHER = 60 * MiB

export type Batch = { sizes: number[], chunks: number[][] }

export const state = {
  // the engine's handles, to the torrent each was added for
  hashes: new Map<number, string>(),
  torrents: new Map<string, Batch>(),
  events: [] as unknown[][],
  // what a resume save waits on before it lands
  saving: Promise.resolve() as Promise<unknown>,
  // whether forgetting a piece finds it still downloading
  busy: false,
  ahead: 0,
  // the file of each handle whose write the browser last refused
  refused: new Map<number, number>(),
  // the reads the engine has not answered, each answered by calling it
  reading: [] as (() => void)[],
  // data the origin holds besides, for as long as a case needs it
  extra: 0,
}

// time moved on without waiting for it, so a torrent added in a case is past its grace
const realNow = Date.now.bind(Date)
vi.spyOn(Date, 'now').mockImplementation(() => realNow() + state.ahead)

const heldOf = ({ sizes, chunks }: Batch, i: number) => (chunks[i] ?? []).reduce((sum, k) => sum + Math.min(C, sizes[i]! - k * C), 0)
const totalOf = (t: Batch | undefined) => (t ? t.sizes.reduce((sum, _, i) => sum + heldOf(t, i), 0) : 0)
const torrentOf = (h: number) => state.torrents.get(state.hashes.get(h) ?? '')
export const usage = () => [...state.hashes].filter(([h]) => !sessions[0]?.removed.includes(h)).reduce((sum, [h]) => sum + totalOf(torrentOf(h)), OTHER + state.extra)

export const engine = () => ({
  createSession: async () => fakeSession({
    addMagnet: (magnet: string) => { const h = state.hashes.size + 1; state.hashes.set(h, magnet.slice(-40)); return h },
    status: (h: number) => (torrentOf(h) ? DOWNLOADING : null),
    files: (h: number) => {
      const t = torrentOf(h)
      if (!t) return null
      const total = t.sizes.reduce((sum, size) => sum + size, 0)
      const files = t.sizes.map((size, i) => ({ path: `e${i + 1}.mkv`, offset: t.sizes.slice(0, i).reduce((sum, s) => sum + s, 0), size, pad: false }))
      return { storageIndex: h, pieceLength: PIECE, numPieces: Math.ceil(total / PIECE), totalSize: total, contentSize: total, files }
    },
    setStreamWindow: () => true,
    clearStreamWindow: () => {},
    cancelPieceRequests: () => {},
    pauseTorrent: () => {},
    resumeTorrent: () => {},
    setDownloadLimit: () => {},
    saveResumeData: async (h: number) => {
      state.events.push(['saving', h])
      await state.saving
      state.events.push(['save', h])
      return new Uint8Array([1])
    },
    forgetPieces: (h: number, pieces: Iterable<number>) => {
      state.events.push(['forget', h, [...pieces][0]])
      return { forgotten: 0, busy: state.busy ? 1 : 0 }
    },
    read: () => new Promise<Uint8Array>((resolve) => { state.reading.push(() => resolve(new Uint8Array(1))) }),
  }),
  PRIORITY: { skip: 0 },
  TORRENT_FLAG: { uploadMode: 1 },
})

export const hybridStorage = () => ({
  usageOf: async (savePath: string) => totalOf(state.torrents.get(savePath.slice(-40))),
  usageOfStorage: async (id: number, fileIndex?: number) => {
    const t = torrentOf(id)
    return t && fileIndex !== undefined ? heldOf(t, fileIndex) : totalOf(t)
  },
  refusedFile: (id: number) => state.refused.get(id),
})

export const chunkedStorage = () => ({
  chunkBytesOf: () => C,
  chunksOf: (savePath: string, fileIndex: number) => [...state.torrents.get(savePath.slice(-40))?.chunks[fileIndex] ?? []],
  footprint: () => 0,
  drop: async (savePath: string, fileIndex: number, chunk: number) => {
    const t = state.torrents.get(savePath.slice(-40))!
    state.events.push(['drop', savePath.slice(-40), fileIndex, chunk])
    t.chunks[fileIndex] = t.chunks[fileIndex]!.filter((k) => k !== chunk)
  },
})

export const keyval = () => {
  const store = new Map<string, unknown>()
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
  }
}

export const chunks = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i)

/** The worker's globals, with `quota` the figure the browser states for a usage, and what a case does to it. */
export const installBatch = (quota: (used: number) => number) => {
  const reads: number[] = []
  const rig = installWorkerGlobals({ estimate: async () => { const used = usage(); reads.push(used); return { usage: used, quota: quota(used) } } })
  // each case's own torrents, removed after it whatever it ends on, and what was posted since it started
  const added: number[] = []
  let mark = 0
  let dummies = 0
  // until no usage has been read for 300 ms, as after a pass has ended
  const ended = async () => {
    for (let seen = -1; seen !== reads.length;) {
      seen = reads.length
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }
  beforeEach(() => { mark = rig.posted.length })
  afterEach(() => {
    state.saving = Promise.resolve()
    state.refused.clear()
    for (const answer of state.reading.splice(0)) answer()
    for (const handle of added.splice(0)) rig.send({ type: 'remove', handle })
  })
  const add = async (hash: string, batch: Batch): Promise<number> => {
    state.torrents.set(hash, batch)
    rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + hash, ephemeral: true })
    await vi.waitFor(() => expect(rig.of('added').some((m) => String(m.magnet).endsWith(hash))).toBe(true))
    const h = rig.of('added').find((m) => String(m.magnet).endsWith(hash))!.handle as number
    added.push(h)
    return h
  }
  /**
   * A pass has read the usage as it is now, and has ended and dropped what it gave up. Ended, not only started: a
   * full verdict runs the orphan sweep, which then reads the usage every 250 ms for up to 4 s, waiting for the room to
   * come back, and reports the verdict only after that.
   */
  const pass = async () => {
    const from = reads.length
    const now = usage()
    rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + (++dummies).toString(16).padStart(40, '0') })
    await vi.waitFor(() => expect(reads.slice(from).filter((used) => used === now).length).toBeGreaterThanOrEqual(1))
    await ended()
  }
  return {
    rig,
    drops: (hash: string) => state.events.filter(([what, of]) => what === 'drop' && of === hash).map(([, , fileIndex, chunk]) => [fileIndex, chunk]),
    windowed: (h: number) => (rig.of('state').at(-1)?.torrents as { handle: number, windowed: boolean }[] | undefined)
      ?.find((t) => t.handle === h)?.windowed,
    grow: (hash: string, fileIndex: number, held: number) => { state.torrents.get(hash)!.chunks[fileIndex] = chunks(0, held) },
    watch: (handle: number, fileIndex: number, viewer = 'player', prepare = false) =>
      rig.send({ type: 'watch', viewer, handle, fileIndex, fromOffset: 0, ...(prepare ? { prepare } : {}) }),
    full: () => rig.posted.slice(mark).filter((m) => m.type === 'storage-full' && m.full === true),
    add,
    pass,
    /**
     * The browser refuses a write of another temporary film with the origin at `limit`, which is the ceiling from then
     * on. The film holds all of itself, so it owes nothing, and nothing watches it after.
     */
    refuseAt: async (limit: number) => {
      const h = await add('fe'.repeat(20), { sizes: [C], chunks: [[0]] })
      rig.send({ type: 'watch', viewer: 'refused', handle: h, fileIndex: 0, fromOffset: 0 })
      state.refused.set(h, 0)
      state.extra = limit - usage()
      await pass()
      state.extra = 0
      state.refused.delete(h)
      rig.send({ type: 'unwatch', viewer: 'refused' })
    },
    /** The pass the worker runs every 10 s has ended, so the next one is 10 s away. */
    tick: async () => {
      const from = reads.length
      await vi.waitFor(() => expect(reads.length).toBeGreaterThan(from), { timeout: 11_000 })
      await ended()
    },
  }
}
