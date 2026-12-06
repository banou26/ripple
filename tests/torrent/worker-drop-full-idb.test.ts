import type { Persisted } from '../../src/torrent/library'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installWorkerGlobals, sessions } from '../utils/worker-rig'

/**
 * When Firefox shares one temporary origin quota across OPFS and IndexedDB, filling the room refuses
 * OPFS writes and can refuse IndexedDB `persistResume` / `patchList` calls with `QuotaExceededError`
 * (followed by `InvalidStateError` until `db.onclose` clears `idb-keyval`'s cached connection).
 * `dropOutside` and `deleteOwn` must still delete the replaceable bytes first so storage clears and
 * resume data can be saved again, while keeping private torrents without a `.torrent` file and
 * refusing to drop anything on non-quota errors.
 */

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const C = 64 * MiB
const PIECE = 16 * MiB
const LIMIT = 2 * GiB
const FULL_THRESHOLD = LIMIT - 32 * MiB

type HostedTorrent = {
  sizes: number[]
  chunks: number[][]
  ownBytes: number[]
}

const state = vi.hoisted(() => ({
  hashes: new Map<number, string>(),
  torrents: new Map<string, HostedTorrent>(),
  privateHandles: new Set<number>(),
  refused: new Map<number, number>(),
  store: new Map<string, unknown>(),
  delCalls: [] as string[],
  events: [] as unknown[][],
  reads: [] as number[],
  extra: 0,
  ahead: 0,
  saveError: null as Error | null,
  delError: null as Error | null,
  holdSaveFor: null as number | null,
  pendingSaves: new Map<number, (err: Error) => void>(),
  pendingClose: false,
  failUpdateWhenFull: false,
  delayNextReclaim: 0,
  delayedReclaim: new Map<number, number>(),
}))

const realNow = Date.now.bind(Date)
vi.spyOn(Date, 'now').mockImplementation(() => realNow() + state.ahead)

const heldCacheOf = ({ sizes, chunks }: HostedTorrent, i: number) =>
  (chunks[i] ?? []).reduce((sum, k) => sum + Math.min(C, sizes[i]! - k * C), 0)

const totalOf = (t: HostedTorrent | undefined) => {
  if (!t) return 0
  return t.sizes.reduce((sum, _, i) => sum + heldCacheOf(t, i) + (t.ownBytes[i] ?? 0), 0)
}

const torrentOf = (h: number) => state.torrents.get(state.hashes.get(h) ?? '')

const usage = () => {
  let total = state.extra
  for (const [h, hash] of state.hashes) {
    const removed = sessions[0]?.removed.includes(h)
    if (removed && !state.delayedReclaim.has(h)) continue
    total += totalOf(state.torrents.get(hash))
  }
  return total
}

const chunks = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i)

const idbWriteCheck = (kind: 'set' | 'update') => {
  if (state.pendingClose) {
    state.pendingClose = false
    throw new DOMException('A mutation operation was attempted on a database that did not allow mutations.', 'InvalidStateError')
  }
  const full = kind === 'set' ? usage() >= FULL_THRESHOLD : state.failUpdateWhenFull && usage() >= FULL_THRESHOLD
  if (full) {
    state.pendingClose = true
    throw new DOMException('The current transaction exceeded its quota limitations.', 'QuotaExceededError')
  }
}

const rig = installWorkerGlobals({
  estimate: async () => {
    for (const [h, left] of [...state.delayedReclaim]) {
      if (left <= 1) state.delayedReclaim.delete(h)
      else state.delayedReclaim.set(h, left - 1)
    }
    const used = usage()
    state.reads.push(used)
    return { usage: used, quota: LIMIT }
  },
})

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  return {
    createSession: async () => {
      const base = fakeSession({
        addMagnet: (magnet: string) => {
          const h = state.hashes.size + 1
          state.hashes.set(h, magnet.slice(-40))
          return h
        },
        removeTorrent: (handle: number) => {
          base.removed.push(handle)
          const rejectSave = state.pendingSaves.get(handle)
          if (rejectSave) {
            state.pendingSaves.delete(handle)
            rejectSave(new Error(`save_resume_data: torrent ${handle} was removed`))
          }
          if (state.delayNextReclaim > 0) {
            state.delayedReclaim.set(handle, state.delayNextReclaim)
            state.delayNextReclaim = 0
          }
        },
        status: (h: number) => (torrentOf(h) ? DOWNLOADING : null),
        files: (h: number) => {
          const t = torrentOf(h)
          if (!t) return null
          const total = t.sizes.reduce((sum, size) => sum + size, 0)
          const files = t.sizes.map((size, i) => ({
            path: `e${i + 1}.mkv`,
            offset: t.sizes.slice(0, i).reduce((sum, s) => sum + s, 0),
            size,
            pad: false,
          }))
          return { storageIndex: h, pieceLength: PIECE, numPieces: Math.ceil(total / PIECE), totalSize: total, contentSize: total, files }
        },
        isPrivate: (h: number) => state.privateHandles.has(h),
        prioritizePieces: () => {},
        setStreamWindow: () => true,
        clearStreamWindow: () => {},
        cancelPieceRequests: () => {},
        pauseTorrent: () => {},
        resumeTorrent: () => {},
        setDownloadLimit: () => {},
        saveResumeData: async (h: number) => {
          state.events.push(['save', h])
          if (state.saveError) throw state.saveError
          if (state.holdSaveFor === h) {
            return new Promise<Uint8Array>((_, reject) => {
              state.pendingSaves.set(h, reject)
            })
          }
          return new Uint8Array([1, h])
        },
        forgetPieces: (h: number, pieces: Iterable<number>) => {
          state.events.push(['forget', h, [...pieces][0]])
          return { forgotten: 0, busy: 0 }
        },
      })
      return base
    },
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({
    usageOf: async (savePath: string) => totalOf(state.torrents.get(savePath.slice(-40))),
    usageOfStorage: async (id: number, fileIndex?: number) => {
      const t = torrentOf(id)
      if (!t) return 0
      if (fileIndex !== undefined) return heldCacheOf(t, fileIndex) + (t.ownBytes[fileIndex] ?? 0)
      return totalOf(t)
    },
    refusedFile: (id: number) => state.refused.get(id),
    cutFile: async (id: number, fileIndex: number, head: number, tail: number | null) => {
      state.events.push(['cut', id, fileIndex, head, tail])
      const t = torrentOf(id)
      if (t && head !== tail) t.ownBytes[fileIndex] = 0
    },
  }),
}))
vi.mock('../../src/torrent/chunked-storage', () => ({
  createChunkedStorage: () => ({
    chunkBytesOf: () => C,
    chunksOf: (savePath: string, fileIndex: number) => [...state.torrents.get(savePath.slice(-40))?.chunks[fileIndex] ?? []],
    footprint: () => 0,
    drop: async (savePath: string, fileIndex: number, chunk: number) => {
      const hash = savePath.slice(-40)
      const t = state.torrents.get(hash)!
      state.events.push(['drop', hash, fileIndex, chunk])
      t.chunks[fileIndex] = t.chunks[fileIndex]!.filter((k) => k !== chunk)
    },
  }),
}))
vi.mock('idb-keyval', () => ({
  get: async (key: string) => state.store.get(key),
  set: async (key: string, value: unknown) => {
    idbWriteCheck('set')
    state.store.set(key, value)
  },
  del: async (key: string) => {
    if (state.pendingClose) {
      state.pendingClose = false
      throw new DOMException('A mutation operation was attempted on a database that did not allow mutations.', 'InvalidStateError')
    }
    if (state.delError) throw state.delError
    state.delCalls.push(key)
    state.store.delete(key)
  },
  update: async (key: string, fn: (prev: unknown) => unknown) => {
    idbWriteCheck('update')
    state.store.set(key, fn(state.store.get(key)))
  },
}))

const added: number[] = []
let mark = 0
let seq = 0

const settled = async () => {
  for (let seen = -1; seen !== state.reads.length;) {
    seen = state.reads.length
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}

const add = async (
  hash: string,
  torrent: HostedTorrent,
  options: { ephemeral?: boolean, private?: boolean, listPrivate?: boolean } = {},
) => {
  state.torrents.set(hash, torrent)
  rig.send({
    type: 'add-magnet',
    magnet: `magnet:?xt=urn:btih:${hash}`,
    ephemeral: options.ephemeral ?? true,
    ...(options.ephemeral === false ? { savePath: `/dl/${hash}` } : {}),
  })
  await vi.waitFor(() => expect(rig.of('added').some((m) => String(m.magnet).endsWith(hash))).toBe(true))
  const h = rig.of('added').find((m) => String(m.magnet).endsWith(hash))!.handle as number
  if (options.private) state.privateHandles.add(h)
  if (options.listPrivate) {
    const list = (state.store.get('ripple:torrents') as Persisted[] | undefined) ?? []
    const entry = list.find((e) => e.infoHash === hash)
    if (entry) entry.private = true
  }
  added.push(h)
  return h
}

const pass = async () => {
  const from = state.reads.length
  const now = usage()
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + (++seq).toString(16).padStart(40, '0') })
  await vi.waitFor(() => expect(state.reads.slice(from).filter((used) => used === now).length).toBeGreaterThanOrEqual(1))
  await settled()
}

const drops = (hash: string) =>
  state.events.filter(([what, of]) => what === 'drop' && of === hash).map(([, , fileIndex, chunk]) => [fileIndex, chunk])

const workerErrors = () => rig.posted.slice(mark).filter((m) => m.type === 'worker-error')
const fullMessages = () => rig.posted.slice(mark).filter((m) => m.type === 'storage-full' && m.full === true)

describe('chunk drops, file deletes, and eviction when Firefox quota fills IndexedDB', () => {
  beforeEach(() => { mark = rig.posted.length })

  afterEach(() => {
    state.refused.clear()
    state.extra = 0
    state.ahead = 0
    state.saveError = null
    state.delError = null
    state.holdSaveFor = null
    state.pendingSaves.clear()
    state.pendingClose = false
    state.failUpdateWhenFull = false
    state.delayNextReclaim = 0
    state.delayedReclaim.clear()
    state.events.length = 0
    state.delCalls.length = 0
    for (const h of added.splice(0)) rig.send({ type: 'remove', handle: h })
  })

  it('drops left-behind batch chunks on full IDB QuotaExceededError and saves the resume blob after InvalidStateError', async () => {
    await import('../../src/torrent/worker')
    await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))

    // Establish the fixed 2 GiB refused ceiling as Firefox does on the first full write.
    const refHash = 'fe'.repeat(20)
    const refHandle = await add(refHash, { sizes: [C], chunks: [[0]], ownBytes: [] })
    rig.send({ type: 'watch', viewer: 'ref', handle: refHandle, fileIndex: 0, fromOffset: 0 })
    state.refused.set(refHandle, 0)
    state.extra = LIMIT - C
    await pass()
    state.extra = 0
    state.refused.delete(refHandle)
    rig.send({ type: 'unwatch', viewer: 'ref' })
    rig.send({ type: 'remove', handle: refHandle })

    mark = rig.posted.length
    const hash = 'a1'.repeat(20)
    const staleResume = new Uint8Array([8, 8, 8])
    const h = await add(hash, { sizes: [22 * C, 22 * C], chunks: [chunks(0, 22), []], ownBytes: [] })
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 0, fromOffset: 0 })
    await pass()
    state.store.set(`ripple:resume:${hash}`, staleResume)
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 1, fromOffset: 0 })
    state.torrents.get(hash)!.chunks[1] = chunks(0, 10)
    await pass()

    await vi.waitFor(() => expect(drops(hash)).toEqual(chunks(0, 22).map((k) => [0, k])), { timeout: 2_500 })
    await vi.waitFor(() => {
      const saved = state.store.get(`ripple:resume:${hash}`)
      expect(saved).toBeInstanceOf(Uint8Array)
      expect(saved).not.toBe(staleResume)
    }, { timeout: 2_500 })
    await pass()

    expect(state.delCalls).toContain(`ripple:resume:${hash}`)
    expect(state.torrents.get(hash)!.chunks[0]).toEqual([])
    expect(usage()).toBe(10 * C)
    expect(workerErrors()).toEqual([])
    expect(fullMessages()).toEqual([])
    await settled()
  })

  it('drops excess windowed chunks when a >2 GiB film hits full IDB quota', async () => {
    const hash = 'b2'.repeat(20)
    const h = await add(hash, { sizes: [48 * C], chunks: [chunks(0, 32)], ownBytes: [] })
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 0, fromOffset: 0 })

    await vi.waitFor(() => expect(drops(hash).length).toBeGreaterThanOrEqual(4), { timeout: 1_500 })
    await vi.waitFor(() => expect(state.store.get(`ripple:resume:${hash}`)).toBeInstanceOf(Uint8Array), { timeout: 1_500 })
    await pass()

    expect(state.torrents.get(hash)!.chunks[0]!.length).toBeLessThanOrEqual(28)
    expect(usage()).toBeLessThan(FULL_THRESHOLD)
    expect(workerErrors()).toEqual([])
    expect(fullMessages()).toEqual([])
    await settled()
  })

  it('deletes an unselected library file (deleteOwn) when IDB set throws QuotaExceededError', async () => {
    const hash = 'c3'.repeat(20)
    const h = await add(hash, { sizes: [256 * MiB, 1024 * MiB, 256 * MiB], chunks: [[], [], []], ownBytes: [256 * MiB, 1024 * MiB, 256 * MiB] }, { ephemeral: false })
    state.extra = 512 * MiB

    rig.send({ type: 'delete-file', handle: h, fileIndex: 1 })

    await vi.waitFor(() => expect(state.events).toContainEqual(['cut', h, 1, 0, null]), { timeout: 2_500 })
    await vi.waitFor(() => expect(state.store.get(`ripple:resume:${hash}`)).toBeInstanceOf(Uint8Array), { timeout: 2_500 })

    expect(state.torrents.get(hash)!.ownBytes[1]).toBe(0)
    expect(workerErrors()).toEqual([])
  })

  it('refuses to drop chunks of a private torrent when no .torrent copy exists and keeps its resume blob intact', async () => {
    const hash = 'd4'.repeat(20)
    const initialResume = new Uint8Array([9, 9, 9])
    const h = await add(hash, { sizes: [22 * C, 22 * C], chunks: [chunks(0, 22), []], ownBytes: [] }, { private: true })
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 0, fromOffset: 0 })
    await pass()
    state.store.set(`ripple:resume:${hash}`, initialResume)
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 1, fromOffset: 0 })
    state.torrents.get(hash)!.chunks[1] = chunks(0, 10)
    await pass()
    await settled()

    expect(drops(hash)).toEqual([])
    expect(state.torrents.get(hash)!.chunks[0]).toHaveLength(22)
    expect(state.store.get(`ripple:resume:${hash}`)).toBe(initialResume)
    expect(state.delCalls).not.toContain(`ripple:resume:${hash}`)
    expect(workerErrors()).toEqual([])
  })

  it('refuses to drop chunks when private is only flagged on the persisted list entry', async () => {
    const hash = 'd5'.repeat(20)
    const initialResume = new Uint8Array([6, 6, 6])
    const h = await add(hash, { sizes: [22 * C, 22 * C], chunks: [chunks(0, 22), []], ownBytes: [] }, { listPrivate: true })
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 0, fromOffset: 0 })
    await pass()
    state.store.set(`ripple:resume:${hash}`, initialResume)
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 1, fromOffset: 0 })
    state.torrents.get(hash)!.chunks[1] = chunks(0, 10)
    await pass()
    await settled()

    expect(drops(hash)).toEqual([])
    expect(state.torrents.get(hash)!.chunks[0]).toHaveLength(22)
    expect(state.store.get(`ripple:resume:${hash}`)).toBe(initialResume)
    expect(state.delCalls).not.toContain(`ripple:resume:${hash}`)
    expect(workerErrors()).toEqual([])
  })

  it('refuses to drop chunks when deleting an existing stale resume blob fails', async () => {
    const hash = 'd6'.repeat(20)
    const keepResume = new Uint8Array([5, 5, 5])
    const h = await add(hash, { sizes: [22 * C, 22 * C], chunks: [chunks(0, 22), []], ownBytes: [] })
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 0, fromOffset: 0 })
    await pass()
    state.store.set(`ripple:resume:${hash}`, keepResume)
    state.delError = new Error('idb locked')
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 1, fromOffset: 0 })
    state.torrents.get(hash)!.chunks[1] = chunks(0, 10)
    await pass()
    await settled()

    expect(drops(hash)).toEqual([])
    expect(state.torrents.get(hash)!.chunks[0]).toHaveLength(22)
    expect(state.store.get(`ripple:resume:${hash}`)).toBe(keepResume)
    expect(workerErrors()).toEqual([])
  })

  it('keeps stale resume absent when storage stays full after dropping left-behind chunks', async () => {
    const hash = 'd7'.repeat(20)
    const staleResume = new Uint8Array([4, 4, 4])
    const h = await add(hash, { sizes: [22 * C, 22 * C], chunks: [chunks(0, 22), []], ownBytes: [] })
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 0, fromOffset: 0 })
    await pass()
    state.store.set(`ripple:resume:${hash}`, staleResume)
    state.extra = FULL_THRESHOLD
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 1, fromOffset: 0 })
    state.torrents.get(hash)!.chunks[1] = chunks(0, 10)
    await pass()

    await vi.waitFor(() => expect(drops(hash)).toEqual(chunks(0, 22).map((k) => [0, k])), { timeout: 2_500 })
    await settled()

    expect(state.torrents.get(hash)!.chunks[0]).toEqual([])
    expect(state.store.get(`ripple:resume:${hash}`)).toBeUndefined()
    expect(state.delCalls).toContain(`ripple:resume:${hash}`)
    expect(workerErrors()).toEqual([])
  })

  it('refuses to drop chunks when saving resume data fails for a non-quota error', async () => {
    const hash = 'e5'.repeat(20)
    const keepResume = new Uint8Array([7, 7, 7])
    state.store.set(`ripple:resume:${hash}`, keepResume)
    state.saveError = new Error('save timeout')
    const h = await add(hash, { sizes: [22 * C, 22 * C], chunks: [chunks(0, 22), []], ownBytes: [] })
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 0, fromOffset: 0 })
    await pass()
    rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 1, fromOffset: 0 })
    state.torrents.get(hash)!.chunks[1] = chunks(0, 10)
    await pass()
    await settled()

    expect(drops(hash)).toEqual([])
    expect(state.torrents.get(hash)!.chunks[0]).toHaveLength(22)
    expect(state.store.get(`ripple:resume:${hash}`)).toBe(keepResume)
    expect(workerErrors().length).toBeGreaterThanOrEqual(1)
  })

  it('settles and retries patchList when IndexedDB throws QuotaExceededError right after removeTorrent', async () => {
    const oldHash = 'f6'.repeat(20)
    const needHash = 'f7'.repeat(20)
    const oldHandle = await add(oldHash, { sizes: [24 * C], chunks: [chunks(0, 24)], ownBytes: [] })
    const needHandle = await add(needHash, { sizes: [12 * C], chunks: [chunks(0, 8)], ownBytes: [] })

    state.failUpdateWhenFull = true
    state.delayNextReclaim = 1
    state.ahead = 60_000
    rig.send({ type: 'watch', viewer: 'player', handle: needHandle, fileIndex: 0, fromOffset: 0 })

    await vi.waitFor(() => expect(sessions[0]?.removed).toContain(oldHandle), { timeout: 2_500 })
    await vi.waitFor(() => {
      const list = state.store.get('ripple:torrents') as Persisted[] | undefined
      expect(list?.find((e) => e.infoHash === oldHash)?.started).toBe(false)
    }, { timeout: 2_500 })

    expect(workerErrors()).toEqual([])
    expect(fullMessages()).toEqual([])
    await settled()
  })

  it('ignores saveResumeData rejection when the torrent is evicted while the save is in flight', async () => {
    const oldHash = 'f8'.repeat(20)
    const needHash = 'f9'.repeat(20)
    const oldHandle = await add(oldHash, { sizes: [24 * C], chunks: [chunks(0, 24)], ownBytes: [] })
    const needHandle = await add(needHash, { sizes: [12 * C], chunks: [chunks(0, 8)], ownBytes: [] })

    state.holdSaveFor = oldHandle
    rig.send({ type: 'pause', handle: oldHandle })
    await vi.waitFor(() => expect(state.pendingSaves.has(oldHandle)).toBe(true), { timeout: 2_500 })

    state.ahead = 60_000
    rig.send({ type: 'watch', viewer: 'player', handle: needHandle, fileIndex: 0, fromOffset: 0 })

    await vi.waitFor(() => expect(sessions[0]?.removed).toContain(oldHandle), { timeout: 2_500 })
    await settled()

    expect(state.pendingSaves.has(oldHandle)).toBe(false)
    expect(workerErrors()).toEqual([])
  })
})
