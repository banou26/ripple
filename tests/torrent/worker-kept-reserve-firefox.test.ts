import type { Admit } from '../../src/torrent/opfs-storage'

import { expect, it, vi } from 'vitest'

import { RESERVE_BYTES } from '../../src/torrent/storage-budget'
import { installWorkerGlobals } from '../utils/worker-rig'

/**
 * Firefox kept-download reserve (APP-1300): on Firefox only, kept downloads stop short of the stated storage limit
 * by `keptReserve(limitBytes)` (1.56 GiB on a 10 GiB room) from the start, without waiting for a temporary film's
 * refused write. Windowing and storage-full on temporary films still wait for a film refusal.
 */

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const LIMIT = 10 * GiB
const STEP = 512 * MiB
const KEPT_HASH = 'a'.repeat(40)
const FILM_HASH = 'f'.repeat(40)
const FIREFOX_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0'

const state = vi.hoisted(() => ({
  used: 0, reads: 0, held: 0, filmHeld: 0, refused: undefined as number | undefined, filmRefused: undefined as number | undefined,
  graced: new Map<string, number>(),
  sharedAdmit: undefined as Admit | undefined, cacheAdmit: undefined as Admit | undefined,
}))

const rig = installWorkerGlobals({
  estimate: async () => {
    state.reads++
    return { usage: state.used, quota: LIMIT }
  },
  userAgent: FIREFOX_UA,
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
    usageOfStorage: async (id: number) => (id === 1 ? state.held : id === 2 ? state.filmHeld : 0),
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

const grow = (id: number, bytes: number) => {
  const admit = id === 1 ? state.sharedAdmit : state.cacheAdmit
  if ((admit && !admit(id, bytes)) || state.used + bytes > LIMIT) return false
  state.used += bytes
  return true
}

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

const played = (hash: string, bytes: number) => {
  state.graced.set(hash, bytes)
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + hash, ephemeral: true })
}

it('holds kept downloads short of the reserve from the start before any write is refused, while films use the reserve', async () => {
  state.used = LIMIT - RESERVE_BYTES - 7 * STEP
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + KEPT_HASH })
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + FILM_HASH, ephemeral: true })
  await vi.waitFor(() => expect(rig.of('added')).toHaveLength(2))
  await pass()

  let admitted = 0
  for (let step = 0; step < 20 && grow(1, STEP); step++) admitted++
  expect(admitted).toBe(7)
  expect(LIMIT - state.used).toBe(RESERVE_BYTES)
  expect(grow(1, 1)).toBe(false)

  // temporary films still write freely into the reserved 1.56 GiB
  expect(grow(2, STEP)).toBe(true)
  expect(full()).toBe(false)
  expect(windowed()).toBe(false)
})

it('reports a kept-only full origin ("kept") when a watched kept download is refused by the reserve before any film refusal', async () => {
  state.used = LIMIT - 2 * GiB
  state.held = 3 * GiB
  rig.send({ type: 'watch', viewer: 'page', handle: 1, fileIndex: 0, fromOffset: 0, held: true })
  await pass()
  expect(grow(1, GiB)).toBe(false)
  state.refused = 0
  await pass()
  expect(full()).toBe('kept')

  state.used = LIMIT - 4 * GiB
  await pass()
  expect(full()).toBe(false)
  rig.send({ type: 'unwatch', viewer: 'page' })
  state.refused = undefined
})

it('counts graced cache toward kept room and applies the reserve when a temporary film is converted to kept', async () => {
  state.used = LIMIT - RESERVE_BYTES - STEP
  played('c'.repeat(40), 2 * STEP)
  await pass()
  expect(grow(1, 3 * STEP + 1)).toBe(false)
  expect(grow(1, 3 * STEP)).toBe(true)
  state.graced.clear()

  state.used = LIMIT - RESERVE_BYTES - 2 * STEP
  await pass()
  expect(grow(2, STEP)).toBe(true)
  expect(grow(1, STEP + 1)).toBe(false)
  expect(grow(1, STEP)).toBe(true)

  rig.send({ type: 'set-temporary', infoHash: FILM_HASH, temporary: false })
  await pass()
  expect(grow(2, 1)).toBe(false)
  rig.send({ type: 'set-temporary', infoHash: FILM_HASH, temporary: true })
  await pass()
})

it('waits for a film refusal to window the temporary film, then gives it its window alongside a kept download at the reserve', async () => {
  state.used = LIMIT - RESERVE_BYTES
  state.held = GiB
  rig.send({ type: 'watch', viewer: 'library-player', handle: 1, fileIndex: 0, fromOffset: 0 })
  rig.send({ type: 'watch', viewer: 'player', handle: 2, fileIndex: 0, fromOffset: 0 })
  await pass()
  expect(windowed()).toBe(false)
  expect(full()).toBe(false)

  // the temporary film writes into the reserved 1.56 GiB until Firefox refuses at the real 10 GiB limit,
  // setting refusedCeiling = 10 GiB so it windows cleanly without calling the film too big
  state.filmHeld = RESERVE_BYTES
  state.used = LIMIT
  state.filmRefused = 0
  await pass()
  await vi.waitFor(() => expect(windowed()).toBe(true), { timeout: 5_000 })
  expect(full()).toBe(false)

  rig.send({ type: 'unwatch', viewer: 'player' })
  rig.send({ type: 'unwatch', viewer: 'library-player' })
  state.filmHeld = 0
  state.filmRefused = undefined
})
