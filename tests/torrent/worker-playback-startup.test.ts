// Playback needs the container tail before the demuxer discovers it; bulk downloads do not.
import { beforeAll, expect, it, vi } from 'vitest'

import { installWorkerGlobals } from '../utils/worker-rig'

const state = vi.hoisted(() => ({
  metadata: false,
  setStreamWindow: vi.fn((_handle: number, _claims: { fileIndex: number, offset: number }[], _options: { windowPieces: number }) => true),
  clearStreamWindow: vi.fn(),
  prioritizePieces: vi.fn(),
  read: vi.fn(),
}))
const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10_000_000_000 }) })
const files = [
  { path: 'intro.txt', offset: 0, size: 100, pad: false },
  { path: 'episode.mp4', offset: 100, size: 10_000_000, pad: false },
  { path: 'next.mkv', offset: 10_000_100, size: 20_000_000, pad: false },
]
const splitIndex = {
  storageIndex: 1, pieceLength: 612_352, numPieces: 1026,
  totalSize: 628_238_540, contentSize: 628_238_540,
  files: [{ path: 'episode.mkv', offset: 0, size: 628_238_540, pad: false }],
}

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  return {
    createSession: async () => fakeSession({
      files: (h: number) => h === 2 ? splitIndex : state.metadata ? {
        storageIndex: 0, pieceLength: 1_048_576, numPieces: 29,
        totalSize: 30_000_100, contentSize: 30_000_100, files,
      } : null,
      setStreamWindow: state.setStreamWindow,
      clearStreamWindow: state.clearStreamWindow,
      prioritizePieces: state.prioritizePieces,
      read: state.read,
      cancelPieceRequests: () => {},
    }),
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

beforeAll(async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${'a'.repeat(40)}` })
  await vi.waitFor(() => expect(rig.of('added')).toHaveLength(1))
})

it('plans the selected file head and tail on metadata arrival, preserving bulk and held claims', async () => {
  rig.send({ type: 'watch', viewer: 'player', handle: 1, fileIndex: 1, fromOffset: 0 })
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(state.setStreamWindow).not.toHaveBeenCalled()
  state.metadata = true
  await vi.waitFor(() => expect(state.setStreamWindow).toHaveBeenCalledWith(1, [
    { fileIndex: 1, offset: 0 },
    { fileIndex: 1, offset: 9_999_999 },
  ], expect.objectContaining({ unclaimedPriority: 0, deadlines: true })))

  state.read.mockRejectedValueOnce(new Error('pieces did not arrive')).mockResolvedValueOnce(new Uint8Array(50))
  const plansBeforeRead = state.setStreamWindow.mock.calls.length
  rig.send({ type: 'read', id: 1, viewer: 'player', handle: 1, fileIndex: 1, offset: 9_999_950, len: 50 })
  await vi.waitFor(() => expect(rig.of('read-result')).toHaveLength(1))
  expect(rig.of('read-stalled')).toHaveLength(1)
  expect(state.setStreamWindow.mock.calls.length).toBeGreaterThan(plansBeforeRead)
  expect(state.setStreamWindow).toHaveBeenLastCalledWith(1, [
    { fileIndex: 1, offset: 0 },
    { fileIndex: 1, offset: 9_999_999 },
  ], expect.anything())

  rig.send({ type: 'watch', viewer: 'save', handle: 1, fileIndex: 2, fromOffset: 0, bulk: true })
  await vi.waitFor(() => expect(state.setStreamWindow).toHaveBeenLastCalledWith(1, [
    { fileIndex: 1, offset: 0 },
    { fileIndex: 1, offset: 9_999_999 },
    { fileIndex: 2, offset: 0 },
  ], expect.objectContaining({ deadlines: true })))

  rig.send({ type: 'watch', viewer: 'player', handle: 1, fileIndex: 1, fromOffset: 4_000_000 })
  await vi.waitFor(() => expect(state.setStreamWindow).toHaveBeenLastCalledWith(1, [
    { fileIndex: 1, offset: 4_000_000 },
    { fileIndex: 1, offset: 9_999_999 },
    { fileIndex: 2, offset: 0 },
  ], expect.anything()))

  rig.send({ type: 'unwatch', viewer: 'player' })
  // its file starts in the ninth of the 29 pieces
  await vi.waitFor(() => expect(state.prioritizePieces).toHaveBeenLastCalledWith(1, new Uint8Array(29).fill(4, 9)))

  rig.send({ type: 'watch', viewer: 'save', handle: 1, fileIndex: 2, fromOffset: 0, held: true })
  await vi.waitFor(() => expect(state.clearStreamWindow).toHaveBeenCalled())
  expect(rig.of('worker-error')).toEqual([])
})

it('deadlines both pieces of a split Matroska index before the demuxer asks for it', async () => {
  rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${'b'.repeat(40)}` })
  await vi.waitFor(() => expect(rig.of('added')).toHaveLength(2))
  rig.send({ type: 'watch', viewer: 'split', handle: 2, fileIndex: 0, fromOffset: 0 })
  await vi.waitFor(() => expect(state.setStreamWindow).toHaveBeenCalledWith(2, expect.anything(), expect.objectContaining({ deadlines: true })))
  const [, claims, options] = state.setStreamWindow.mock.calls.find(([handle]) => handle === 2)!
  // The first 13,369 bytes of the index precede the final piece.
  const first = Math.floor(627_647_431 / splitIndex.pieceLength)
  const last = splitIndex.numPieces - 1
  // Only the starting piece of each claim gets an immediate deadline.
  const immediate = claims.map(({ offset }) => Math.floor(offset / splitIndex.pieceLength))
  expect(immediate.sort((a, b) => a - b)).toEqual([0, first, last])
  expect(options.windowPieces).toBe(5)

  rig.send({ type: 'watch', viewer: 'split', handle: 2, fileIndex: 0, fromOffset: 50_000_000 })
  await vi.waitFor(() => expect(state.setStreamWindow).toHaveBeenCalledWith(2, [
    { fileIndex: 0, offset: 50_000_000 },
    { fileIndex: 0, offset: splitIndex.totalSize - 1 },
  ], expect.objectContaining({ deadlines: true })))
  expect(rig.of('worker-error')).toEqual([])
})

it('fetches first what a read waits for just before the window, near the end of the film too', async () => {
  const claimed = () => state.setStreamWindow.mock.lastCall![1].map(({ offset }) => offset)
  const tail = splitIndex.totalSize - 1
  state.read.mockImplementation(() => new Promise(() => {}))
  const reads = (id: number, offset: number) => rig.send({ type: 'read', id, viewer: 'split', handle: 2, fileIndex: 0, offset, len: 2_500_000, partial: true })
  rig.send({ type: 'watch', viewer: 'split', handle: 2, fileIndex: 0, fromOffset: 300_000_000 })
  await vi.waitFor(() => expect(claimed()).toEqual([300_000_000, tail]))
  reads(70, 299_000_000)
  await vi.waitFor(() => expect(claimed()).toEqual([299_000_000, tail]))
  // THE CONTROL: the window has what comes a little later
  reads(71, 299_800_000)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(claimed()).toEqual([299_000_000, tail])

  // one that ends in the last piece may be the index, so the window stays and its pieces are claimed beside it
  rig.send({ type: 'watch', viewer: 'split', handle: 2, fileIndex: 0, fromOffset: 627_000_000 })
  await vi.waitFor(() => expect(claimed()).toEqual([627_000_000, tail]))
  reads(72, 626_200_000)
  await vi.waitFor(() => expect(claimed()).toEqual([627_000_000, 626_200_000, tail]))
  expect(rig.of('worker-error')).toEqual([])
})
