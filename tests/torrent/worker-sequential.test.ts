// "Download in sequential order" holds through a player opened and closed on the torrent and through a reload, each of
// which clears the stream window, and it stays off once the person turns it off. A torrent somebody waits to watch is asked
// for in that order too, from before its file list is here until they leave.
import type { Persisted } from '../../src/torrent/library'
import type { WorkerRig } from '../utils/worker-rig'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { fakeDir, installWorkerGlobals } from '../utils/worker-rig'

const MiB = 1024 * 1024
const HASH = 'a'.repeat(40)
const SEQUENTIAL = 512

// the flags of the one torrent, in the engine that runs now, and whether its file list is here
const engine = vi.hoisted(() => ({ flags: 0, listed: true }))
const store = vi.hoisted(() => new Map<string, unknown>())

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  const layout = { storageIndex: 0, pieceLength: MiB, numPieces: 40, totalSize: 40 * MiB, contentSize: 40 * MiB, files: [
    { path: 'Film.mkv', offset: 0, size: 40 * MiB, pad: false },
  ] }
  return {
    createSession: async () => fakeSession({
      // libtorrent keeps the flag in the resume data
      addMagnet: () => { engine.flags = 0; return 1 },
      addTorrentWithResume: (blob: Uint8Array) => { engine.flags = blob[0]! * SEQUENTIAL; return 1 },
      saveResumeData: async () => new Uint8Array([engine.flags / SEQUENTIAL]),
      status: () => DOWNLOADING,
      files: () => engine.listed ? layout : null,
      setFlags: (_h: number, flags: number, mask: number) => { engine.flags = (engine.flags & ~mask) | (flags & mask) },
      setStreamWindow: () => { engine.flags = SEQUENTIAL; return true },
      clearStreamWindow: () => { engine.flags = 0 },
      prioritizePieces: () => {},
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 2, sequentialDownload: SEQUENTIAL },
  }
})
vi.mock('idb-keyval', () => ({
  get: async (key: string) => structuredClone(store.get(key)),
  set: async (key: string, value: unknown) => { store.set(key, structuredClone(value)) },
  del: async (key: string) => { store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(structuredClone(store.get(key)))) },
}))

/** Ends the engine that runs, as closing its page does, and starts another on what the browser stored. */
const load = async (): Promise<WorkerRig> => {
  vi.clearAllTimers()
  vi.resetModules()
  const rig = installWorkerGlobals({
    estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }),
    root: fakeDir('', [fakeDir('dl', [fakeDir(HASH)])]),
  })
  await import('../../src/torrent/worker')
  await vi.advanceTimersByTimeAsync(2_000)
  expect(rig.of('ready')).toHaveLength(1)
  return rig
}

const playAndClose = async (rig: WorkerRig) => {
  rig.send({ type: 'watch', viewer: 'page:1', handle: 1, fileIndex: 0, fromOffset: 0 })
  await vi.advanceTimersByTimeAsync(2_000)
  rig.send({ type: 'unwatch', viewer: 'page:1' })
  await vi.advanceTimersByTimeAsync(2_000)
}

beforeEach(() => {
  vi.useFakeTimers()
  store.clear()
  engine.listed = true
  store.set('ripple:torrents', [{
    infoHash: HASH, magnet: 'magnet:?xt=urn:btih:' + HASH, savePath: '/dl/' + HASH, addedAt: 1, started: true, paused: false,
  }] satisfies Persisted[])
})
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

it('stays on once a player on the torrent closes, and after a reload', async () => {
  const rig = await load()
  rig.send({ type: 'set-flags', handle: 1, flags: SEQUENTIAL, mask: SEQUENTIAL })
  await playAndClose(rig)
  expect(engine.flags, 'the player that closed turned it off').toBe(SEQUENTIAL)

  await load()
  expect(engine.flags, 'the reload turned it off').toBe(SEQUENTIAL)
  expect([...rig.of('worker-error'), ...rig.of('error')]).toEqual([])
})

it('stays off once the person turns it off', async () => {
  const rig = await load()
  rig.send({ type: 'set-flags', handle: 1, flags: SEQUENTIAL, mask: SEQUENTIAL })
  rig.send({ type: 'set-flags', handle: 1, flags: 0, mask: SEQUENTIAL })
  await playAndClose(rig)
  expect(engine.flags).toBe(0)

  await load()
  expect(engine.flags).toBe(0)
})

it('is on while somebody waits for the file list, and off again once they are gone', async () => {
  engine.listed = false
  const rig = await load()
  expect(engine.flags).toBe(0)
  rig.send({ type: 'watch', viewer: 'page:1', handle: 1, fileIndex: -1, fromOffset: 0 })
  await vi.advanceTimersByTimeAsync(100)
  expect(engine.flags).toBe(SEQUENTIAL)

  rig.send({ type: 'unwatch', viewer: 'page:1' })
  engine.listed = true
  await vi.advanceTimersByTimeAsync(2_000)
  expect(engine.flags).toBe(0)
})
