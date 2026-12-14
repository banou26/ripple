// Tracking `unavailableSince` inside the engine worker: starts when downloading with peers that
// lack at least one wanted piece, preserves the initial timestamp across ticks, and clears when a
// missing piece becomes available, peers disconnect, a seed joins, or selection excludes missing pieces.
import { expect, it, vi } from 'vitest'

import { installWorkerGlobals } from '../utils/worker-rig'

const engine = vi.hoisted(() => ({
  peers: 2,
  seeds: 0,
  paused: false,
  state: 3,
  hasMetadata: true,
  availability: 0.5,
  pieceAvailability: new Uint16Array([1, 1, 0, 1]) as Uint16Array | null,
  pieces: new Uint8Array([0]),
  files: {
    storageIndex: 0,
    pieceLength: 1024,
    numPieces: 4,
    totalSize: 4096,
    contentSize: 4096,
    files: [
      { path: 'Pack/first.bin', offset: 0, size: 2048, pad: false },
      { path: 'Pack/second.bin', offset: 2048, size: 2048, pad: false },
    ],
  },
}))

vi.useFakeTimers()
const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }), name: 'direct' })

vi.mock('../../src/torrent/vpn-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/vpn-config')>()),
  WEBRTC_PEERS: true,
}))
vi.mock('@fkn/lib/net', () => ({ connect: vi.fn(), isIPv4: () => true }))
vi.mock('@fkn/lib/dgram', () => ({ createSocket: vi.fn() }))
vi.mock('@fkn/lib/websocket', () => ({ WebSocket: class MockWebSocket {} }))
vi.mock('@fkn/lib/dns', () => ({ lookup: vi.fn() }))
vi.mock('libtorrent-wasm/webrtc', () => ({ createWebRTC: vi.fn() }))
vi.mock('libtorrent-wasm/webtorrent', () => ({
  webtorrentPeers: () => ({ refresh: () => {}, close: () => {}, snapshot: () => ({ torrents: [], dropped: 0, unmade: 0 }), onchange: null }),
  pageLinks: () => ({ links: 'of the page' }),
  rtcLinks: vi.fn(),
}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  return {
    createSession: async () => fakeSession({
      status: () => ({
        state: engine.state,
        paused: engine.paused,
        autoManaged: true,
        hasMetadata: engine.hasMetadata,
        errorCode: 0,
        totalDone: 0,
        downloadRate: 0,
        numPeers: engine.peers,
        numSeeds: engine.seeds,
        availability: engine.availability,
        activeSeconds: 0,
        seedingSeconds: 0,
        allTimeDownload: 0,
        allTimeUpload: 0,
        wasted: 0,
      }),
      files: () => engine.files,
      bitfield: () => ({
        numPieces: 4,
        pieceLength: 1024,
        length: 4096,
        pieces: engine.pieces,
      }),
      pieceAvailability: () => engine.pieceAvailability,
      saveResumeData: async () => new Uint8Array([1]),
      pauseTorrent: () => {},
      resumeTorrent: () => {},
    }),
    offlineHost: () => ({ net: {}, dgram: {}, dnsLookup: () => {} }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1, autoManaged: 64 },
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

const lastState = () => rig.of('state').at(-1) as unknown as {
  torrents: { handle: number, unavailableSince?: number }[]
}

it('records unavailableSince when peers lack a wanted piece and clears when resolved or narrowed out', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))

  rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${'b'.repeat(40)}` })
  await vi.waitFor(() => expect(rig.of('added')).toHaveLength(1))
  await vi.advanceTimersByTimeAsync(1_000)

  const handle = lastState().torrents[0]!.handle
  const since = lastState().torrents[0]!.unavailableSince
  expect(since).toBeTypeOf('number')

  // Timestamp stays pinned to when the gap started across ticks.
  await vi.advanceTimersByTimeAsync(20_000)
  expect(lastState().torrents[0]!.unavailableSince).toBe(since)

  // If the user selects only file 0 (pieces 0-1, both held by peers), piece 2 being missing does not warn.
  rig.send({ type: 'set-plan', handle, wanted: [0] })
  await vi.advanceTimersByTimeAsync(1_000)
  expect('unavailableSince' in lastState().torrents[0]!).toBe(false)

  // Selecting file 1 again (pieces 2-3, piece 2 missing) starts a new timestamp.
  rig.send({ type: 'set-plan', handle, wanted: [1] })
  await vi.advanceTimersByTimeAsync(1_000)
  expect(lastState().torrents[0]!.unavailableSince).toBeGreaterThan(since!)

  // Disconnecting all peers clears unavailableSince so noPeersSince handles the empty-swarm case.
  engine.peers = 0
  await vi.advanceTimersByTimeAsync(1_000)
  expect('unavailableSince' in lastState().torrents[0]!).toBe(false)

  // Reconnecting with peers still missing piece 2 resumes tracking.
  engine.peers = 2
  await vi.advanceTimersByTimeAsync(1_000)
  expect(lastState().torrents[0]!.unavailableSince).toBeTypeOf('number')

  // A peer bringing piece 2 (`availability >= 1`) clears it immediately.
  engine.availability = 1.0
  engine.pieceAvailability = new Uint16Array([1, 1, 1, 1])
  await vi.advanceTimersByTimeAsync(1_000)
  expect('unavailableSince' in lastState().torrents[0]!).toBe(false)
})
