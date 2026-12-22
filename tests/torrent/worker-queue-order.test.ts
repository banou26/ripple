// The order a person gives the download queue holds through a reload. Nothing the engine saves holds it, and a torrent
// always joins at the queue's end.
import type { Persisted } from '../../src/torrent/library'
import type { WorkerRig } from '../utils/worker-rig'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { fakeDir, installWorkerGlobals } from '../utils/worker-rig'

const LETTERS = ['a', 'b', 'c', 'd', 'e', 'f']
const [A, B, C, TEMPORARY, DELETED, NEW] = LETTERS.map((letter) => letter.repeat(40)) as [string, string, string, string, string, string]

// what the engine that runs now holds, by info hash: its torrents, each one's handle being its place from 1, and its queue
const engine = vi.hoisted(() => ({ met: [] as string[], queue: [] as string[] }))
const store = vi.hoisted(() => new Map<string, unknown>())

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  const layout = { storageIndex: 0, pieceLength: 1024, numPieces: 4, totalSize: 4096, contentSize: 4096, files: [
    { path: 'Film.mkv', offset: 0, size: 4096, pad: false },
  ] }
  return {
    createSession: async () => {
      engine.met = []
      engine.queue = []
      const asked: number[] = []
      const alerts: [number, object][] = []
      const statuses = new Map<number, object>()
      // a torrent it holds already is answered with its own handle
      const add = (named: string) => {
        const infoHash = named.slice(-40)
        if (!engine.met.includes(infoHash)) { engine.met.push(infoHash); engine.queue.push(infoHash) }
        return engine.met.indexOf(infoHash) + 1
      }
      return fakeSession({
        addMagnet: (magnet: string) => add(magnet),
        addTorrentFile: (_: Uint8Array, savePath: string) => add(savePath),
        infohash: (h: number) => engine.met[h - 1],
        infohashV2: () => null,
        postStatus: (h: number) => { asked.push(h) },
        tick: () => {
          for (const h of asked.splice(0)) alerts.push([h, { ...DOWNLOADING, queuePosition: engine.queue.indexOf(engine.met[h - 1]!) }])
        },
        popAlerts: () => { for (const [h, status] of alerts.splice(0)) statuses.set(h, status); return [] },
        status: (h: number) => statuses.get(h) ?? null,
        files: () => layout,
        clearStreamWindow: () => {},
        prioritizePieces: () => {},
        saveResumeData: async () => new Uint8Array(0),
        pauseTorrent: () => {},
        resumeTorrent: () => {},
        moveInQueue: (h: number, where: 'top' | 'up' | 'down' | 'bottom') => {
          const from = engine.queue.indexOf(engine.met[h - 1]!)
          const [infoHash] = engine.queue.splice(from, 1)
          engine.queue.splice({ top: 0, up: Math.max(from - 1, 0), down: from + 1, bottom: engine.queue.length }[where], 0, infoHash!)
        },
      })
    },
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1 },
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
    root: fakeDir('', [fakeDir('dl', LETTERS.map((letter) => fakeDir(letter.repeat(40))))]),
  })
  await import('../../src/torrent/worker')
  await vi.advanceTimersByTimeAsync(2_000)
  expect(rig.of('ready')).toHaveLength(1)
  return rig
}

const named = (queue: string[]) => queue.map((infoHash) => infoHash[0]).join('')

beforeEach(() => {
  vi.useFakeTimers()
  store.clear()
  store.set('ripple:torrents', [DELETED, A, B, C, TEMPORARY].map((infoHash): Persisted => ({
    infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/dl/' + infoHash, addedAt: 1,
    started: infoHash !== DELETED, paused: false, ephemeral: infoHash === TEMPORARY,
  })))
})
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

it('has each torrent where it was moved after a reload, and later downloads behind them', async () => {
  const rig = await load()
  expect(named(engine.queue)).toBe('abcd')
  const moves = [[C, 'top', 'cabd'], [C, 'down', 'acbd'], [TEMPORARY, 'up', 'acdb'], [A, 'bottom', 'cdba']] as const
  for (const [infoHash, where, queue] of moves) {
    rig.send({ type: 'queue-move', handle: engine.met.indexOf(infoHash) + 1, where })
    await vi.advanceTimersByTimeAsync(100)
    expect(named(engine.queue)).toBe(queue)
  }
  rig.send({ type: 'start', infoHash: DELETED })
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + NEW })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(named(engine.queue)).toBe('cdbaef')

  await load()
  expect(named(engine.queue), 'the reload put them back in the order they were added').toBe('cdbaef')
  expect([...rig.of('worker-error'), ...rig.of('error')]).toEqual([])
})

it.each([
  ['a new .torrent', NEW, 'fabcd'],
  ['the .torrent of a temporary torrent', TEMPORARY, 'dabc'],
])('has %s added to the top of the queue there after a reload', async (_name, infoHash, queue) => {
  const rig = await load()
  rig.send({ type: 'add-torrent-file', bytes: new Uint8Array([1]), savePath: '/dl/' + infoHash, top: true })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(named(engine.queue)).toBe(queue)

  await load()
  expect(named(engine.queue), 'the reload put it back at the end').toBe(queue)
  expect([...rig.of('worker-error'), ...rig.of('error')]).toEqual([])
})
