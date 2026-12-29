// How a first watch's window is planned: on the pump that brings the layout, not the next 500 ms pass, with the file's
// tail, and with the index at the file's end once the player reads it.
import { expect, it, vi } from 'vitest'

import { installWorkerGlobals } from '../utils/worker-rig'

/**
 * A film of 60 MB in 512 KiB pieces (115 of them, the last 114), as on the swarm rig. As in libtorrent-wasm, a layout
 * and a piece reach the worker only through the next `popAlerts`, `arriving` is what that drain brings, and a read is
 * answered by the drain that brings its last piece.
 */
const engine = vi.hoisted(() => ({
  arriving: { listed: new Set<number>(), held: [] as [number, number][] },
  listed: new Set<number>(),
  held: new Map<number, Set<number>>(),
  reads: [] as { handle: number, pieces: number[], answer: () => void }[],
  setStreamWindow: vi.fn((_handle: number, _claims: unknown[], _opts: unknown) => true),
  prioritizePieces: vi.fn(),
}))
const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10_000_000_000 }) })
const SIZE = 60_000_000
const LAYOUT = {
  storageIndex: 0, pieceLength: 524_288, numPieces: 115, totalSize: SIZE, contentSize: SIZE,
  files: [{ path: 'film.mp4', offset: 0, size: SIZE, pad: false }],
}

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  const bits = (h: number) => {
    const pieces = new Uint8Array(15)
    for (const p of engine.held.get(h) ?? []) pieces[p >> 3] = (pieces[p >> 3] ?? 0) | (0x80 >> (p & 7))
    return pieces
  }
  return {
    createSession: async () => fakeSession({
      popAlerts: () => {
        for (const h of engine.arriving.listed) engine.listed.add(h)
        for (const [h, p] of engine.arriving.held) engine.held.set(h, new Set([...engine.held.get(h) ?? [], p]))
        engine.arriving = { listed: new Set(), held: [] }
        for (const read of engine.reads.filter((r) => r.pieces.every((p) => engine.held.get(r.handle)?.has(p)))) {
          engine.reads.splice(engine.reads.indexOf(read), 1)
          read.answer()
        }
        return []
      },
      files: (h: number) => engine.listed.has(h) ? LAYOUT : null,
      bitfield: (h: number) => engine.listed.has(h) ? { numPieces: 115, pieceLength: 524_288, length: 115, pieces: bits(h) } : null,
      setStreamWindow: engine.setStreamWindow,
      prioritizePieces: engine.prioritizePieces,
      clearStreamWindow: () => {},
      pauseTorrent: () => {},
      cancelPieceRequests: () => {},
      read: (handle: number, _fileIndex: number, offset: number, len: number) => new Promise((resolve) => {
        const pieces = Array.from({ length: Math.floor((offset + len - 1) / 524_288) - Math.floor(offset / 524_288) + 1 }, (_, i) => Math.floor(offset / 524_288) + i)
        engine.reads.push({ handle, pieces, answer: () => resolve(new Uint8Array(len)) })
      }),
    }),
    offlineHost: () => ({ net: {}, dgram: {} }),
    PRIORITY: { skip: 0, normal: 4 },
    TORRENT_FLAG: { uploadMode: 1 },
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

/** Resolves just after the 500 ms pass posts its state, so that pass is as far away as it gets. */
const afterPass = async () => {
  const states = rig.of('state').length
  await vi.waitFor(() => expect(rig.of('state').length).toBeGreaterThan(states), { timeout: 1_000, interval: 5 })
}
const plansOf = (handle: number) => engine.setStreamWindow.mock.calls.filter(([h]) => h === handle)
/** A first watch of a new add, its file list not in yet: a player's, unless `claim` says otherwise. */
const firstWatch = async (handle: number, claim: object = { viewer: `player-${handle}` }) => {
  rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${String(handle).repeat(40)}`, ephemeral: true })
  await vi.waitFor(() => expect(rig.of('added').some((m) => m.handle === handle)).toBe(true))
  rig.send({ type: 'watch', handle, fileIndex: 0, fromOffset: 0, ...claim })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(plansOf(handle)).toEqual([])
}

const HEAD = { fileIndex: 0, offset: 0 }
const TAIL = { fileIndex: 0, offset: SIZE - 1 }
const plan = (handle: number) => [handle, [HEAD, TAIL], expect.objectContaining({ windowPieces: 6, deadlines: true })]

it('plans a first watch on the pump that brings its file list', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  await firstWatch(1)
  await afterPass()
  const listedAt = performance.now()
  engine.arriving.listed.add(1)
  await vi.waitFor(() => expect(plansOf(1)).toHaveLength(1), { timeout: 1_000, interval: 1 })
  expect(performance.now() - listedAt).toBeLessThan(100)
  expect(plansOf(1)).toEqual([plan(1)])
  expect(rig.of('worker-error')).toEqual([])
}, 10_000)

it('plans no band for a save, which reads its file in order', async () => {
  await firstWatch(2, { viewer: 'save-2', bulk: true })
  engine.arriving.listed.add(2)
  await vi.waitFor(() => expect(engine.prioritizePieces).toHaveBeenCalledWith(2, new Uint8Array(115).fill(4)))
  expect(plansOf(2)).toEqual([])
}, 10_000)

it('plans the tail of a prepared file up to its last piece', async () => {
  // a prepared file is planned only once every player's file is held, so the player above leaves first
  rig.send({ type: 'unwatch', viewer: 'player-1' })
  await firstWatch(3, { viewer: 'next-3', prepare: true })
  engine.arriving.listed.add(3)
  await vi.waitFor(() => expect(plansOf(3).length).toBeGreaterThan(0))
  expect(plansOf(3)[0]).toEqual([3, [HEAD, { fileIndex: 0, offset: SIZE - 2_500_000 }], expect.objectContaining({ windowPieces: 6 })])
  expect(rig.of('error')).toEqual([])
}, 10_000)

it('plans for both viewers of one film', async () => {
  await firstWatch(4)
  engine.arriving.listed.add(4)
  await vi.waitFor(() => expect(plansOf(4)).toEqual([plan(4)]))
  rig.send({ type: 'watch', viewer: 'player-4b', handle: 4, fileIndex: 0, fromOffset: 0 })
  await vi.waitFor(() => expect(plansOf(4).at(-1)).toEqual([4, [HEAD, TAIL, HEAD, TAIL], expect.objectContaining({ windowPieces: 6 })]))
  expect(rig.of('error')).toEqual([])
}, 10_000)

it('asks for the whole index at the end of the file at the first read of it, until the playhead moves', async () => {
  await firstWatch(5)
  engine.arriving.listed.add(5)
  await vi.waitFor(() => expect(plansOf(5)).toEqual([plan(5)]))
  const planned = plansOf(5).length
  let id = 500
  const read = async (offset: number) => {
    rig.send({ type: 'read', id: ++id, viewer: 'player-5', handle: 5, fileIndex: 0, offset, len: SIZE - offset, partial: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  // pieces 112 to 114, and the player asks again for the rest after each piece it gets
  const index = { fileIndex: 0, offset: SIZE - 1_200_000 }
  await read(index.offset)
  expect(plansOf(5).slice(planned)).toEqual([[5, [HEAD, index, TAIL], expect.objectContaining({ windowPieces: 6, deadlines: true })]])
  await read(113 * 524_288)
  await read(114 * 524_288)
  expect(plansOf(5).length, 'planned again for a piece it had asked for').toBe(planned + 1)

  rig.send({ type: 'watch', viewer: 'player-5', handle: 5, fileIndex: 0, fromOffset: 30_000_000 })
  await vi.waitFor(() => expect(plansOf(5).at(-1)![1]).toEqual([{ fileIndex: 0, offset: 30_000_000 }, TAIL]))
  expect(rig.of('worker-error')).toEqual([])
}, 10_000)

it('plans nothing for an index already in', async () => {
  await firstWatch(6)
  engine.arriving.listed.add(6)
  for (const p of [112, 113, 114]) engine.arriving.held.push([6, p])
  await vi.waitFor(() => expect(plansOf(6)).toEqual([plan(6)]))
  const planned = plansOf(6).length
  rig.send({ type: 'read', id: 600, viewer: 'player-6', handle: 6, fileIndex: 0, offset: SIZE - 1_200_000, len: 1_200_000, partial: true })
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(plansOf(6)).toHaveLength(planned)
}, 10_000)
