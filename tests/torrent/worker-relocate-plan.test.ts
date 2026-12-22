// A torrent moved to the person's folder and back keeps the files they left out, its speed limits, the switches they
// turned on and the trackers they added.
import type { Persisted } from '../../src/torrent/library'

import { expect, it, vi } from 'vitest'

import { installWorkerGlobals } from '../utils/worker-rig'

const MiB = 1024 * 1024
const MOVED = 'a'.repeat(40)
const SEQUENTIAL = 512
// Disable DHT, Disable PeX and Super seeding mode
const OTHERS = 1024 | 2048 | 4096
const TRACKER = 'udp://added.invalid:6969/announce'

// each map the engine was given, by handle, and the limits, the flags and the added trackers it holds for each torrent
const engine = vi.hoisted(() => ({
  added: 0, plans: [] as string[], limits: new Map<number, { down?: number, up?: number }>(), flags: new Map<number, number>(),
  trackers: new Map<number, string[]>(),
}))
const store = vi.hoisted(() => new Map<string, unknown>())

const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  // two files of 10 pieces each
  const layout = { storageIndex: 0, pieceLength: MiB, numPieces: 20, totalSize: 20 * MiB, contentSize: 20 * MiB, files: [
    { path: 'Pack/E01.mkv', offset: 0, size: 10 * MiB, pad: false },
    { path: 'Pack/E02.mkv', offset: 10 * MiB, size: 10 * MiB, pad: false },
  ] }
  return {
    createSession: async () => fakeSession({
      addMagnet: () => ++engine.added,
      status: () => DOWNLOADING,
      files: () => layout,
      setFlags: (h: number, flags: number, mask: number) => { engine.flags.set(h, ((engine.flags.get(h) ?? 0) & ~mask) | (flags & mask)) },
      // as libtorrent-wasm's own ends
      clearStreamWindow: (h: number) => { engine.flags.set(h, (engine.flags.get(h) ?? 0) & ~SEQUENTIAL) },
      saveResumeData: async () => new Uint8Array([1]),
      prioritizePieces: (h: number, map: Uint8Array) => { engine.plans.push(`${h}: ${[...new Set(map)].join(' ')}`) },
      addTrackers: (h: number, urls: string[]) => { engine.trackers.set(h, urls); return [] },
      setDownloadLimit: (h: number, down: number) => { engine.limits.set(h, { ...engine.limits.get(h), down }) },
      setUploadLimit: (h: number, up: number) => { engine.limits.set(h, { ...engine.limits.get(h), up }) },
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1, sequentialDownload: SEQUENTIAL, disableDht: 1024, disablePex: 2048, superSeeding: 4096 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({ usageOf: async () => 0, usageOfStorage: async () => 0, refusedFile: () => undefined }),
}))
vi.mock('idb-keyval', () => {
  const entry: Persisted = {
    infoHash: MOVED, magnet: 'magnet:?xt=urn:btih:' + MOVED, savePath: '/dl/' + MOVED, addedAt: 1, started: true, paused: false, wantedFiles: [1],
    downloadLimit: 200, uploadLimit: 100, switches: SEQUENTIAL,
  }
  store.set('ripple:torrents', [entry])
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
  }
})

it('writes the stored file selection to the engine after a move to the folder and after a move back', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  // THE CONTROL: the restored torrent has its left-out file skipped
  await vi.waitFor(() => expect(engine.plans).toContain('1: 0 4'))
  rig.send({ type: 'set-flags', handle: 1, flags: OTHERS, mask: OTHERS })
  rig.send({ type: 'add-trackers', id: 1, handle: 1, urls: [TRACKER] })

  rig.send({ type: 'relocate', infoHash: MOVED, to: 'folder' })
  await vi.waitFor(() => expect(engine.added).toBe(2))
  await vi.waitFor(() => expect(engine.plans, 'the move to the folder forgot the file selection').toContain('2: 0 4'), { timeout: 3_000 })

  rig.send({ type: 'relocate', infoHash: MOVED, to: 'browser' })
  await vi.waitFor(() => expect(engine.added).toBe(3))
  await vi.waitFor(() => expect(engine.plans, 'the move back forgot the file selection').toContain('3: 0 4'), { timeout: 3_000 })
  expect([...rig.of('worker-error'), ...rig.of('error')]).toEqual([])
})

it('holds it to its speed limits after each of those moves', () => {
  // THE CONTROL: the restored torrent is held to them
  expect(engine.limits.get(1)).toEqual({ down: 200, up: 100 })
  expect(engine.limits.get(2), 'the move to the folder forgot the limits').toEqual({ down: 200, up: 100 })
  expect(engine.limits.get(3), 'the move back forgot the limits').toEqual({ down: 200, up: 100 })
})

it('has the switches turned on and the tracker added to it after each of them', () => {
  // the folder's own upload mode is no switch of the person's, and stays with the folder
  expect(engine.flags.get(2), 'the move to the folder forgot the switches').toBe(SEQUENTIAL | OTHERS | 1)
  expect(engine.flags.get(3), 'the move back forgot the switches').toBe(SEQUENTIAL | OTHERS)
  expect(engine.trackers.get(2), 'the move to the folder forgot the tracker').toEqual([TRACKER])
  expect(engine.trackers.get(3), 'the move back forgot the tracker').toEqual([TRACKER])
})

const stored = () => (store.get('ripple:torrents') as Persisted[])[0]!

it('moves a torrent only once nobody watches it', async () => {
  rig.send({ type: 'watch', viewer: 'player', handle: engine.added, fileIndex: 1, fromOffset: 0 })
  rig.send({ type: 'relocate', infoHash: MOVED, to: 'folder' })
  // commands run in turn, so the move has been looked at once this one is done
  rig.send({ type: 'set-location', infoHash: MOVED, to: 'folder' })
  await vi.waitFor(() => expect(stored().saveTo).toBe('folder'))
  expect(stored().savePath, 'moved under its player').toBe('/dl/' + MOVED)

  rig.send({ type: 'unwatch', viewer: 'player' })
  await vi.waitFor(() => expect(stored().savePath).toBe('/native/' + MOVED))
})

it('leaves a torrent alone that is asked to move to where it is', async () => {
  const added = engine.added
  rig.send({ type: 'relocate', infoHash: MOVED, to: 'folder' })
  rig.send({ type: 'set-location', infoHash: MOVED, to: 'browser' })
  await vi.waitFor(() => expect(stored().saveTo).toBe('browser'))
  expect(engine.added, 'checked all over again').toBe(added)
})
