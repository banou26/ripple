// A torrent made from the person's own files keeps what they chose for it through a reload, as a download does: the files
// left out, its speed limits and its order. So does one downloaded again, or added again, after its files were deleted.
import type { Persisted } from '../../src/torrent/library'

import { expect, it, vi } from 'vitest'

import { installWorkerGlobals, sessions } from '../utils/worker-rig'

const MiB = 1024 * 1024
const SOURCE = 'd'.repeat(40)
const PLAIN = 'a'.repeat(40)
const DELETED = 'b'.repeat(40)
const MAGNET = 'c'.repeat(40)
const FILE = 'e'.repeat(40)
const LINKED = 'f'.repeat(40)
const SEQUENTIAL = 512

// the handle each torrent was added under, each map the engine was given, by handle, and the limits and flags it holds
const engine = vi.hoisted(() => ({
  ids: new Map<string, number>(), plans: [] as string[], limits: new Map<number, { down?: number, up?: number }>(),
  flags: new Map<number, number>(), paused: [] as number[],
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
      status: () => DOWNLOADING,
      files: () => layout,
      infohash: (h: number) => [...engine.ids].find(([, id]) => id === h)?.[0],
      infohashV2: () => null,
      setFlags: (h: number, flags: number, mask: number) => { engine.flags.set(h, ((engine.flags.get(h) ?? 0) & ~mask) | (flags & mask)) },
      // as libtorrent-wasm's own ends
      clearStreamWindow: (h: number) => { engine.flags.set(h, (engine.flags.get(h) ?? 0) & ~SEQUENTIAL) },
      saveResumeData: async () => new Uint8Array([1]),
      prioritizePieces: (h: number, map: Uint8Array) => { engine.plans.push(`${h}: ${[...new Set(map)].join(' ')}`) },
      setDownloadLimit: (h: number, down: number) => { engine.limits.set(h, { ...engine.limits.get(h), down }) },
      setUploadLimit: (h: number, up: number) => { engine.limits.set(h, { ...engine.limits.get(h), up }) },
      pauseTorrent: (h: number) => { engine.paused.push(h) },
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1, sequentialDownload: SEQUENTIAL },
  }
})
vi.mock('idb-keyval', () => {
  const entry = (infoHash: string, over: Partial<Persisted>): Persisted => ({
    infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/dl/' + infoHash, addedAt: 1, started: true, paused: false,
    downloadLimit: 200, uploadLimit: 100, switches: SEQUENTIAL, ...over,
  })
  store.set('ripple:torrents', [
    entry(PLAIN, { wantedFiles: [1] }),
    entry(SOURCE, { wantedFiles: [0], firstLast: true, saveTo: 'source', savePath: '/source/' + SOURCE }),
    entry(DELETED, { wantedFiles: [1], started: false }),
    entry(MAGNET, { started: false }),
    entry(FILE, { started: false }),
    entry(LINKED, { saveTo: 'source', savePath: '/source/' + LINKED }),
  ])
  for (const infoHash of [SOURCE, LINKED]) store.set('ripple:torrent:' + infoHash, new Uint8Array([1]))
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
  }
})

it('writes a created torrent\'s stored file selection to the engine when the page starts it again', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  // THE CONTROL: a download restored with a file left out has it skipped
  await vi.waitFor(() => expect(engine.plans).toContain(`${engine.ids.get(PLAIN)}: 0 4`))

  rig.send({ type: 'start-source', infoHash: SOURCE, handles: [{ name: 'E01.mkv' }, { name: 'E02.mkv' }] })
  await vi.waitFor(() => expect(engine.ids.get(SOURCE)).toBeDefined())
  await vi.waitFor(() => expect(engine.plans, 'the reload forgot the file selection').toContain(`${engine.ids.get(SOURCE)}: 7 4 0`), { timeout: 3_000 })
  expect([...rig.of('worker-error'), ...rig.of('error')]).toEqual([])
})

it('downloads only the chosen files of a pack downloaded again, with nobody watching it', async () => {
  rig.send({ type: 'start', infoHash: DELETED })
  await vi.waitFor(() => expect(engine.ids.get(DELETED)).toBeDefined())
  await vi.waitFor(() => expect(engine.plans, 'the whole pack is downloaded again').toContain(`${engine.ids.get(DELETED)}: 0 4`), { timeout: 3_000 })
  expect(engine.paused).toEqual([])
  expect([...rig.of('worker-error'), ...rig.of('error')]).toEqual([])
})

it.each([
  ['a reload', PLAIN],
  ['its files allowed again', SOURCE],
  ['its Download', DELETED],
  ['its magnet added again', MAGNET, { type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + MAGNET }],
  ['its .torrent added again', FILE, { type: 'add-torrent-file', bytes: new Uint8Array([1]), savePath: '/dl/' + FILE }],
] as [string, string, object?][])('has its speed limits and its order after %s', async (_way, infoHash, message) => {
  if (message) rig.send(message)
  await vi.waitFor(() => expect(engine.limits.get(engine.ids.get(infoHash)!)).toEqual({ down: 200, up: 100 }))
  expect(engine.flags.get(engine.ids.get(infoHash)!)! & SEQUENTIAL).toBe(SEQUENTIAL)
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
