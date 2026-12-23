// A plugin knows of no other peers, so a download that only plugins send looks for peers again as one that nobody sends.
import { expect, it, vi } from 'vitest'

import { installWorkerGlobals } from '../utils/worker-rig'

const engine = vi.hoisted(() => ({ peers: [] as number[], streams: 0, paused: [] as number[] }))

vi.useFakeTimers()
const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  const layout = { storageIndex: 0, pieceLength: 1024, numPieces: 4, totalSize: 4096, contentSize: 4096, files: [
    { path: 'Film.mkv', offset: 0, size: 4096, pad: false },
  ] }
  return {
    createSession: async () => fakeSession({
      status: (h: number) => ({ ...DOWNLOADING, numPeers: engine.peers[h - 1] ?? 0 }),
      files: () => layout,
      addPeerStream: () => ({ address: `100.64.0.${++engine.streams}`, port: 6881 }),
      saveResumeData: async () => new Uint8Array([1]),
      pauseTorrent: (h: number) => { engine.paused.push(h) },
      resumeTorrent: () => {},
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1 },
    TORRENT_STATE: { downloading: 3 },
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

it('starts a stalled download again when its only peers are plugins, and none that has another', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  for (const c of 'abc') rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${c.repeat(40)}` })
  await vi.waitFor(() => expect(rig.of('added')).toHaveLength(3))
  // the first has two plugins, one of them not connected yet, the second a plugin and another peer, the third only that
  for (const [handle, uri] of [[1, 'npm:one'], [1, 'npm:two'], [2, 'npm:one']]) {
    rig.send({ type: 'serve', handle, uri, name: 'X', port: { postMessage: () => {}, close: () => {}, onmessage: null } })
  }
  expect(engine.streams).toBe(3)
  engine.peers = [1, 2, 1]
  await vi.advanceTimersByTimeAsync(140_000)
  expect(engine.paused).toEqual([1])
})
