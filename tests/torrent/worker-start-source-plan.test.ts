// A torrent made from the person's own files keeps what they chose for it through a reload, as a download does: the files
// left out, its speed limits, its switches and the trackers added to it. So does one downloaded again, or added again,
// after its files were deleted.
import type { Persisted } from '../../src/torrent/library'

import { beforeAll, expect, it, vi } from 'vitest'

import { installWorkerGlobals, sessions } from '../utils/worker-rig'

const MiB = 1024 * 1024
const SOURCE = 'd'.repeat(40)
const PLAIN = 'a'.repeat(40)
const DELETED = 'b'.repeat(40)
const MAGNET = 'c'.repeat(40)
const FILE = 'e'.repeat(40)
const LINKED = 'f'.repeat(40)
const SEQUENTIAL = 512
const SUPER_SEEDING = 4096
// with Disable DHT and Disable PeX
const SWITCHES = SEQUENTIAL | 1024 | 2048 | SUPER_SEEDING
const TRACKER = 'udp://added.invalid:6969/announce'

// the handle each torrent was added under, each map the engine was given, by handle, and what else it holds of each
const engine = vi.hoisted(() => ({
  ids: new Map<string, number>(), plans: [] as string[], limits: new Map<number, { down?: number, up?: number }>(),
  flags: new Map<number, number>(), trackers: new Map<number, string[]>(), paused: [] as number[], made: new Set<number>(),
}))
const store = vi.hoisted(() => new Map<string, unknown>())

const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  // a magnet and a save path both end in the hash
  const add = (named: string) => {
    const h = engine.ids.size + 1
    engine.ids.set(named.slice(-40), h)
    if (named.startsWith('/source/')) engine.made.add(h)
    return h
  }
  // two files of 10 pieces each
  const layout = { storageIndex: 0, pieceLength: MiB, numPieces: 20, totalSize: 20 * MiB, contentSize: 20 * MiB, files: [
    { path: 'Pack/E01.mkv', offset: 0, size: 10 * MiB, pad: false },
    { path: 'Pack/E02.mkv', offset: 10 * MiB, size: 10 * MiB, pad: false },
  ] }
  return {
    createSession: async () => fakeSession({
      addMagnet: (magnet: string) => add(magnet),
      addTorrentFile: (_: Uint8Array, savePath: string) => add(savePath),
      // the person's own files are all there
      status: (h: number) => ({ ...DOWNLOADING, state: engine.made.has(h) ? 5 : 3 }),
      files: () => layout,
      infohash: (h: number) => [...engine.ids].find(([, id]) => id === h)?.[0],
      infohashV2: () => null,
      setFlags: (h: number, flags: number, mask: number) => { engine.flags.set(h, ((engine.flags.get(h) ?? 0) & ~mask) | (flags & mask)) },
      // as libtorrent-wasm's own ends
      clearStreamWindow: (h: number) => { engine.flags.set(h, (engine.flags.get(h) ?? 0) & ~SEQUENTIAL) },
      saveResumeData: async () => new Uint8Array([1]),
      prioritizePieces: (h: number, map: Uint8Array) => { engine.plans.push(`${h}: ${[...new Set(map)].join(' ')}`) },
      addTrackers: (h: number, urls: string[]) => { engine.trackers.set(h, urls); return [] },
      setDownloadLimit: (h: number, down: number) => { engine.limits.set(h, { ...engine.limits.get(h), down }) },
      setUploadLimit: (h: number, up: number) => { engine.limits.set(h, { ...engine.limits.get(h), up }) },
      pauseTorrent: (h: number) => { engine.paused.push(h) },
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1, sequentialDownload: SEQUENTIAL, disableDht: 1024, disablePex: 2048, superSeeding: SUPER_SEEDING },
  }
})
vi.mock('idb-keyval', () => {
  const entry = (infoHash: string, over: Partial<Persisted>): Persisted => ({
    infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/dl/' + infoHash, addedAt: 1, started: true, paused: false,
    downloadLimit: 200, uploadLimit: 100, switches: SWITCHES, ...over,
  })
  store.set('ripple:torrents', [
    entry(PLAIN, { wantedFiles: [1] }),
    entry(SOURCE, { wantedFiles: [0], firstLast: true, saveTo: 'source', savePath: '/source/' + SOURCE }),
    entry(DELETED, { wantedFiles: [1], started: false }),
    entry(MAGNET, { wantedFiles: [1], started: false }),
    entry(FILE, { wantedFiles: [1], started: false }),
    entry(LINKED, { saveTo: 'source', savePath: '/source/' + LINKED }),
  ])
  for (const infoHash of [SOURCE, LINKED]) store.set('ripple:torrent:' + infoHash, new Uint8Array([1]))
  for (const infoHash of [PLAIN, SOURCE, DELETED, MAGNET, FILE]) store.set('ripple:trackers:' + infoHash, [TRACKER])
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
})

it.each([
  ['a reload', PLAIN, '0 4'],
  ['a reload, once its files are allowed again', SOURCE, '7 4 0', { type: 'start-source', infoHash: SOURCE, handles: [{ name: 'E01.mkv' }, { name: 'E02.mkv' }] }],
  ['its Download', DELETED, '0 4', { type: 'start', infoHash: DELETED }],
  ['its magnet added again', MAGNET, '0 4', { type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + MAGNET }],
  ['its .torrent added again', FILE, '0 4', { type: 'add-torrent-file', bytes: new Uint8Array([1]), savePath: '/dl/' + FILE }],
] as [string, string, string, object?][])('keeps what the person chose for it through %s', async (_way, infoHash, plan, message) => {
  if (message) rig.send(message)
  await vi.waitFor(() => expect(engine.ids.get(infoHash)).toBeDefined())
  const h = engine.ids.get(infoHash)!
  await vi.waitFor(() => expect(engine.plans, 'every file is downloaded').toContain(`${h}: ${plan}`), { timeout: 3_000 })
  expect(engine.limits.get(h), 'its speed limits').toEqual({ down: 200, up: 100 })
  // a .torrent's check is over once its hash is known, and with it the one moment libtorrent takes super seeding off a
  // torrent that is not all there
  expect(engine.flags.get(h)! & SWITCHES, 'its switches').toBe(infoHash === FILE ? SWITCHES & ~SUPER_SEEDING : SWITCHES)
  expect(engine.trackers.get(h), 'its added trackers').toEqual([TRACKER])
  expect(engine.paused, 'nobody watches it, and it runs').toEqual([])
  expect([...rig.of('worker-error'), ...rig.of('error')]).toEqual([])
})

it('shares a torrent made here once its files are allowed, though its own link was opened before', async () => {
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + LINKED, ephemeral: true })
  await vi.waitFor(() => expect(engine.ids.get(LINKED)).toBeDefined())
  const opened = engine.ids.get(LINKED)
  const allow = async () => {
    const answers = rig.of('added').length
    rig.send({ type: 'start-source', infoHash: LINKED, handles: [{ name: 'E01.mkv' }, { name: 'E02.mkv' }] })
    await vi.waitFor(() => expect(rig.of('added').length).toBeGreaterThan(answers))
  }
  await allow()
  expect(engine.ids.get(LINKED), 'the engine was never given its files').not.toBe(opened)
  expect(sessions.at(-1)!.removed).toEqual([opened])
  // every tab that may read them asks
  await allow()
  expect(sessions.at(-1)!.removed).toHaveLength(1)
})
