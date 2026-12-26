import type { Admit } from '../../src/torrent/opfs-storage'

import { expect, it, vi } from 'vitest'

import { RESERVE_BYTES } from '../../src/torrent/storage-budget'
import { installWorkerGlobals } from '../utils/worker-rig'
import { jumpingTime } from '../faster-time'

jumpingTime()

/**
 * The room downloads the person keeps leave for a temporary film (RIPPLE-185), on a room Firefox holds fixed at
 * 10 GiB, known once the browser refuses a write there. The storages ask the engine before a write grows what browser
 * storage is charged; this drives that question the way their writes do, with the browser's own refusal past the real
 * limit.
 */

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const LIMIT = 10 * GiB
const STEP = 512 * MiB
const KEPT_HASH = 'a'.repeat(40)
const FILM_HASH = 'f'.repeat(40)

const state = vi.hoisted(() => ({
  used: 0, reads: 0, held: 0, refused: undefined as number | undefined, filmRefused: undefined as number | undefined,
  // what each temporary torrent a page played seconds ago holds, by hash, and no one has played it since
  graced: new Map<string, number>(),
  // what each storage was built to ask: the person's download is in the shared root, the film in the cache
  sharedAdmit: undefined as Admit | undefined, cacheAdmit: undefined as Admit | undefined,
  slow: null as Promise<void> | null,
  reported: undefined as number | undefined,
  nonFileBytes: undefined as number | undefined,
}))

const quota = () => 10 * 1024 * 1024 * 1024
const rig = installWorkerGlobals({
  estimate: async () => {
    state.reads++
    const slow = state.slow
    state.slow = null
    if (slow) await slow
    const usage = state.reported ?? state.used
    const usageDetails = state.nonFileBytes === undefined ? undefined : { fileSystem: usage - state.nonFileBytes }
    return { usage, quota: quota(), usageDetails }
  },
})

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  const MiB = 1024 * 1024
  const GiB = 1024 * MiB
  const layout = (storageIndex: number, size: number) =>
    ({ storageIndex, pieceLength: 16 * MiB, numPieces: size / (16 * MiB), totalSize: size, contentSize: size, files: [{ path: 'film.mkv', offset: 0, size, pad: false }] })
  return {
    createSession: async () => fakeSession({
      // the person's own download is handle 1, the temporary film handle 2
      files: (h: number) => (h === 1 ? layout(1, 4 * GiB) : h === 2 ? layout(2, 3 * GiB) : null),
      setStreamWindow: () => true,
      clearStreamWindow: () => {},
      cancelPieceRequests: () => {},
      pauseTorrent: () => {},
      resumeTorrent: () => {},
      setDownloadLimit: () => {},
      saveResumeData: async () => new Uint8Array([1]),
      forgetPieces: () => ({ forgotten: 0, busy: 0 }),
    }),
    PRIORITY: { skip: 0 },
    TORRENT_FLAG: { uploadMode: 1, paused: 16, autoManaged: 32 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({
    usageOf: async (savePath: string) => state.graced.get(savePath.slice(-40)) ?? 0,
    usageOfStorage: async (id: number) => (id === 1 ? state.held : 0),
    refusedFile: (id: number) => (id === 1 ? state.refused : id === 2 ? state.filmRefused : undefined),
  }),
}))
vi.mock('../../src/torrent/opfs-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/opfs-storage')>()),
  createResilientStorage: (admit?: Admit) => {
    state.sharedAdmit = admit
    return {}
  },
}))
vi.mock('../../src/torrent/chunked-storage', () => ({
  createChunkedStorage: (_chunkBytes: number, admit?: Admit) => {
    state.cacheAdmit = admit
    return { chunkBytesOf: () => 64 * 1024 * 1024, chunksOf: () => [], footprint: () => 0, drop: async () => {} }
  },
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

// a write as it lands: the storage holding it asks the engine first, then the browser refuses what is past its limit
const grow = (id: number, bytes: number) => {
  const admit = id === 1 ? state.sharedAdmit : state.cacheAdmit
  if ((admit && !admit(id, bytes)) || state.used + bytes > quota()) return false
  state.used += bytes
  return true
}

// an add starts a pass, and each is a torrent of its own, since adding one again does not
let adds = 0
const pass = async () => {
  const before = state.reads
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + String(++adds).padStart(40, '0') })
  await vi.waitFor(() => expect(state.reads).toBeGreaterThan(before))
  await new Promise((resolve) => setTimeout(resolve, 300))
}

const windowed = () => (rig.of('state').at(-1)?.torrents as { handle: number, windowed: boolean }[] | undefined)
  ?.find((t) => t.handle === 2)?.windowed

const full = () => rig.of('storage-full').at(-1)?.full ?? false

const ephemeral = (handle: number) => (rig.of('state').at(-1)?.torrents as { handle: number, ephemeral: boolean }[] | undefined)
  ?.find((t) => t.handle === handle)?.ephemeral

it('stops a download the person keeps short of the reserve once a write was refused, and a temporary film then plays through its window', async () => {
  // room for seven steps past the reserve
  state.used = LIMIT - RESERVE_BYTES - 7 * STEP
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + KEPT_HASH })
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + FILM_HASH, ephemeral: true })
  await vi.waitFor(() => expect(rig.of('added')).toHaveLength(2))
  await pass()

  // THE CONTROL: a stated limit is no ceiling until the browser refuses a temporary film's write, so the download
  // grows past the reserve to the browser's own limit, and its own refusal shows nothing: one write of it can grow its
  // file by gigabytes, far under the ceiling
  for (let round = 0; round < 2; round++) {
    state.used = LIMIT - RESERVE_BYTES - 7 * STEP
    let grew = 0
    for (let step = 0; step < 20 && grow(1, STEP); step++) grew++
    expect(grew).toBe(10)
    expect(grow(1, LIMIT - state.used)).toBe(true)
    expect(grow(1, 1)).toBe(false)
    state.refused = 0
    await pass()
  }
  // a film's write refused there: the room from then on
  rig.send({ type: 'watch', viewer: 'player', handle: 2, fileIndex: 0, fromOffset: 0 })
  state.filmRefused = 0
  await pass()
  rig.send({ type: 'unwatch', viewer: 'player' })
  state.filmRefused = undefined
  state.refused = undefined
  // the person then removed other downloads, and the room the refusal showed holds this one to the reserve
  state.used = LIMIT - RESERVE_BYTES - 7 * STEP
  await pass()

  let admitted = 0
  for (let step = 0; step < 20 && grow(1, STEP); step++) admitted++
  expect(admitted).toBe(7)
  expect(LIMIT - state.used).toBe(RESERVE_BYTES)

  rig.send({ type: 'watch', viewer: 'player', handle: 2, fileIndex: 0, fromOffset: 0 })
  await vi.waitFor(() => expect(windowed()).toBe(true), { timeout: 5_000 })
  expect(full(), 'the film was called too big').toBe(false)

  // the film's own writes are never refused, whatever the person's downloads have left
  expect(grow(2, STEP)).toBe(true)
  expect(grow(1, 1)).toBe(false)
  rig.send({ type: 'unwatch', viewer: 'player' })
})

// Ripple's own player on the person's download while the film plays: the 3 GiB that download is short of will never be
// written past the reserve, so it is no room the film has to leave
it('keeps the film its window while a download the person keeps, stopped at the reserve, is watched too', async () => {
  state.used = LIMIT - RESERVE_BYTES
  state.held = GiB
  rig.send({ type: 'watch', viewer: 'library-player', handle: 1, fileIndex: 0, fromOffset: 0 })
  await pass()
  await vi.waitFor(() => expect(windowed()).toBe(false), { timeout: 5_000 })

  rig.send({ type: 'watch', viewer: 'player', handle: 2, fileIndex: 0, fromOffset: 0 })
  await vi.waitFor(() => expect(windowed()).toBe(true), { timeout: 5_000 })
  expect(full(), 'the film was called too big').toBe(false)

  // a library already 16 chunks into the reserve leaves the film 8, too few for a window
  state.used = LIMIT - RESERVE_BYTES + 16 * 64 * MiB
  await pass()
  await vi.waitFor(() => expect(windowed()).toBe(false), { timeout: 5_000 })
  rig.send({ type: 'unwatch', viewer: 'player' })
  rig.send({ type: 'unwatch', viewer: 'library-player' })
})

it('says a download the person keeps is out of storage space when the reserve refuses it', async () => {
  // 2 GiB free, and the download page's file owes 1 GiB of its 4
  state.used = LIMIT - 2 * GiB
  state.held = 3 * GiB
  rig.send({ type: 'watch', viewer: 'page', handle: 1, fileIndex: 0, fromOffset: 0, held: true })
  await pass()
  expect(full(), 'THE CONTROL: nothing was refused').toBe(false)

  state.refused = 0
  await pass()
  expect(full()).toBe('kept')

  // the person removed a download: the room is back, and so is the line
  state.used = LIMIT - 4 * GiB
  await pass()
  expect(full()).toBe(false)
  rig.send({ type: 'unwatch', viewer: 'page' })
  state.refused = undefined
})

it.each<{ report: string, seen: number, other?: number, detailed?: boolean, copying?: 'running' | 'done' }>([
  { report: 'an old figure', seen: 0 },
  { report: 'half the write', seen: STEP },
  { report: 'the whole write', seen: GiB },
  { report: 'more than the write', seen: GiB, other: STEP },
  { report: 'only other storage', seen: 0, other: STEP, detailed: true },
  { report: 'other storage and half the write', seen: STEP, other: STEP, detailed: true },
  { report: 'only a copy being added to the library', seen: 0, other: STEP, copying: 'running' },
  { report: 'a copy that just finished', seen: 0, other: STEP, copying: 'done' },
])('counts a write once when the browser reports $report', async ({ seen, other = 0, detailed, copying }) => {
  state.used = LIMIT - 6 * GiB
  state.nonFileBytes = detailed ? 0 : undefined
  await pass()
  // The first GiB is already in the answer. The next is still being written.
  expect(grow(1, GiB)).toBe(true)
  const copy = { type: 'reserve-storage', infoHash: '7'.repeat(40) }
  if (copying) rig.send({ ...copy, on: true })
  state.used += other
  if (copying === 'done') rig.send({ ...copy, on: false })
  if (detailed) state.nonFileBytes = other
  state.reported = state.used + seen
  const gate = Promise.withResolvers<void>()
  state.slow = gate.promise
  try {
    const before = state.reads
    rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + String(++adds).padStart(40, '0') })
    await vi.waitFor(() => expect(state.reads).toBeGreaterThan(before))
    expect(grow(1, GiB)).toBe(true)
    gate.resolve()
    await new Promise((resolve) => setTimeout(resolve, 300))
    const left = LIMIT - state.used - RESERVE_BYTES
    expect(grow(1, left + 1)).toBe(false)
    expect(grow(1, left)).toBe(true)
    expect(LIMIT - state.used).toBe(RESERVE_BYTES)
  } finally {
    gate.resolve()
    state.reported = undefined
    state.nonFileBytes = undefined
    if (copying) rig.send({ ...copy, on: false })
  }
})

// Stub's frame shares this engine, and drops its film on a full origin: only a player of the person's own torrent stops
it('tells a temporary film playing in the reserve that only the person\'s own downloads are out of room', async () => {
  state.used = LIMIT - RESERVE_BYTES
  state.held = GiB
  rig.send({ type: 'watch', viewer: 'page', handle: 1, fileIndex: 0, fromOffset: 0, held: true })
  rig.send({ type: 'watch', viewer: 'player', handle: 2, fileIndex: 0, fromOffset: 0 })
  await pass()
  await vi.waitFor(() => expect(windowed()).toBe(true), { timeout: 5_000 })
  expect(full(), 'THE CONTROL: nothing was refused').toBe(false)

  expect(grow(1, 64 * MiB)).toBe(false)
  state.refused = 0
  await pass()
  expect(windowed()).toBe(true)
  expect(full()).toBe('kept')
  expect([ephemeral(1), ephemeral(2)]).toEqual([false, true])
  rig.send({ type: 'unwatch', viewer: 'player' })
  rig.send({ type: 'unwatch', viewer: 'page' })
  state.refused = undefined
  await pass()
})

// the cache a page played seconds ago is given up once its grace ends; each case adds its own, as the grace is 15 s
const played = (hash: string, bytes: number) => {
  state.graced.set(hash, bytes)
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + hash, ephemeral: true })
}

it('lets a download the person keeps grow into the room of cache in its grace', async () => {
  state.used = LIMIT - RESERVE_BYTES - STEP
  played('c'.repeat(40), 2 * STEP)
  await pass()
  expect(grow(1, 3 * STEP + 1)).toBe(false)
  expect(grow(1, 3 * STEP)).toBe(true)
  state.graced.clear()
})

it('leaves a film only the room a watched download the person keeps cannot take, cache in its grace included', async () => {
  state.used = LIMIT - RESERVE_BYTES
  state.held = GiB
  rig.send({ type: 'watch', viewer: 'page', handle: 1, fileIndex: 0, fromOffset: 0, held: true })
  rig.send({ type: 'watch', viewer: 'player', handle: 2, fileIndex: 0, fromOffset: 0 })
  await pass()
  await vi.waitFor(() => expect(windowed()).toBe(true), { timeout: 5_000 })

  // 16 chunks of it, which the download may take once they are given up, leave the film 8
  played('e'.repeat(40), 16 * 64 * MiB)
  await pass()
  await vi.waitFor(() => expect(windowed()).toBe(false), { timeout: 5_000 })
  rig.send({ type: 'unwatch', viewer: 'player' })
  rig.send({ type: 'unwatch', viewer: 'page' })
  state.graced.clear()
})

it('owes the whole of a temporary torrent a download page holds, which the reserve never stops', async () => {
  state.used = LIMIT - 32 * MiB
  state.held = 0
  rig.send({ type: 'watch', viewer: 'page', handle: 1, fileIndex: 0, fromOffset: 0, held: true })
  await pass()
  expect(full(), 'THE CONTROL: the person\'s own download owes only what the reserve lets it write').toBe(false)

  rig.send({ type: 'unwatch', viewer: 'page' })
  rig.send({ type: 'watch', viewer: 'page', handle: 2, fileIndex: 0, fromOffset: 0, held: true })
  await pass()
  expect(full()).toBe(true)
  rig.send({ type: 'unwatch', viewer: 'page' })
})

it('counts a temporary film\'s growth in the cache, and stops it once the person keeps it', async () => {
  state.used = LIMIT - RESERVE_BYTES - 2 * STEP
  await pass()
  // a temporary film growing between passes takes room that the person's download may not also claim
  expect(grow(2, STEP)).toBe(true)
  expect(grow(1, STEP + 1)).toBe(false)
  expect(grow(1, STEP)).toBe(true)

  // once the person keeps a torrent whose bytes live in the cache, the reserve stops it too
  rig.send({ type: 'set-temporary', infoHash: FILM_HASH, temporary: false })
  await pass()
  expect(grow(2, 1)).toBe(false)
  rig.send({ type: 'set-temporary', infoHash: FILM_HASH, temporary: true })
  await pass()
})
