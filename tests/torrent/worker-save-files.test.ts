// A download page's save reads one file after the other. The engine drops its seeds the moment nothing wanted is missing, so
// with only the file at hand wanted it lost them at the end of each, and a folder of 40 KB photos came from its one sharer
// at one a minute (2026-12-25).
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { MARGIN_BYTES } from '../../src/torrent/storage-budget'
import { installWorkerGlobals } from '../utils/worker-rig'

const PIECE = 16_384
const SIZE = 40_000
const FILES = Array.from({ length: 5 }, (_, i) => ({ path: `Photos/${i}.jpg`, offset: i * 3 * PIECE, size: SIZE, pad: false }))
const SEQUENTIAL = 512
const engine = vi.hoisted(() => ({
  /** What the engine was last told, by handle: each piece's priority, or a stream window's claims. */
  plan: new Map<number, { pieces?: Uint8Array, claims?: { fileIndex: number }[] }>(),
  /** Those with a window's deadlines, which writing priorities leaves as they are. */
  timed: new Set<number>(),
  sequential: new Set<number>(),
  cleared: [] as number[],
  /** The files every torrent holds. */
  held: [] as number[],
}))
let quota = 10_000_000_000
let measured = 0
const rig = installWorkerGlobals({ estimate: async () => { measured++; return { usage: 0, quota } } })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  const held = () => {
    const pieces = new Uint8Array(2)
    for (const i of engine.held) for (let p = i * 3; p < i * 3 + 3; p++) pieces[p >> 3]! |= 0x80 >> (p & 7)
    return pieces
  }
  return {
    createSession: async () => fakeSession({
      files: () => ({ storageIndex: 0, pieceLength: PIECE, numPieces: 15, totalSize: 15 * PIECE, contentSize: 5 * SIZE, files: FILES }),
      bitfield: () => ({ numPieces: 15, pieceLength: PIECE, length: 15 * PIECE, pieces: held() }),
      prioritizePieces: (h: number, pieces: Uint8Array) => { engine.plan.set(h, { pieces }) },
      setStreamWindow: (h: number, claims: { fileIndex: number }[], { deadlines }: { deadlines: boolean }) => {
        engine.plan.set(h, { claims })
        if (deadlines) engine.timed.add(h); else engine.timed.delete(h)
        return true
      },
      hasStreamWindow: (h: number) => engine.timed.has(h),
      clearStreamWindow: (h: number) => { engine.cleared.push(h); engine.plan.delete(h); engine.timed.delete(h); engine.sequential.delete(h) },
      setFlags: (h: number, flags: number, mask: number) => {
        if (mask === SEQUENTIAL) { if (flags) engine.sequential.add(h); else engine.sequential.delete(h) }
      },
      read: () => new Promise(() => {}),
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1, sequentialDownload: SEQUENTIAL },
  }
})
vi.mock('idb-keyval', () => {
  const store = new Map<string, unknown>()
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
  }
})

/** The files whose every piece is wanted, all at one priority: libtorrent fetches a higher one in shuffled order. */
const wanted = (h: number) => {
  const pieces = engine.plan.get(h)?.pieces
  return pieces && FILES.flatMap((_, i) => (pieces.subarray(i * 3, i * 3 + 3).every((priority) => priority === 4) ? [i] : []))
}

let last = 0
/** A page that opened its link and started a save of these files. */
const saves = async (needs: number[]) => {
  const handle = ++last
  rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${String(handle).repeat(40)}`, ephemeral: true })
  await vi.waitFor(() => expect(rig.of('added')).toHaveLength(handle))
  rig.send({ type: 'watch', viewer: 'page', handle, fileIndex: needs[0], fromOffset: 0, held: false, bulk: true, needs })
  return handle
}
const reads = (handle: number, fileIndex: number) =>
  rig.send({ type: 'read', id: `${handle} ${fileIndex}`, viewer: 'page', handle, fileIndex, offset: 0, len: SIZE })

beforeAll(async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
})
afterEach(() => { expect(rig.of('worker-error')).toEqual([]) })

it('wants every file of the save from the start, in their order', async () => {
  const handle = await saves([0, 2, 3])
  await vi.waitFor(() => expect(wanted(handle)).toEqual([0, 2, 3]))
  expect(engine.sequential.has(handle)).toBe(true)
})

it('no longer wants what it has read, whose room may have gone to the rest', async () => {
  const handle = await saves([0, 2, 3])
  reads(handle, 2)
  await vi.waitFor(() => expect(wanted(handle)).toEqual([2, 3]))
  expect(engine.sequential.has(handle)).toBe(true)
  // a clear wants the whole torrent for a moment, so a save that is ahead would start and finish it at every file
  expect(engine.cleared).not.toContain(handle)
})

it('asks for the file it is at alone beside a player, and for all of them once that has left', async () => {
  const handle = await saves([0, 2, 3])
  rig.send({ type: 'watch', viewer: 'player', handle, fileIndex: 4, fromOffset: 0 })
  await vi.waitFor(() => expect(engine.plan.get(handle)?.claims?.map(({ fileIndex }) => fileIndex)).toEqual([0, 4, 4]))
  expect(engine.timed.has(handle)).toBe(true)
  rig.send({ type: 'unwatch', viewer: 'player' })
  await vi.waitFor(() => expect(wanted(handle)).toEqual([0, 2, 3]))
  expect(engine.timed.has(handle), 'the player left its deadlines behind').toBe(false)
  expect(engine.sequential.has(handle)).toBe(true)
})

it('wants no more than there is room for, but always the file it is at', async () => {
  // the room is measured as a torrent gets its first viewer
  const room = async (bytes: number) => {
    quota = MARGIN_BYTES + bytes
    const before = measured
    await saves([0])
    await vi.waitFor(() => expect(measured).toBeGreaterThan(before))
  }
  await room(2.5 * SIZE)
  const handle = await saves([0, 1, 2, 3, 4])
  await vi.waitFor(() => expect(wanted(handle)).toEqual([0, 1]))
  // what is here takes no more of it
  engine.held = [0, 2]
  reads(handle, 1)
  await vi.waitFor(() => expect(wanted(handle)).toEqual([1, 2, 3]))
  engine.held = []

  await room(0)
  const full = await saves([3, 4])
  await vi.waitFor(() => expect(wanted(full)).toEqual([3]))
})
